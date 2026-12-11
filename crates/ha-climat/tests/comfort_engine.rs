//! Le confort de bout en bout : le moteur, l'extension `Comfort`, une
//! horloge virtuelle et `Storage::Memory`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use ha_climat::comfort::Comfort;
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

/// Le climate de la salle, avec ce que l'appareil mesure.
fn salon(core: &Core, temperature: f64, humidity: f64) {
    core.states
        .set(
            id("climate.salon"),
            "heat",
            attributes(json!({
                "current_temperature": temperature, "current_humidity": humidity,
                "hvac_modes": ["off", "heat"], "min_temp": 7, "max_temp": 30,
            })),
        )
        .unwrap();
}

fn sensor(core: &Core, entity: &str, state: &str) {
    core.states
        .set(id(entity), state, Attributes::new())
        .unwrap();
}

fn comfort_events(core: &Arc<Core>) -> Arc<Mutex<Vec<Attributes>>> {
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&events);
    let mut bus = core.bus.subscribe();
    tokio::spawn(async move {
        while let Ok(event) = bus.recv().await {
            if let Event::Fired { event_type, data } = event.as_ref()
                && event_type == "climat_event"
                && data["event"] == "comfort_assessment_changed"
            {
                seen.lock().unwrap().push(data.clone());
            }
        }
    });
    events
}

async fn start(core: &Arc<Core>, clock: Clock) -> Climat {
    let config = Config {
        tz: TimeZone::UTC,
        clock,
        extensions: vec![Box::new(Comfort::default())],
    };
    Climat::start(Arc::clone(core), Storage::memory(), config)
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

fn state_of(core: &Core, entity: &str) -> String {
    core.states.get(&id(entity)).unwrap().state().to_owned()
}

async fn settle() {
    // Plus d'une minute : le tic du moteur passe, les événements arrivent.
    tokio::time::sleep(Duration::from_secs(61)).await;
}

#[tokio::test(start_paused = true)]
async fn a_zone_reports_its_comfort_and_announces_only_changes_of_meaning() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(Timestamp::now());
    salon(&core, 22.0, 50.0);
    let events = comfort_events(&core);
    let climat = start(&core, clock).await;
    let handle = climat.handle();
    call(&handle, "add_zone", Some("climate.salon"), json!({}))
        .await
        .unwrap();
    // Désactivé par défaut : l'entité existe, mais le suivi est éteint.
    settle().await;
    assert_eq!(
        state_of(&core, "sensor.climat_salon_confort"),
        "monitoring_off"
    );
    assert_eq!(state_of(&core, "sensor.climat_salon_air"), "not_monitored");

    // Le capteur existe avant le réglage : la zone est évaluée dès le
    // service, sans attendre le prochain réveil.
    sensor(&core, "sensor.salon_co2", "700");
    call(
        &handle,
        "set_comfort",
        Some("climate.salon"),
        json!({"enabled": true, "co2_entity": "sensor.salon_co2"}),
    )
    .await
    .unwrap();
    settle().await;
    assert_eq!(
        state_of(&core, "sensor.climat_salon_confort"),
        "comfortable"
    );
    assert_eq!(state_of(&core, "sensor.climat_salon_air"), "good");
    assert_eq!(
        state_of(&core, "sensor.climat_salon_aeration"),
        "not_monitored"
    );
    // La première évaluation n'annonce rien.
    assert!(
        events.lock().unwrap().is_empty(),
        "{:?}",
        events.lock().unwrap()
    );

    // Un degré de plus, toujours confortable : aucun événement.
    salon(&core, 23.0, 52.0);
    settle().await;
    assert!(events.lock().unwrap().is_empty());

    // Il fait chaud : le sens change, un événement.
    salon(&core, 26.0, 52.0);
    settle().await;
    assert_eq!(state_of(&core, "sensor.climat_salon_confort"), "hot");
    {
        let seen = events.lock().unwrap();
        assert_eq!(seen.len(), 1, "{seen:?}");
        let event = &seen[0];
        assert_eq!(event["zone"], "climate.salon");
        assert_eq!(event["condition"], "hot");
        assert_eq!(event["air_quality"], "good");
        assert_eq!(event["range_summary"]["status"], "outside_range");
        assert!(event.contains_key("ventilation_opportunity"));
    }
    // Un degré de plus : même sens, pas de nouvel événement.
    salon(&core, 26.5, 52.0);
    settle().await;
    assert_eq!(events.lock().unwrap().len(), 1);

    // Le CO2 monte : nouvel événement.
    sensor(&core, "sensor.salon_co2", "1600");
    settle().await;
    assert_eq!(state_of(&core, "sensor.climat_salon_air"), "poor");
    let seen = events.lock().unwrap().clone();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[1]["air_quality"], "poor");
    assert!(
        seen[1]["insights"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["code"] == "co2_poor")
    );
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn a_sensor_going_stale_is_noticed_without_any_state_change() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(Timestamp::now());
    salon(&core, 22.0, 50.0);
    sensor(&core, "sensor.salon_t", "21.5");
    let events = comfort_events(&core);
    let climat = start(&core, clock).await;
    let handle = climat.handle();
    call(&handle, "add_zone", Some("climate.salon"), json!({}))
        .await
        .unwrap();
    call(
        &handle,
        "set_comfort",
        Some("climate.salon"),
        json!({"enabled": true, "temperature_entity": "sensor.salon_t", "stale_after_minutes": 30}),
    )
    .await
    .unwrap();
    settle().await;
    let view = handle.view().await.unwrap();
    let zone = &view["extensions"]["comfort"]["zones"]["climate.salon"]["assessment"];
    assert_eq!(zone["temperature"]["source"], "sensor");
    assert_eq!(zone["data_quality"], "unverified", "{zone}");
    assert!(events.lock().unwrap().is_empty());
    // 31 minutes plus tard, la sonde n'a rien publié : l'appareil prend le relais.
    tokio::time::sleep(Duration::from_mins(31)).await;
    let seen = events.lock().unwrap().clone();
    assert_eq!(seen.len(), 1, "{seen:?}");
    assert_eq!(seen[0]["temperature"]["using_fallback"], true);
    assert!(
        seen[0]["data_issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i == "temperature_unverified")
    );
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn the_outdoor_comparison_gives_a_ventilation_opportunity() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(Timestamp::now());
    salon(&core, 27.0, 55.0);
    sensor(&core, "sensor.dehors_t", "22");
    sensor(&core, "sensor.dehors_h", "55");
    let climat = start(&core, clock).await;
    let handle = climat.handle();
    call(&handle, "add_zone", Some("climate.salon"), json!({}))
        .await
        .unwrap();
    call(
        &handle,
        "set_comfort",
        Some("climate.salon"),
        json!({"enabled": true, "outdoor": {"enabled": true,
            "temperature_entity": "sensor.dehors_t", "humidity_entity": "sensor.dehors_h"}}),
    )
    .await
    .unwrap();
    settle().await;
    assert_eq!(
        state_of(&core, "sensor.climat_salon_aeration"),
        "comfort_possible"
    );
    let aeration = core
        .states
        .get(&id("sensor.climat_salon_aeration"))
        .unwrap();
    assert_eq!(
        aeration.attributes()["potential_effects"],
        json!(["cooling"])
    );
    assert_eq!(aeration.attributes()["label"], "aérer rendrait le confort");
    // La vue donne tout ce qu'il faut à l'écran.
    let view = handle.view().await.unwrap();
    let zone = &view["extensions"]["comfort"]["zones"]["climate.salon"];
    assert_eq!(zone["settings"]["outdoor"]["enabled"], true);
    assert_eq!(zone["assessment"]["condition"], "hot");
    assert_eq!(
        zone["assessment"]["outdoor"]["comparison"]["temperature"]["effect"],
        "cooler"
    );
    assert_eq!(zone["labels"]["condition"], "chaud");
    assert!(view["extensions"]["comfort"]["defaults"]["temperature_range"].is_object());
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn settings_are_validated_merged_and_saved() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(Timestamp::now());
    salon(&core, 22.0, 50.0);
    let climat = start(&core, clock).await;
    let handle = climat.handle();
    call(&handle, "add_zone", Some("climate.salon"), json!({}))
        .await
        .unwrap();
    // Refusés : minimum ≥ maximum, champ inconnu, zone inconnue.
    let refused = call(
        &handle,
        "set_comfort",
        Some("climate.salon"),
        json!({"temperature_range": {"min": 25, "max": 22}}),
    )
    .await;
    assert!(
        matches!(refused, Err(ClimatError::Invalid(_))),
        "{refused:?}"
    );
    assert!(
        call(
            &handle,
            "set_comfort",
            Some("climate.salon"),
            json!({"oups": 1})
        )
        .await
        .is_err()
    );
    assert!(
        call(
            &handle,
            "set_comfort",
            Some("climate.autre"),
            json!({"enabled": true})
        )
        .await
        .is_err()
    );
    // Fusion : on ne touche que ce qu'on donne ; null efface une sonde.
    call(
        &handle,
        "set_comfort",
        Some("climate.salon"),
        json!({"enabled": true, "humidity_entity": "sensor.salon_h"}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_comfort",
        Some("climate.salon"),
        json!({"temperature_range": {"min": 19, "max": 23}}),
    )
    .await
    .unwrap();
    let settings = |view: &Value| view["document"]["zones"]["climate.salon"]["comfort"].clone();
    let view = handle.view().await.unwrap();
    let now = settings(&view);
    assert_eq!(now["enabled"], true);
    assert_eq!(now["humidity_entity"], "sensor.salon_h");
    assert_eq!(now["temperature_range"], json!({"min": 19.0, "max": 23.0}));
    call(
        &handle,
        "set_comfort",
        Some("climate.salon"),
        json!({"humidity_entity": null}),
    )
    .await
    .unwrap();
    let view = handle.view().await.unwrap();
    assert!(settings(&view)["humidity_entity"].is_null());
    climat.stop().await;
}
