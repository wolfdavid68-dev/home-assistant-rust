//! Tests du stockage, sur une base SQLite en mémoire (ou un fichier temporaire).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "dans un test, un échec doit simplement faire échouer le test"
)]

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use ha_core::{Attributes, Core, EntityId};
use ha_storage::{AuditCheck, AuditRecord, Recorder, Store};
use serde_json::json;

fn id(value: &str) -> EntityId {
    value.parse().unwrap()
}

fn attrs(value: serde_json::Value) -> Attributes {
    match value {
        serde_json::Value::Object(map) => map,
        other => panic!("objet JSON attendu, reçu {other}"),
    }
}

/// Démarre un noyau et un enregistreur sur une base en mémoire.
async fn setup() -> (Arc<Core>, Store, Recorder) {
    let store = Store::open_in_memory().await.unwrap();
    let core = Arc::new(Core::new());
    let recorder = Recorder::start(store.clone(), Arc::clone(&core));
    (core, store, recorder)
}

/// Fichier temporaire unique, supprimé (avec `-wal` et `-shm`) à la fin du test.
struct TempDb(PathBuf);

impl TempDb {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("ha-test-{}-{name}.db", std::process::id()));
        let db = Self(path);
        db.cleanup();
        db
    }

    fn cleanup(&self) {
        for suffix in ["", "-wal", "-shm"] {
            let mut path = self.0.clone().into_os_string();
            path.push(suffix);
            let _ = std::fs::remove_file(path);
        }
        let _ = std::fs::remove_file(self.0.with_extension("key"));
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        self.cleanup();
    }
}

#[tokio::test]
async fn recorder_saves_states_and_history() {
    let (core, store, recorder) = setup().await;
    let light = id("light.salon");

    core.states
        .set(light.clone(), "on", attrs(json!({"brightness": 100})))
        .unwrap();
    core.states
        .set(light.clone(), "on", attrs(json!({"brightness": 200})))
        .unwrap();
    core.states
        .set(light.clone(), "off", Attributes::new())
        .unwrap();
    recorder.stop().await;

    let states = store.load_states().await.unwrap();
    assert_eq!(states.len(), 1);
    assert_eq!(states[0].entity_id, light);
    assert_eq!(states[0].state, "off");

    // Du plus récent au plus ancien.
    let history = store.history(&light, 10).await.unwrap();
    let values: Vec<(&str, Option<&serde_json::Value>)> = history
        .iter()
        .map(|entry| {
            let state = entry.state.as_ref().unwrap();
            (state.state.as_str(), state.attributes.get("brightness"))
        })
        .collect();
    assert_eq!(
        values,
        [
            ("off", None),
            ("on", Some(&json!(200))),
            ("on", Some(&json!(100))),
        ]
    );
}

#[tokio::test]
async fn removed_entity_leaves_a_trace_in_history() {
    let (core, store, recorder) = setup().await;
    let plug = id("switch.prise_cafe");

    core.states
        .set(plug.clone(), "on", Attributes::new())
        .unwrap();
    core.states.remove(&plug);
    recorder.stop().await;

    assert_eq!(
        store.load_states().await.unwrap(),
        Vec::<ha_storage::StoredState>::new()
    );
    let history = store.history(&plug, 10).await.unwrap();
    assert_eq!(history.len(), 2);
    assert!(
        history[0].state.is_none(),
        "la suppression est la plus récente"
    );
    assert_eq!(history[1].state.as_ref().unwrap().state, "on");
}

#[tokio::test]
async fn states_are_restored_with_their_dates_and_without_events() {
    let (core, store, recorder) = setup().await;
    let sensor = id("sensor.temperature_salon");
    core.states
        .set(
            sensor.clone(),
            "21.5",
            attrs(json!({"unit_of_measurement": "°C"})),
        )
        .unwrap();
    let original = core.states.get(&sensor).unwrap();
    recorder.stop().await;

    // « Redémarrage » : un noyau neuf, rechargé depuis la base.
    let restarted = Core::new();
    let mut events = restarted.bus.subscribe();
    let restored = store.restore_into(&restarted.states).await.unwrap();

    assert_eq!(restored, 1);
    let state = restarted.states.get(&sensor).unwrap();
    assert_eq!(state.state(), "21.5");
    assert_eq!(state.attributes(), original.attributes());
    // La base garde les dates à la microseconde près.
    let delta = original
        .last_changed()
        .duration_since(state.last_changed())
        .unwrap();
    assert!(delta < Duration::from_micros(1));
    assert!(events.try_recv().is_err(), "la restauration ne publie rien");
}

#[tokio::test]
async fn the_owning_integration_survives_a_restart() {
    let (core, store, recorder) = setup().await;
    let lamp = id("light.salon");
    core.states
        .set_by("hue", lamp.clone(), "on", attrs(json!({})))
        .unwrap();
    core.states
        .set(id("sensor.libre"), "1", attrs(json!({})))
        .unwrap();
    recorder.stop().await;

    let restarted = Core::new();
    store.restore_into(&restarted.states).await.unwrap();
    assert_eq!(restarted.states.owner_of(&lamp).as_deref(), Some("hue"));
    assert_eq!(restarted.states.owned_by("hue"), vec![lamp]);
    assert_eq!(restarted.states.owner_of(&id("sensor.libre")), None);
}

#[tokio::test]
async fn sql_injection_attempt_is_stored_as_plain_text() {
    let (core, store, recorder) = setup().await;
    let evil = "'); DROP TABLE states; --";
    core.states
        .set(id("sensor.texte"), evil, attrs(json!({"note": evil})))
        .unwrap();
    recorder.stop().await;

    let states = store.load_states().await.unwrap();
    assert_eq!(states[0].state, evil);
    assert_eq!(states[0].attributes["note"], evil);
}

#[tokio::test]
async fn history_limit_is_respected() {
    let (core, store, recorder) = setup().await;
    let sensor = id("sensor.compteur");
    for value in 0..20 {
        core.states
            .set(sensor.clone(), value.to_string(), Attributes::new())
            .unwrap();
    }
    recorder.stop().await;

    let history = store.history(&sensor, 5).await.unwrap();
    assert_eq!(history.len(), 5);
    assert_eq!(history[0].state.as_ref().unwrap().state, "19");
}

#[tokio::test]
async fn lagging_recorder_resyncs_all_states() {
    let (core, store, recorder) = setup().await;
    // Le test tourne sur un seul fil : l'enregistreur ne peut rien écrire tant
    // qu'on ne fait pas de `.await`. On publie donc plus d'événements que le
    // bus ne peut en garder (1024) pour le forcer à en perdre.
    let count = ha_core::DEFAULT_BUS_CAPACITY + 100;
    for n in 0..count {
        core.states
            .set(id(&format!("sensor.s{n}")), "on", Attributes::new())
            .unwrap();
    }
    recorder.stop().await;

    // L'historique des événements perdus manque, mais tous les états sont là.
    assert_eq!(store.load_states().await.unwrap().len(), count);
}

#[tokio::test]
async fn purge_removes_only_old_history() {
    let (core, store, recorder) = setup().await;
    let light = id("light.salon");
    core.states
        .set(light.clone(), "on", Attributes::new())
        .unwrap();
    recorder.stop().await;

    let yesterday = SystemTime::now() - Duration::from_hours(24);
    assert_eq!(store.purge_history(yesterday).await.unwrap(), 0);

    let in_one_minute = SystemTime::now() + Duration::from_mins(1);
    assert_eq!(store.purge_history(in_one_minute).await.unwrap(), 1);
    assert_eq!(
        store.history(&light, 10).await.unwrap(),
        Vec::<ha_storage::HistoryEntry>::new()
    );
    // Le dernier état connu, lui, est conservé.
    assert_eq!(store.load_states().await.unwrap().len(), 1);
}

#[tokio::test]
async fn file_database_survives_a_restart() {
    let db = TempDb::new("restart");
    {
        let store = Store::open(&db.0).await.unwrap();
        let core = Arc::new(Core::new());
        let recorder = Recorder::start(store.clone(), Arc::clone(&core));
        core.states
            .set(id("light.salon"), "on", Attributes::new())
            .unwrap();
        recorder.stop().await;
        store.close().await;
    }

    let store = Store::open(&db.0).await.unwrap();
    let core = Core::new();
    assert_eq!(store.restore_into(&core.states).await.unwrap(), 1);
    assert_eq!(core.states.get(&id("light.salon")).unwrap().state(), "on");
    store.close().await;
}

#[cfg(unix)]
#[tokio::test]
async fn database_file_is_private() {
    use std::os::unix::fs::PermissionsExt;

    let db = TempDb::new("private");
    let store = Store::open(&db.0).await.unwrap();
    let mode = std::fs::metadata(&db.0).unwrap().permissions().mode();
    store.close().await;

    assert_eq!(
        mode & 0o777,
        0o600,
        "seul le propriétaire doit pouvoir lire la base"
    );
}

#[tokio::test]
async fn secrets_survive_a_restart_but_need_the_key_file() {
    let db = TempDb::new("secrets");
    let sealed = {
        let store = Store::open(&db.0).await.unwrap();
        let sealed = store.seal("somfy_box.token", "jeton-très-secret").unwrap();
        store.close().await;
        sealed
    };
    assert!(
        db.0.with_extension("key").exists(),
        "clé dans un fichier séparé"
    );

    // Même base, même clé : le secret se relit.
    let store = Store::open(&db.0).await.unwrap();
    assert_eq!(
        store.unseal("somfy_box.token", &sealed).unwrap().as_str(),
        "jeton-très-secret"
    );
    store.close().await;

    // La base sans sa clé (une sauvegarde volée, par exemple) : illisible.
    std::fs::remove_file(db.0.with_extension("key")).unwrap();
    let store = Store::open(&db.0).await.unwrap();
    assert!(store.unseal("somfy_box.token", &sealed).is_err());
    store.close().await;
}

fn record<'a>(actor: &'a str, action: &'a str, target: Option<&'a str>) -> AuditRecord<'a> {
    AuditRecord {
        actor,
        action,
        target,
        detail: None,
        source: "192.168.1.10",
    }
}

#[tokio::test]
async fn audit_log_is_readable_and_tamper_evident() {
    let store = Store::open_in_memory().await.unwrap();
    assert_eq!(
        store.verify_audit().await.unwrap(),
        AuditCheck::Intact { entries: 0 }
    );
    store.audit(record("david", "login", None)).await.unwrap();
    store
        .audit(record("david", "service", Some("cover.volet_salon")))
        .await
        .unwrap();
    store.audit(record("david", "logout", None)).await.unwrap();

    let log = store.audit_log(10).await.unwrap();
    assert_eq!(log.len(), 3);
    assert_eq!(log[0].action, "logout", "le plus récent d'abord");
    assert_eq!(log[1].target.as_deref(), Some("cover.volet_salon"));
    assert_eq!(
        store.verify_audit().await.unwrap(),
        AuditCheck::Intact { entries: 3 }
    );

    // Quelqu'un modifie une ligne directement dans la base…
    sqlx::query("UPDATE audit_log SET actor = 'quelquun' WHERE id = 2")
        .execute(store.pool())
        .await
        .unwrap();
    assert!(matches!(
        store.verify_audit().await.unwrap(),
        AuditCheck::Broken { id: 2, .. }
    ));
}

#[tokio::test]
async fn deleting_a_line_in_the_middle_is_detected_but_purging_is_not_an_error() {
    let store = Store::open_in_memory().await.unwrap();
    for action in ["a", "b", "c", "d"] {
        store.audit(record("david", action, None)).await.unwrap();
    }
    // La purge des lignes anciennes garde une chaîne vérifiable.
    sqlx::query("DELETE FROM audit_log WHERE id = 1")
        .execute(store.pool())
        .await
        .unwrap();
    assert_eq!(
        store.verify_audit().await.unwrap(),
        AuditCheck::Intact { entries: 3 }
    );
    // Une ligne supprimée au milieu : détecté.
    sqlx::query("DELETE FROM audit_log WHERE id = 3")
        .execute(store.pool())
        .await
        .unwrap();
    assert!(matches!(
        store.verify_audit().await.unwrap(),
        AuditCheck::Broken { id: 4, .. }
    ));
}

#[tokio::test]
async fn audit_lines_are_signed_with_the_key_file() {
    let db = TempDb::new("audit-key");
    let store = Store::open(&db.0).await.unwrap();
    store.audit(record("david", "login", None)).await.unwrap();
    store.close().await;

    // Sans la bonne clé, impossible de produire des signatures valides :
    // une ligne ajoutée par quelqu'un qui n'a que la base est détectée.
    std::fs::remove_file(db.0.with_extension("key")).unwrap();
    let store = Store::open(&db.0).await.unwrap();
    store.audit(record("intrus", "login", None)).await.unwrap();
    assert!(matches!(
        store.verify_audit().await.unwrap(),
        AuditCheck::Broken { id: 1, .. }
    ));
    store.close().await;
}

#[tokio::test]
async fn concurrent_audit_writes_keep_the_chain_intact() {
    let db = TempDb::new("audit-concurrent");
    let store = Store::open(&db.0).await.unwrap();
    // Deux « processus » (deux connexions indépendantes à la même base).
    let other = Store::open(&db.0).await.unwrap();
    let mut tasks = Vec::new();
    for i in 0..20 {
        let store = if i % 2 == 0 {
            store.clone()
        } else {
            other.clone()
        };
        tasks.push(tokio::spawn(async move {
            store
                .audit(record("david", "service", Some(&format!("light.l{i}"))))
                .await
                .unwrap();
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }
    assert_eq!(
        store.verify_audit().await.unwrap(),
        AuditCheck::Intact { entries: 20 }
    );
    store.close().await;
    other.close().await;
}

#[tokio::test]
async fn old_audit_lines_are_purged() {
    let store = Store::open_in_memory().await.unwrap();
    store.audit(record("david", "login", None)).await.unwrap();
    let future = SystemTime::now() + Duration::from_mins(1);
    assert_eq!(store.purge_audit(future).await.unwrap(), 1);
    assert_eq!(store.audit_log(10).await.unwrap(), Vec::new());
}

/// Ajoute une ligne d'historique à une date précise (en secondes).
async fn history_row(store: &Store, entity: &str, state: Option<&str>, at_seconds: u64) {
    let at =
        ha_storage::to_micros(std::time::UNIX_EPOCH + Duration::from_secs(at_seconds)).unwrap();
    sqlx::query(
        "INSERT INTO state_history (entity_id, state, attributes, last_changed, last_updated, recorded_at)
         VALUES (?1, ?2, ?3, ?4, ?4, ?4)",
    )
    .bind(entity)
    .bind(state)
    .bind(state.map(|_| "{}"))
    .bind(at)
    .execute(store.pool())
    .await
    .unwrap();
}

#[tokio::test]
async fn history_series_summarises_numbers_and_changes() {
    let store = Store::open_in_memory().await.unwrap();
    let base = 1_700_000_000;
    let time = |s: u64| std::time::UNIX_EPOCH + Duration::from_secs(base + s);

    // Température : deux mesures par tranche de 100 s, et une valeur non
    // numérique qui ne doit pas devenir un zéro.
    for (offset, value) in [
        (0, "20.0"),
        (50, "22.0"),
        (100, "unavailable"),
        (150, "25.5"),
        (160, "24.5"),
    ] {
        history_row(&store, "sensor.temperature", Some(value), base + offset).await;
    }
    let series = store
        .history_series(&id("sensor.temperature"), time(0), time(200), 2)
        .await
        .unwrap();
    let means: Vec<f64> = series.numeric.iter().map(|p| p.mean).collect();
    assert_eq!(means, [21.0, 25.0]);
    assert_eq!((series.numeric[1].min, series.numeric[1].max), (24.5, 25.5));

    // Porte : la valeur d'avant la période, puis seulement les vrais changements.
    for (offset, value) in [
        (0, Some("off")),
        (10, Some("on")),
        (20, Some("on")),
        (30, Some("off")),
        (40, None),
    ] {
        history_row(&store, "binary_sensor.porte", value, base + 1_000 + offset).await;
    }
    let series = store
        .history_series(&id("binary_sensor.porte"), time(1_005), time(2_000), 10)
        .await
        .unwrap();
    let changes: Vec<Option<&str>> = series.changes.iter().map(|c| c.state.as_deref()).collect();
    assert_eq!(changes, [Some("off"), Some("on"), Some("off"), None]);
    assert_eq!(
        series.changes[0].at,
        time(1_005),
        "valeur au début de la période"
    );
    assert_eq!(series.numeric, Vec::new(), "pas une valeur numérique");

    // Période vide ou à l'envers.
    let empty = store
        .history_series(&id("binary_sensor.porte"), time(2_000), time(1_000), 10)
        .await
        .unwrap();
    assert_eq!(empty, ha_storage::HistorySeries::default());
}

#[tokio::test]
async fn logbook_entries_are_filtered_cleaned_and_purged() {
    let store = Store::open_in_memory().await.unwrap();
    let door = id("binary_sensor.porte");
    let entry = |entity_id, name, message, cause| ha_storage::NewLogbookEntry {
        entity_id,
        name,
        message,
        cause,
    };
    store
        .add_logbook(entry(Some(&door), "Porte", "s'est ouverte", None))
        .await
        .unwrap();
    store
        .add_logbook(entry(
            None,
            "Bonne nuit",
            "automatisation lancée",
            Some("déclencheur : il est 22:30"),
        ))
        .await
        .unwrap();
    // Un nom piégé : caractères de contrôle remplacés, et l'injection SQL
    // reste du texte.
    store
        .add_logbook(entry(
            Some(&door),
            "Porte\n'); DROP TABLE logbook; --",
            "s'est fermée",
            Some("par David"),
        ))
        .await
        .unwrap();

    let now = SystemTime::now() + Duration::from_secs(1);
    let all = store
        .logbook(SystemTime::UNIX_EPOCH, now, None, 100)
        .await
        .unwrap();
    assert_eq!(all.len(), 3);
    assert_eq!(all[0].message, "s'est fermée", "le plus récent d'abord");
    assert_eq!(all[0].name, "Porte\u{fffd}'); DROP TABLE logbook; --");
    assert_eq!(all[0].cause.as_deref(), Some("par David"));
    assert_eq!(all[1].entity_id, None);

    let door_only = store
        .logbook(SystemTime::UNIX_EPOCH, now, Some(&door), 100)
        .await
        .unwrap();
    assert_eq!(door_only.len(), 2);
    let limited = store
        .logbook(SystemTime::UNIX_EPOCH, now, None, 1)
        .await
        .unwrap();
    assert_eq!(limited.len(), 1);
    let future = store
        .logbook(now, now + Duration::from_mins(1), None, 100)
        .await
        .unwrap();
    assert_eq!(future, Vec::new());

    assert_eq!(
        store.purge_logbook(SystemTime::UNIX_EPOCH).await.unwrap(),
        0
    );
    assert_eq!(store.purge_logbook(now).await.unwrap(), 3);
}

/// Une ligne d'historique à une date précise (le recorder, lui, date à
/// « maintenant »).
async fn history_at(store: &Store, entity: &str, at: jiff::Timestamp, state: &str) {
    sqlx::query(
        "INSERT INTO state_history (entity_id, state, attributes, last_changed, last_updated, recorded_at)
         VALUES (?1, ?2, '{}', ?3, ?3, ?3)",
    )
    .bind(entity)
    .bind(state)
    .bind(at.as_microsecond())
    .execute(store.pool())
    .await
    .unwrap();
}

async fn current(store: &Store, entity: &str, attributes: serde_json::Value) {
    sqlx::query(
        "INSERT INTO states (entity_id, state, attributes, last_changed, last_updated)
         VALUES (?1, '0', ?2, 0, 0)",
    )
    .bind(entity)
    .bind(attributes.to_string())
    .execute(store.pool())
    .await
    .unwrap();
}

#[tokio::test]
async fn statistics_are_compiled_per_hour_and_grouped_per_local_day() {
    use ha_storage::Period;
    let store = Store::open_in_memory().await.unwrap();
    current(
        &store,
        "sensor.temperature",
        json!({"unit_of_measurement": "°C"}),
    )
    .await;
    current(
        &store,
        "sensor.compteur",
        json!({"unit_of_measurement": "kWh", "device_class": "energy"}),
    )
    .await;
    // Sans unité : ignoré.
    current(&store, "sensor.mode", json!({})).await;

    // Paris : 21 h UTC = 23 h, 22 h UTC = minuit le lendemain (heure d'été : +2 h).
    let at = |time: &str| time.parse::<jiff::Timestamp>().unwrap();
    history_at(
        &store,
        "sensor.temperature",
        at("2026-10-14T20:30:00Z"),
        "18",
    )
    .await;
    history_at(
        &store,
        "sensor.temperature",
        at("2026-10-14T21:00:00Z"),
        "20",
    )
    .await;
    history_at(
        &store,
        "sensor.temperature",
        at("2026-10-14T21:50:00Z"),
        "26",
    )
    .await;
    history_at(
        &store,
        "sensor.temperature",
        at("2026-10-14T22:30:00Z"),
        "unavailable",
    )
    .await;
    history_at(&store, "sensor.compteur", at("2026-10-14T20:59:00Z"), "100").await;
    history_at(
        &store,
        "sensor.compteur",
        at("2026-10-14T21:30:00Z"),
        "102.5",
    )
    .await;
    history_at(&store, "sensor.compteur", at("2026-10-14T22:10:00Z"), "0.5").await;
    history_at(&store, "sensor.mode", at("2026-10-14T21:10:00Z"), "12").await;

    let oldest = SystemTime::try_from(at("2026-10-14T21:00:00Z")).unwrap();
    let now = SystemTime::try_from(at("2026-10-14T23:00:05Z")).unwrap();
    assert_eq!(store.catch_up_statistics(oldest, now).await.unwrap(), 2);
    // Une deuxième fois : rien à refaire.
    assert_eq!(store.catch_up_statistics(oldest, now).await.unwrap(), 0);

    let zone = jiff::tz::TimeZone::get("Europe/Paris").unwrap();
    let id = |e: &str| e.parse::<EntityId>().unwrap();
    let all = |entity: &str, period| {
        let store = store.clone();
        let zone = zone.clone();
        let entity = id(entity);
        async move {
            store
                .statistics(&entity, SystemTime::UNIX_EPOCH, now, period, &zone)
                .await
                .unwrap()
        }
    };

    let hours = all("sensor.temperature", Period::Hour).await;
    assert_eq!(hours.len(), 2);
    // 21 h : 20 °C pendant 50 min, 26 °C pendant 10 min → 21 °C.
    assert!((hours[0].mean - 21.0).abs() < 1e-9, "{}", hours[0].mean);
    assert_eq!((hours[0].min, hours[0].max), (20.0, 26.0));
    // 22 h : 26 °C pendant 30 min, puis indisponible.
    assert!((hours[1].mean - 26.0).abs() < 1e-9);

    // Par jour (Paris) : 21 h UTC est le 14, 22 h UTC est déjà le 15.
    let days = all("sensor.temperature", Period::Day).await;
    assert_eq!(days.len(), 2);
    assert_eq!(
        jiff::Timestamp::try_from(days[1].start).unwrap(),
        at("2026-10-14T22:00:00Z"),
        "minuit à Paris"
    );

    // Compteur : 2,5 kWh puis 0,5 (après une remise à zéro), 3 kWh au mois.
    let counter = all("sensor.compteur", Period::Hour).await;
    assert_eq!(
        counter.iter().map(|p| p.change).collect::<Vec<_>>(),
        [Some(2.5), Some(0.5)]
    );
    let month = all("sensor.compteur", Period::Month).await;
    assert_eq!(month.len(), 1);
    assert_eq!(month[0].change, Some(3.0));

    assert_eq!(all("sensor.mode", Period::Hour).await, Vec::new());
}

#[tokio::test]
async fn the_state_at_a_past_moment() {
    let store = Store::open_in_memory().await.unwrap();
    let base = 1_700_000_000;
    history_row(&store, "light.salon", Some("off"), base).await;
    history_row(&store, "light.salon", Some("on"), base + 60).await;
    history_row(&store, "light.salon", None, base + 120).await;
    history_row(&store, "light.cuisine", Some("on"), base + 30).await;
    let at = |seconds: u64| std::time::UNIX_EPOCH + Duration::from_secs(seconds);
    let salon: EntityId = "light.salon".parse().unwrap();
    assert_eq!(store.state_at(&salon, at(base - 1)).await.unwrap(), None);
    assert_eq!(
        store
            .state_at(&salon, at(base + 30))
            .await
            .unwrap()
            .as_deref(),
        Some("off")
    );
    assert_eq!(
        store
            .state_at(&salon, at(base + 60))
            .await
            .unwrap()
            .as_deref(),
        Some("on")
    );
    // Supprimée à base + 120 : plus d'état.
    assert_eq!(store.state_at(&salon, at(base + 500)).await.unwrap(), None);
}

#[tokio::test]
async fn time_in_states_counts_without_limit() {
    let store = Store::open_in_memory().await.unwrap();
    let base = 1_700_000_000;
    // Avant la période : allumée.
    history_row(&store, "light.salon", Some("on"), base - 600).await;
    // Pendant : éteinte à +30 min, rallumée à +60, éteinte à +90,
    // une mise à jour d'attribut (« off » encore) à +100, rallumée à +120.
    for (minutes, state) in [
        (30, "off"),
        (60, "on"),
        (90, "off"),
        (100, "off"),
        (120, "on"),
    ] {
        history_row(&store, "light.salon", Some(state), base + minutes * 60).await;
    }
    let at = |seconds: u64| std::time::UNIX_EPOCH + Duration::from_secs(seconds);
    let salon: EntityId = "light.salon".parse().unwrap();
    let on = ["on".to_owned()];
    let (seconds, entries) = store
        .time_in_states(&salon, &on, at(base), at(base + 180 * 60))
        .await
        .unwrap();
    // 0-30, 60-90, 120-180 : 2 heures ; deux entrées (l'état du début ne compte pas).
    assert!((seconds - 7200.0).abs() < 1e-6, "{seconds}");
    assert_eq!(entries, 2);
    // Plusieurs états.
    let any = ["on".to_owned(), "off".to_owned()];
    let (seconds, _) = store
        .time_in_states(&salon, &any, at(base), at(base + 180 * 60))
        .await
        .unwrap();
    assert!((seconds - 10_800.0).abs() < 1e-6);
    // Beaucoup de changements : pas de limite (2 500 allumages).
    for i in 0..5000u64 {
        let state = if i % 2 == 0 { "on" } else { "off" };
        history_row(&store, "light.cuisine", Some(state), base + i).await;
    }
    let cuisine: EntityId = "light.cuisine".parse().unwrap();
    let (_, entries) = store
        .time_in_states(&cuisine, &on, at(base - 1), at(base + 6000))
        .await
        .unwrap();
    assert_eq!(entries, 2500);
    // Rien d'enregistré.
    let (seconds, entries) = store
        .time_in_states(
            &"light.inconnue".parse().unwrap(),
            &on,
            at(base),
            at(base + 60),
        )
        .await
        .unwrap();
    assert_eq!((seconds, entries), (0.0, 0));
}

/// Les états d'une entité dans l'historique, du plus récent au plus ancien.
async fn history_states(store: &Store, entity: &EntityId) -> Vec<Option<String>> {
    store
        .history(entity, ha_storage::MAX_HISTORY_LIMIT)
        .await
        .unwrap()
        .into_iter()
        .map(|entry| entry.state.map(|state| state.state))
        .collect()
}

#[tokio::test]
async fn history_is_sorted_by_date_then_by_insertion_order() {
    let store = Store::open_in_memory().await.unwrap();
    // Écrites dans le désordre : la date compte d'abord, puis l'ordre
    // d'écriture pour deux lignes à la même microseconde.
    history_row(&store, "sensor.ordre", Some("300"), 300).await;
    history_row(&store, "sensor.ordre", Some("100"), 100).await;
    history_row(&store, "sensor.ordre", Some("200a"), 200).await;
    history_row(&store, "sensor.ordre", Some("200b"), 200).await;
    history_row(&store, "sensor.autre", Some("x"), 250).await;
    let states = history_states(&store, &id("sensor.ordre")).await;
    let expected = ["300", "200b", "200a", "100"].map(|s| Some(s.to_owned()));
    assert_eq!(states, expected);

    // L'index (entity_id, id) a disparu : (entity_id, recorded_at) suffit…
    let indexes: Vec<(String,)> = sqlx::query_as(
        "SELECT name FROM sqlite_master
         WHERE type = 'index' AND tbl_name = 'state_history' ORDER BY name",
    )
    .fetch_all(store.pool())
    .await
    .unwrap();
    let indexes: Vec<&str> = indexes.iter().map(|(name,)| name.as_str()).collect();
    assert_eq!(
        indexes,
        [
            "idx_state_history_entity_time",
            "idx_state_history_recorded_at"
        ]
    );
    // … et la lecture de l'historique s'en sert, sans tri à part.
    let plan: Vec<(i64, i64, i64, String)> = sqlx::query_as(
        "EXPLAIN QUERY PLAN
         SELECT entity_id, state, attributes, last_changed, last_updated, recorded_at
         FROM state_history WHERE entity_id = ?1
         ORDER BY recorded_at DESC, id DESC LIMIT ?2",
    )
    .bind("sensor.ordre")
    .bind(10)
    .fetch_all(store.pool())
    .await
    .unwrap();
    let plan: Vec<&str> = plan.iter().map(|row| row.3.as_str()).collect();
    assert!(
        plan.iter()
            .any(|step| step.contains("idx_state_history_entity_time")),
        "{plan:?}"
    );
    assert!(
        !plan.iter().any(|step| step.contains("TEMP B-TREE")),
        "{plan:?}"
    );
}

#[tokio::test]
async fn several_changes_are_written_in_one_go_and_in_order() {
    let store = Store::open_in_memory().await.unwrap();
    let core = Core::new();
    let lamp = id("light.salon");
    let plug = id("switch.prise");
    core.states
        .set(lamp.clone(), "on", Attributes::new())
        .unwrap();
    core.states
        .set(plug.clone(), "on", Attributes::new())
        .unwrap();
    let lamp_on = core.states.get(&lamp).unwrap();
    let plug_on = core.states.get(&plug).unwrap();
    core.states
        .set(lamp.clone(), "off", Attributes::new())
        .unwrap();
    let lamp_off = core.states.get(&lamp).unwrap();

    store
        .record_changes(&[
            (&lamp, Some(&lamp_on)),
            (&plug, Some(&plug_on)),
            (&lamp, Some(&lamp_off)),
            (&plug, None),
        ])
        .await
        .unwrap();
    // Rien à écrire : rien ne se passe.
    store.record_changes(&[]).await.unwrap();

    let states = store.load_states().await.unwrap();
    assert_eq!(states.len(), 1, "la prise a été supprimée");
    assert_eq!(
        (&states[0].entity_id, states[0].state.as_str()),
        (&lamp, "off")
    );
    assert_eq!(
        history_states(&store, &lamp).await,
        [Some("off".to_owned()), Some("on".to_owned())]
    );
    assert_eq!(
        history_states(&store, &plug).await,
        [None, Some("on".to_owned())]
    );
}

#[tokio::test]
async fn queued_events_are_recorded_in_batches_and_in_order() {
    let (core, store, recorder) = setup().await;
    let sensor = id("sensor.rafale");
    // Le test tourne sur un seul fil : tous ces changements attendent dans le
    // bus avant que l'enregistreur ne se réveille. Plus que la taille d'un lot
    // (256), moins que la capacité du bus (1024) : rien n'est perdu.
    let count = 600;
    for value in 0..count {
        core.states
            .set(sensor.clone(), value.to_string(), Attributes::new())
            .unwrap();
    }
    // L'enregistreur tourne pendant qu'on attend : il lit les événements en
    // attente par lots, sans qu'on lui demande de s'arrêter.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while store.history(&sensor, 1000).await.unwrap().len() < count {
        assert!(
            tokio::time::Instant::now() < deadline,
            "historique incomplet"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // Et ceux qui arrivent juste avant l'arrêt sont écrits aussi.
    core.states
        .set(sensor.clone(), "fin", Attributes::new())
        .unwrap();
    core.states.remove(&sensor);
    recorder.stop().await;

    let mut expected: Vec<Option<String>> = vec![None, Some("fin".to_owned())];
    expected.extend((0..count).rev().map(|value| Some(value.to_string())));
    assert_eq!(history_states(&store, &sensor).await, expected);
    assert_eq!(store.load_states().await.unwrap(), Vec::new());
}

#[tokio::test]
async fn the_daily_purge_keeps_each_journal_for_its_own_duration() {
    let (core, store, recorder) = setup().await;
    let light = id("light.salon");
    core.states
        .set(light.clone(), "on", Attributes::new())
        .unwrap();
    recorder.stop().await;
    store
        .add_logbook(ha_storage::NewLogbookEntry {
            entity_id: Some(&light),
            name: "Salon",
            message: "s'est allumée",
            cause: None,
        })
        .await
        .unwrap();
    store.audit(record("david", "login", None)).await.unwrap();

    // Quinze jours plus tard, avec 10 jours d'historique et 30 d'audit.
    let later = SystemTime::now() + Duration::from_hours(24 * 15);
    let retention = ha_storage::Retention {
        history_days: 10,
        audit_days: 30,
    };
    // Une ligne d'il y a deux jours (à cette date-là) : elle reste.
    let recent = later - Duration::from_hours(48);
    let recent = recent
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    history_row(&store, "light.salon", Some("off"), recent).await;

    let purged = store.purge_expired(retention, later).await.unwrap();
    assert_eq!(
        purged,
        ha_storage::Purged {
            history: 1,
            logbook: 1,
            audit: 0,
        }
    );
    assert_eq!(
        history_states(&store, &light).await,
        [Some("off".to_owned())]
    );
    assert_eq!(store.audit_log(10).await.unwrap().len(), 1);
    // Le dernier état connu n'est jamais purgé.
    assert_eq!(store.load_states().await.unwrap().len(), 1);
    store.optimize().await.unwrap();

    // Recommencer ne supprime rien de plus.
    let again = store.purge_expired(retention, later).await.unwrap();
    assert_eq!(again, ha_storage::Purged::default());
    // Quarante jours plus tard, l'audit part aussi.
    let much_later = SystemTime::now() + Duration::from_hours(24 * 40);
    let purged = store.purge_expired(retention, much_later).await.unwrap();
    assert_eq!((purged.history, purged.audit), (1, 1));
}

#[tokio::test]
async fn the_daily_purge_task_stops_at_once() {
    let store = Store::open_in_memory().await.unwrap();
    let purge = ha_storage::Purge::start(
        store,
        ha_storage::Retention {
            history_days: 10,
            audit_days: 365,
        },
    );
    // La première purge n'arrive que dans 24 heures : l'arrêt n'attend pas.
    tokio::time::timeout(Duration::from_secs(5), purge.stop())
        .await
        .unwrap();
}
