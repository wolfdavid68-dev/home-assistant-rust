//! Les erreurs du planning.

/// Ce qui peut mal tourner en appelant un service `climat.*`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ClimatError {
    /// Données refusées par la validation (400).
    #[error("{0}")]
    Invalid(String),
    /// La configuration a changé depuis la révision attendue (409).
    #[error("la configuration a changé entre-temps (révision {current}) : recharge et recommence")]
    Conflict { current: i64 },
    /// Service inconnu (400).
    #[error("service climat.{0} inconnu")]
    UnknownService(String),
    /// Zone inconnue (404).
    #[error("zone inconnue « {0} »")]
    UnknownZone(String),
    /// L'appareil a refusé un ordre ponctuel (502).
    #[error("{0}")]
    Device(String),
    /// La base de données (500).
    #[error("enregistrement impossible : {0}")]
    Storage(String),
    /// Le moteur est arrêté (503).
    #[error("le planning du chauffage est arrêté")]
    Stopped,
}

impl From<String> for ClimatError {
    fn from(message: String) -> Self {
        Self::Invalid(message)
    }
}
