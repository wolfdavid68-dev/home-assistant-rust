//! Sonde de pièce (Room Assist), bout en bout.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]

#[path = "preheat_support/mod.rs"]
mod support;

use std::sync::Arc;

use ha_climat::engine::Clock;
use ha_core::Core;
use serde_json::json;
use support::*;

/// Consigne 20 toute la journée, appareil à 20, pièce à 18,5 : sans bande
/// morte, +1,5 → 21,5 est envoyé. La pièce remonte à 20 : après
/// l'anti-rebond (20 s), on revient à 20.
#[tokio::test(start_paused = true)]
async fn a_room_sensor_corrects_a_degree_zone_then_lets_go() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 10:00"));
    thermostat(&core, "climate.salon", 20.0, 20.0);
    sensor(&core, "sensor.salon_temperature", 18.5);
    let orders = devices(&core, clock.clone());
    let events = climat_events(&core);
    let climat = start(&core, clock.clone()).await;
    let handle = climat.handle();
    piloted(
        &handle,
        "climate.salon",
        json!([temperature_block("00:00", 20.0)]),
    )
    .await;
    call(
        &handle,
        "set_room_sensor_settings",
        Some("climate.salon"),
        json!({"room_temperature_entity_id": "sensor.salon_temperature", "deadband": 0.0}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 10:01").await;
    let room = view(&handle, "room").await;
    assert_eq!(room["zones"]["climate.salon"]["status"], "disabled");
    call(
        &handle,
        "enable_room_sensor_assist",
        Some("climate.salon"),
        json!({}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 10:02").await;
    let sent = orders_of(&orders, "climate.salon");
    assert_eq!(
        sent.last().unwrap().2["temperature"],
        json!(21.5),
        "{sent:?}"
    );
    let room = view(&handle, "room").await;
    let zone = &room["zones"]["climate.salon"];
    assert_eq!(zone["status"], "assisting", "{zone}");
    assert_eq!(zone["applied_temperature"], 21.5);
    assert_eq!(
        core.states
            .get(&id("sensor.climat_salon_piece"))
            .unwrap()
            .state(),
        "correction"
    );
    assert!(
        !named(&events, "room_sensor_assist_updated").is_empty(),
        "{:?}",
        named(&events, "room_sensor_assist_updated")
    );

    // La pièce rattrape : correction nulle, retenue après 20 s.
    sensor(&core, "sensor.salon_temperature", 20.0);
    until(&clock, "2026-12-08 10:02").await;
    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
    let count = orders_of(&orders, "climate.salon").len();
    assert_eq!(
        orders_of(&orders, "climate.salon").last().unwrap().2["temperature"],
        json!(21.5)
    );
    tokio::time::sleep(std::time::Duration::from_secs(15)).await;
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    let sent = orders_of(&orders, "climate.salon");
    assert_eq!(sent.len(), count + 1, "{sent:?}");
    assert_eq!(sent.last().unwrap().2["temperature"], json!(20.0));
    assert!(
        !named(&events, "room_sensor_assist_restored").is_empty(),
        "{:?}",
        named(&events, "room_sensor_assist_restored")
    );

    // Désactivée : plus aucune correction.
    sensor(&core, "sensor.salon_temperature", 18.0);
    call(
        &handle,
        "disable_room_sensor_assist",
        Some("climate.salon"),
        json!({}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 10:05").await;
    assert_eq!(
        orders_of(&orders, "climate.salon").last().unwrap().2["temperature"],
        json!(20.0)
    );
    climat.stop().await;
}

/// Hystérésis (bande 0,3) : pièce à 20,0 dans la bande, nouveau cycle →
/// vers le bord bas (19,7) : on laisse redescendre (maintien).
#[tokio::test(start_paused = true)]
async fn inside_the_band_a_new_cycle_holds() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 10:00"));
    thermostat(&core, "climate.salon", 20.0, 21.0);
    sensor(&core, "sensor.salon_temperature", 20.0);
    let _orders = devices(&core, clock.clone());
    let climat = start(&core, clock.clone()).await;
    let handle = climat.handle();
    piloted(
        &handle,
        "climate.salon",
        json!([temperature_block("00:00", 20.0)]),
    )
    .await;
    call(
        &handle,
        "enable_room_sensor_assist",
        Some("climate.salon"),
        json!({"room_temperature_entity_id": "sensor.salon_temperature"}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 10:01").await;
    let room = view(&handle, "room").await;
    let zone = &room["zones"]["climate.salon"];
    assert_eq!(zone["hysteresis_phase"], "towards_lower", "{zone}");
    assert_eq!(zone["status"], "holding");
    // 21 + (19,7 − 20) = 20,7 → protection : la pièce n'est pas au-dessus
    // de 20, donc pas de garde ; arrondi bas → 20,5.
    assert_eq!(zone["applied_temperature"], 20.5);
    // La pièce tombe sous 19,7 : on repart vers le haut (20,3).
    sensor(&core, "sensor.salon_temperature", 19.6);
    until(&clock, "2026-12-08 10:02").await;
    let room = view(&handle, "room").await;
    assert_eq!(
        room["zones"]["climate.salon"]["hysteresis_phase"],
        "towards_upper"
    );
    climat.stop().await;
}

/// Zone Somfy (préréglages) : la correction est bloquée et le dit.
#[tokio::test(start_paused = true)]
async fn a_preset_zone_is_never_corrected() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 10:00"));
    somfy(&core, "climate.rdc", "confort", 20.0);
    sensor(&core, "sensor.rdc_temperature", 17.0);
    let orders = devices(&core, clock.clone());
    let climat = start(&core, clock.clone()).await;
    let handle = climat.handle();
    piloted(
        &handle,
        "climate.rdc",
        json!([
            preset_block("06:15", "confort"),
            preset_block("21:30", "eco")
        ]),
    )
    .await;
    call(
        &handle,
        "enable_room_sensor_assist",
        Some("climate.rdc"),
        json!({"room_temperature_entity_id": "sensor.rdc_temperature"}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 10:05").await;
    let room = view(&handle, "room").await;
    assert_eq!(room["zones"]["climate.rdc"]["status"], "blocked");
    assert_eq!(room["zones"]["climate.rdc"]["reason"], "preset_only");
    let entity = core.states.get(&id("sensor.climat_rdc_piece")).unwrap();
    assert_eq!(entity.state(), "bloquée");
    assert!(
        orders_of(&orders, "climate.rdc")
            .iter()
            .all(|(_, service, _)| service != "set_temperature")
    );
    climat.stop().await;
}

/// Une sonde de pièce muette est signalée au diagnostic, puis s'efface
/// quand la mesure revient.
#[tokio::test(start_paused = true)]
async fn a_silent_room_sensor_reaches_the_diagnostics() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 10:00"));
    thermostat(&core, "climate.salon", 20.0, 20.0);
    sensor(&core, "sensor.salon_temperature", 19.5);
    let _orders = devices(&core, clock.clone());
    let climat = start(&core, clock.clone()).await;
    let handle = climat.handle();
    piloted(
        &handle,
        "climate.salon",
        json!([temperature_block("00:00", 20.0)]),
    )
    .await;
    call(
        &handle,
        "set_room_sensor_settings",
        Some("climate.salon"),
        json!({"room_temperature_entity_id": "sensor.salon_temperature"}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "enable_room_sensor_assist",
        Some("climate.salon"),
        json!({}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 10:01").await;
    let codes = |diagnostics: &serde_json::Value| -> Vec<String> {
        diagnostics["issues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|issue| issue["code"].as_str().unwrap().to_owned())
            .collect()
    };
    let before = view(&handle, "diagnostics").await;
    assert!(
        !codes(&before).contains(&"room_sensor_unavailable".to_owned()),
        "{before}"
    );

    state(&core, "sensor.salon_temperature", "unavailable");
    until(&clock, "2026-12-08 10:02").await;
    let silent = view(&handle, "diagnostics").await;
    assert!(
        codes(&silent).contains(&"room_sensor_unavailable".to_owned()),
        "{silent}"
    );
    assert!(
        silent["zones"]["climate.salon"]["issue_codes"]
            .as_array()
            .unwrap()
            .contains(&json!("room_sensor_unavailable")),
        "{silent}"
    );

    sensor(&core, "sensor.salon_temperature", 19.5);
    until(&clock, "2026-12-08 10:03").await;
    let back = view(&handle, "diagnostics").await;
    assert!(
        !codes(&back).contains(&"room_sensor_unavailable".to_owned()),
        "{back}"
    );
    climat.stop().await;
}
