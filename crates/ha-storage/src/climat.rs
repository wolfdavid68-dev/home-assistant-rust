//! Le planning du chauffage (crate `ha-climat`) : un document JSON et sa
//! révision. Le moteur est le seul à écrire ; la révision protège des
//! éditions concurrentes (verrou optimiste).

use std::time::SystemTime;

use crate::error::StorageError;
use crate::store::{Store, from_micros, to_micros};

/// Le document enregistré.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredClimat {
    pub document: String,
    pub revision: i64,
    pub updated_at: SystemTime,
    pub updated_by: String,
}

impl Store {
    /// Le document du planning, s'il a déjà été enregistré.
    pub async fn climat(&self) -> Result<Option<StoredClimat>, StorageError> {
        let row: Option<(String, i64, i64, String)> = sqlx::query_as(
            "SELECT document, revision, updated_at, updated_by FROM climat WHERE id = 1",
        )
        .fetch_optional(self.pool())
        .await?;
        row.map(|(document, revision, updated_at, updated_by)| {
            Ok(StoredClimat {
                document,
                revision,
                updated_at: from_micros(updated_at)?,
                updated_by,
            })
        })
        .transpose()
    }

    /// Enregistre le document si la révision enregistrée est encore
    /// `expected` (0 : aucun document encore), et lui donne la révision
    /// `revision`. `Ok(false)` : quelqu'un d'autre a écrit entre-temps.
    pub async fn save_climat(
        &self,
        document: &str,
        expected: i64,
        revision: i64,
        updated_by: &str,
    ) -> Result<bool, StorageError> {
        let now = to_micros(SystemTime::now())?;
        let done = if expected == 0 {
            sqlx::query(
                "INSERT INTO climat (id, document, revision, updated_at, updated_by)
                 VALUES (1, ?1, ?2, ?3, ?4) ON CONFLICT (id) DO NOTHING",
            )
            .bind(document)
            .bind(revision)
            .bind(now)
            .bind(updated_by)
            .execute(self.pool())
            .await?
        } else {
            sqlx::query(
                "UPDATE climat SET document = ?1, revision = ?2, updated_at = ?3, updated_by = ?4
                 WHERE id = 1 AND revision = ?5",
            )
            .bind(document)
            .bind(revision)
            .bind(now)
            .bind(updated_by)
            .bind(expected)
            .execute(self.pool())
            .await?
        };
        Ok(done.rows_affected() == 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_revision_protects_concurrent_edits() {
        let store = Store::open_in_memory().await.unwrap();
        assert_eq!(store.climat().await.unwrap(), None);
        assert!(store.save_climat("{}", 0, 1, "alice").await.unwrap());
        // Une deuxième création échoue : le document existe.
        assert!(!store.save_climat("{}", 0, 1, "bob").await.unwrap());
        assert!(store.save_climat("{\"a\":1}", 1, 2, "bob").await.unwrap());
        // Une écriture qui se croyait à la révision 1 est refusée.
        assert!(!store.save_climat("{\"a\":2}", 1, 2, "alice").await.unwrap());
        // Un enregistrement sans changement de révision (forçage).
        assert!(
            store
                .save_climat("{\"a\":3}", 2, 2, "climat")
                .await
                .unwrap()
        );
        let saved = store.climat().await.unwrap().unwrap();
        assert_eq!(
            (
                saved.document.as_str(),
                saved.revision,
                saved.updated_by.as_str()
            ),
            ("{\"a\":3}", 2, "climat")
        );
    }
}
