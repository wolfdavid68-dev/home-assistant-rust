//! Le diagnostic de bout en bout : le moteur, l'extension `Diagnostics`,
//! une horloge virtuelle et `Storage::Memory`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use ha_climat::comfort::Comfort;
use ha_climat::diagnostics::Diagnostics;
use ha_climat::engine::Clock;
use ha_climat::{Climat, ClimatError, Config, Handle, Storage};
use ha_core::{Attributes, Core, EntityId, Event, Origin};
use jiff::Timestamp;
use jiff::tz::TimeZone;
use serde_json::{Value, json};

fn attributes(value: Value) -> Attributes {
    match value {
        Value::Object(map) => map,
        _ => Attributes::new(),
    }
}

fn id(text: &str) -> EntityId {
    EntityId::new(text).unwrap()
}

/// Un thermostat Somfy : préréglages confort / éco.
fn somfy(core: &Core, entity: &str, state: &str) {
    core.states
        .set(
            id(entity),
            state,
            attributes(json!({
                "temperature": 21.0, "preset_mode": "eco",
                "hvac_modes": ["off", "heat"], "preset_modes": ["confort", "eco"],
                "min_temp": 7, "max_temp": 30, "target_temp_step": 0.5,
            })),
        )
        .unwrap();
}

fn issue_events(core: &Arc<Core>) -> Arc<Mutex<Vec<Attributes>>> {
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&events);
    let mut bus = core.bus.subscribe();
    tokio::spawn(async move {
        while let Ok(event) = bus.recv().await {
            if let Event::Fired { event_type, data } = event.as_ref()
                && event_type == "climat_event"
                && data["event"] == "diagnostic_issue_changed"
            {
                seen.lock().unwrap().push(data.clone());
            }
        }
    });
    events
}

/// Un appareil muet : il ne répond à rien.
fn deaf_device(core: &Arc<Core>) {
    let mut bus = core.bus.subscribe();
    tokio::spawn(async move { while bus.recv().await.is_ok() {} });
}

async fn start(core: &Arc<Core>, store: &Storage, clock: Clock) -> Climat {
    let config = Config {
        tz: TimeZone::UTC,
        clock,
        extensions: vec![
            Box::new(Comfort::default()),
            Box::new(Diagnostics::default()),
        ],
    };
    Climat::start(Arc::clone(core), store.clone(), config)
        .await
        .unwrap()
}

async fn call(
    handle: &Handle,
    service: &str,
    entity: Option<&str>,
    data: Value,
) -> Result<i64, ClimatError> {
    handle
        .call(
            Origin::User("test".into()),
            service,
            entity.map(str::to_owned),
            attributes(data),
            None,
        )
        .await
}

fn diagnostic(core: &Core) -> Arc<ha_core::State> {
    core.states.get(&id("sensor.climat_diagnostic")).unwrap()
}

async fn minute() {
    tokio::time::sleep(Duration::from_secs(61)).await;
}

async fn schedule(handle: &Handle, zone: &str, preset: &str) {
    call(
        handle,
        "set_daily_schedule",
        Some(zone),
        json!({"weekdays": ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"],
               "blocks": [{"start": "06:15", "action": "set_climate_options", "preset_mode": preset}]}),
    )
    .await
    .unwrap();
}

#[tokio::test(start_paused = true)]
async fn problems_are_detected_announced_and_resolved() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(Timestamp::now());
    let events = issue_events(&core);
    let climat = start(&core, &Storage::memory(), clock).await;
    let handle = climat.handle();
    // Sans zone : tout va bien.
    minute().await;
    assert_eq!(diagnostic(&core).state(), "ok");
    // Passé le démarrage, une zone dont l'appareil n'existe pas.
    tokio::time::sleep(Duration::from_mins(3)).await;
    call(&handle, "add_zone", Some("climate.rdc"), json!({}))
        .await
        .unwrap();
    schedule(&handle, "climate.rdc", "confort").await;
    minute().await;
    let state = diagnostic(&core);
    assert_eq!(state.state(), "erreur");
    assert_eq!(state.attributes()["status"], "error");
    assert_eq!(state.attributes()["error_count"], 1);
    assert_eq!(state.attributes()["issue_codes"], json!(["entity_missing"]));
    // (Entre l'ajout de la zone et son planning, « planning vide » passe aussi.)
    let seen_codes = |code: &str| -> Vec<Attributes> {
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e["code"] == code)
            .cloned()
            .collect()
    };
    {
        let seen = seen_codes("entity_missing");
        assert_eq!(seen.len(), 1, "{seen:?}");
        assert_eq!(seen[0]["change"], "detected");
        assert_eq!(seen[0]["severity"], "error");
        assert_eq!(seen[0]["code"], "entity_missing");
        assert_eq!(seen[0]["zone"], "climate.rdc");
        assert_eq!(seen[0]["entity_id"], "climate.rdc");
    }
    // Le même problème ne se réannonce pas.
    minute().await;
    assert_eq!(seen_codes("entity_missing").len(), 1);
    // L'appareil arrive, mais il est indisponible : l'erreur devient un avertissement.
    somfy(&core, "climate.rdc", "unavailable");
    minute().await;
    assert_eq!(diagnostic(&core).state(), "avertissement");
    // Il revient : tout est résolu.
    somfy(&core, "climate.rdc", "heat");
    minute().await;
    assert_eq!(diagnostic(&core).state(), "ok");
    let seen: Vec<Attributes> = events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e["code"] != "schedule_empty")
        .cloned()
        .collect();
    let changes: Vec<(String, String)> = seen
        .iter()
        .map(|e| (e["change"].to_string(), e["code"].to_string()))
        .collect();
    assert_eq!(
        changes,
        vec![
            ("\"detected\"".to_owned(), "\"entity_missing\"".to_owned()),
            // Dans un même passage : les nouveaux problèmes, puis les résolus.
            (
                "\"detected\"".to_owned(),
                "\"entity_unavailable\"".to_owned()
            ),
            ("\"resolved\"".to_owned(), "\"entity_missing\"".to_owned()),
            (
                "\"resolved\"".to_owned(),
                "\"entity_unavailable\"".to_owned()
            ),
        ]
    );
    // L'historique garde tout, le plus récent d'abord.
    let view = handle.view().await.unwrap();
    let history: Vec<&Value> = view["extensions"]["diagnostics"]["history"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["code"] != "schedule_empty" && e["code"].is_string())
        .collect();
    assert_eq!(history.len(), 4);
    assert_eq!(history[0]["kind"], "resolved");
    assert_eq!(history[0]["code"], "entity_unavailable");
    assert_eq!(history[3]["kind"], "detected");
    assert_eq!(history[3]["category"], "availability");
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn problems_present_at_startup_are_not_announced() {
    let core = Arc::new(Core::new());
    let start_at = Timestamp::now();
    let store = Storage::memory();
    // Première vie : une zone dont l'appareil n'existe pas, enregistrée.
    {
        let climat = start(&core, &store, Clock::virtual_at(start_at)).await;
        let handle = climat.handle();
        call(&handle, "add_zone", Some("climate.rdc"), json!({}))
            .await
            .unwrap();
        schedule(&handle, "climate.rdc", "confort").await;
        climat.stop().await;
    }
    // Redémarrage : l'appareil manque toujours.
    let events = issue_events(&core);
    let climat = start(&core, &store, Clock::virtual_at(start_at)).await;
    let handle = climat.handle();
    minute().await;
    // Le problème est affiché, pas annoncé.
    assert_eq!(diagnostic(&core).state(), "erreur");
    assert!(events.lock().unwrap().is_empty());
    let view = handle.view().await.unwrap();
    assert_eq!(
        view["extensions"]["diagnostics"]["issues"][0]["code"],
        "entity_missing"
    );
    let history = view["extensions"]["diagnostics"]["history"]
        .as_array()
        .unwrap();
    assert!(history.iter().all(|e| e["code"].is_null()), "{history:?}");
    // Une fois le calme passé, sa résolution, elle, est annoncée.
    tokio::time::sleep(Duration::from_mins(3)).await;
    somfy(&core, "climate.rdc", "heat");
    minute().await;
    assert_eq!(diagnostic(&core).state(), "ok");
    let seen = events.lock().unwrap().clone();
    assert_eq!(seen.len(), 1, "{seen:?}");
    assert_eq!(seen[0]["change"], "resolved");
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn a_block_the_device_refuses_and_an_empty_schedule_are_warnings() {
    let core = Arc::new(Core::new());
    somfy(&core, "climate.rdc", "heat");
    somfy(&core, "climate.etage", "heat");
    let climat = start(
        &core,
        &Storage::memory(),
        Clock::virtual_at(Timestamp::now()),
    )
    .await;
    let handle = climat.handle();
    tokio::time::sleep(Duration::from_mins(3)).await;
    for zone in ["climate.rdc", "climate.etage"] {
        call(&handle, "add_zone", Some(zone), json!({}))
            .await
            .unwrap();
    }
    // Un bloc « confort » valide partout ; l'étage reste vide.
    schedule(&handle, "climate.rdc", "confort").await;
    minute().await;
    let state = diagnostic(&core);
    assert_eq!(state.state(), "avertissement");
    assert_eq!(state.attributes()["issue_codes"], json!(["schedule_empty"]));
    // Le thermostat de l'étage perd son préréglage « eco » : le bloc ne passe plus.
    schedule(&handle, "climate.etage", "eco").await;
    core.states
        .set(
            id("climate.etage"),
            "heat",
            attributes(
                json!({"hvac_modes": ["off", "heat"], "preset_modes": ["confort"],
                              "min_temp": 7, "max_temp": 30}),
            ),
        )
        .unwrap();
    minute().await;
    let state = diagnostic(&core);
    assert_eq!(
        state.attributes()["issue_codes"],
        json!(["block_invalid_for_device"])
    );
    let view = handle.view().await.unwrap();
    let issue = &view["extensions"]["diagnostics"]["issues"][0];
    assert_eq!(issue["zone"], "climate.etage");
    assert_eq!(issue["category"], "control");
    assert_eq!(issue["data"]["weekday"], "monday");
    assert!(issue["message"].as_str().unwrap().contains("préréglage"));
    assert!(issue["since"].is_string());
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn an_order_that_never_takes_is_an_error_until_the_next_one_works() {
    let core = Arc::new(Core::new());
    somfy(&core, "climate.rdc", "heat");
    deaf_device(&core);
    let climat = start(
        &core,
        &Storage::memory(),
        Clock::virtual_at(Timestamp::now()),
    )
    .await;
    let handle = climat.handle();
    tokio::time::sleep(Duration::from_mins(3)).await;
    call(
        &handle,
        "add_zone",
        Some("climate.rdc"),
        json!({"observe_only": false}),
    )
    .await
    .unwrap();
    schedule(&handle, "climate.rdc", "confort").await;
    // Le moteur envoie, l'appareil ne bouge pas : renvois, puis abandon.
    call(&handle, "apply_schedule", Some("climate.rdc"), json!({}))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_mins(3)).await;
    let state = diagnostic(&core);
    assert_ne!(state.state(), "ok", "{:?}", state.attributes());
    let codes = state.attributes()["issue_codes"].clone();
    assert!(
        codes == json!(["delivery_unconfirmed"])
            || codes == json!(["delivery_exhausted"])
            || codes == json!(["delivery_failed"])
            || codes == json!(["delivery_retrying"]),
        "{codes}"
    );
    let view = handle.view().await.unwrap();
    let zone = &view["extensions"]["diagnostics"]["zones"]["climate.rdc"];
    assert_ne!(zone["status"], "ok");
    assert!(zone["delivery"].is_string());
    assert_eq!(zone["devices"][0]["entity_id"], "climate.rdc");
    // Le service vide l'historique.
    assert_ne!(
        view["extensions"]["diagnostics"]["history"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    call(&handle, "clear_diagnostic_history", None, json!({}))
        .await
        .unwrap();
    let view = handle.view().await.unwrap();
    assert_eq!(
        view["extensions"]["diagnostics"]["history"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    climat.stop().await;
}
