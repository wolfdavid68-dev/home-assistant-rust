//! Préchauffage adaptatif, bout en bout : moteur, horloge virtuelle,
//! appareils simulés.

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

/// Une zone à degrés : nuit à 17 °C depuis 22 h, 20 °C à 7 h. Pièce à 17 :
/// écart 3 °C → modèle initial 30 + 25 × 3 = 105 min → départ à 5 h 15.
#[tokio::test(start_paused = true)]
async fn a_degree_zone_starts_early_then_learns_how_long_it_took() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 00:00"));
    thermostat(&core, "climate.salon", 17.0, 17.0);
    let orders = devices(&core, clock.clone());
    let events = climat_events(&core);
    let climat = start(&core, clock.clone()).await;
    let handle = climat.handle();
    piloted(
        &handle,
        "climate.salon",
        json!([
            temperature_block("07:00", 20.0),
            temperature_block("22:00", 17.0)
        ]),
    )
    .await;
    call(
        &handle,
        "set_preheat_settings",
        Some("climate.salon"),
        json!({"enabled": true}),
    )
    .await
    .unwrap();

    until(&clock, "2026-12-08 01:00").await;
    let preheat = view(&handle, "preheat").await;
    let zone = &preheat["zones"]["climate.salon"];
    assert_eq!(zone["status"], "planned", "{zone}");
    assert_eq!(zone["plan"]["lead_minutes"], 105);
    assert_eq!(zone["plan"]["model_source"], "initial_model");
    assert_eq!(
        zone["plan"]["preconditioning_when"],
        json!(local("2026-12-08 05:15").to_string())
    );
    let entity = core
        .states
        .get(&id("sensor.climat_salon_prechauffage"))
        .unwrap();
    assert_eq!(entity.state(), local("2026-12-08 05:15").to_string());

    until(&clock, "2026-12-08 05:14").await;
    assert!(
        orders_of(&orders, "climate.salon")
            .iter()
            .all(|(_, _, data)| data["temperature"] != json!(20.0)),
        "{:?}",
        orders_of(&orders, "climate.salon")
    );
    until(&clock, "2026-12-08 05:16").await;
    let sent = orders_of(&orders, "climate.salon");
    let (at, service, data) = sent.last().unwrap();
    assert_eq!(service, "set_temperature");
    assert_eq!(data["temperature"], json!(20.0));
    assert!(at.starts_with("08 05:15"), "{at}");
    let applied = named(&events, "climate_target_applied");
    assert_eq!(applied.last().unwrap()["source"], "preconditioning");
    assert_eq!(
        named(&events, "preconditioning_observation_started").len(),
        1
    );

    // La pièce chauffe ; à 6 h 00 elle atteint 19,8 (≥ 20 − 0,3).
    until(&clock, "2026-12-08 05:40").await;
    measure(&core, "climate.salon", 18.6);
    until(&clock, "2026-12-08 06:00").await;
    measure(&core, "climate.salon", 19.8);
    until(&clock, "2026-12-08 06:01").await;
    let recorded = named(&events, "preconditioning_observation_recorded");
    assert_eq!(recorded.len(), 1, "{recorded:?}");
    assert_eq!(recorded[0]["quality"], "complete");
    assert_eq!(recorded[0]["minutes_to_reach"], 45);
    let preheat = view(&handle, "preheat").await;
    assert_eq!(
        preheat["zones"]["climate.salon"]["learning"]["heat"]["complete"],
        1
    );
    let document = handle.view().await.unwrap()["document"].clone();
    let sample = &document["preheat_learning"]["zones"]["climate.salon"][0];
    assert_eq!(sample["startup_minutes"], 105);
    assert_eq!(sample["delta_t"], 3.0);

    // À 7 h, l'heure du bloc : pas de second envoi (déjà à 20).
    until(&clock, "2026-12-08 07:05").await;
    let twenty = orders_of(&orders, "climate.salon")
        .into_iter()
        .filter(|(_, _, d)| d["temperature"] == json!(20.0))
        .count();
    assert_eq!(twenty, 1);
    climat.stop().await;
}

/// Pas atteint à l'heure du bloc : échantillon partiel.
#[tokio::test(start_paused = true)]
async fn a_target_not_reached_in_time_gives_a_partial_sample() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 00:00"));
    thermostat(&core, "climate.salon", 17.0, 17.0);
    let _orders = devices(&core, clock.clone());
    let events = climat_events(&core);
    let climat = start(&core, clock.clone()).await;
    let handle = climat.handle();
    piloted(
        &handle,
        "climate.salon",
        json!([
            temperature_block("07:00", 20.0),
            temperature_block("22:00", 17.0)
        ]),
    )
    .await;
    call(
        &handle,
        "set_preheat_settings",
        Some("climate.salon"),
        json!({"enabled": true}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 06:30").await;
    measure(&core, "climate.salon", 19.0);
    until(&clock, "2026-12-08 07:01").await;
    let recorded = named(&events, "preconditioning_observation_recorded");
    assert_eq!(recorded.len(), 1, "{recorded:?}");
    assert_eq!(recorded[0]["quality"], "partial");
    // La remise à zéro efface l'apprentissage.
    call(
        &handle,
        "reset_preheat_learning",
        Some("climate.salon"),
        json!({"direction": "heat"}),
    )
    .await
    .unwrap();
    let document = handle.view().await.unwrap()["document"].clone();
    assert!(
        document["preheat_learning"]["zones"]
            .get("climate.salon")
            .is_none()
    );
    climat.stop().await;
}

/// Zone Somfy à préréglages : préchauffée grâce à `preset_temperatures`
/// (confort = 19 °C). Pièce à 17 : écart 2 → 80 min → confort à 4 h 55.
#[tokio::test(start_paused = true)]
async fn a_preset_zone_is_preheated_with_the_temperature_of_its_preset() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 00:00"));
    somfy(&core, "climate.rdc", "eco", 17.0);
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
    // Sans température de préréglage : rien.
    call(
        &handle,
        "set_preheat_settings",
        Some("climate.rdc"),
        json!({"enabled": true}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 00:10").await;
    let preheat = view(&handle, "preheat").await;
    assert_eq!(
        preheat["zones"]["climate.rdc"]["reason"],
        "target_not_resolved"
    );
    call(
        &handle,
        "set_preheat_settings",
        Some("climate.rdc"),
        json!({"preset_temperatures": {"confort": 19.0, "eco": 16.0}}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 04:54").await;
    assert!(
        orders_of(&orders, "climate.rdc").is_empty(),
        "{:?}",
        orders_of(&orders, "climate.rdc")
    );
    until(&clock, "2026-12-08 04:56").await;
    let sent = orders_of(&orders, "climate.rdc");
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert!(sent[0].0.starts_with("08 04:55"), "{sent:?}");
    assert_eq!(sent[0].1, "set_preset_mode");
    assert_eq!(sent[0].2["preset_mode"], "confort");
    climat.stop().await;
}

/// Un dépendant ne part qu'après son maître : le bureau (écart 4 °C,
/// 130 min → 4 h 50) attend le salon (écart 3 °C → 5 h 15).
#[tokio::test(start_paused = true)]
async fn a_dependent_zone_waits_for_its_master() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 00:00"));
    thermostat(&core, "climate.salon", 17.0, 17.0);
    thermostat(&core, "climate.bureau", 16.0, 16.0);
    let orders = devices(&core, clock.clone());
    let climat = start(&core, clock.clone()).await;
    let handle = climat.handle();
    piloted(
        &handle,
        "climate.salon",
        json!([
            temperature_block("07:00", 20.0),
            temperature_block("22:00", 17.0)
        ]),
    )
    .await;
    piloted(
        &handle,
        "climate.bureau",
        json!([
            temperature_block("07:00", 20.0),
            temperature_block("22:00", 16.0)
        ]),
    )
    .await;
    call(
        &handle,
        "set_preheat_settings",
        Some("climate.salon"),
        json!({"enabled": true}),
    )
    .await
    .unwrap();
    // Pas de chaîne, pas soi-même.
    assert!(
        call(
            &handle,
            "set_preheat_settings",
            Some("climate.bureau"),
            json!({"enabled": true, "master_entity_id": "climate.bureau"}),
        )
        .await
        .is_err()
    );
    call(
        &handle,
        "set_preheat_settings",
        Some("climate.bureau"),
        json!({"enabled": true, "master_entity_id": "climate.salon"}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 05:00").await;
    assert!(
        orders_of(&orders, "climate.bureau")
            .iter()
            .all(|(_, _, d)| d["temperature"] != json!(20.0))
    );
    let preheat = view(&handle, "preheat").await;
    let bureau = &preheat["zones"]["climate.bureau"]["plan"];
    assert_eq!(bureau["lead_minutes"], 130);
    assert_eq!(bureau["dependency"]["master"], "climate.salon");
    until(&clock, "2026-12-08 05:17").await;
    let salon = orders_of(&orders, "climate.salon");
    let bureau = orders_of(&orders, "climate.bureau");
    assert!(salon.last().unwrap().0.starts_with("08 05:15"), "{salon:?}");
    let last = bureau.last().unwrap();
    assert_eq!(last.2["temperature"], json!(20.0));
    assert!(
        last.0.starts_with("08 05:15") || last.0.starts_with("08 05:16"),
        "{bureau:?}"
    );
    climat.stop().await;
}

/// En observation : le plan est calculé et publié, rien ne part.
#[tokio::test(start_paused = true)]
async fn in_observation_the_plan_is_shown_but_nothing_is_sent() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 00:00"));
    thermostat(&core, "climate.salon", 17.0, 17.0);
    let orders = devices(&core, clock.clone());
    let climat = start(&core, clock.clone()).await;
    let handle = climat.handle();
    call(&handle, "add_zone", Some("climate.salon"), json!({}))
        .await
        .unwrap();
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.salon"),
        json!({"weekdays": ALL_DAYS, "blocks": [temperature_block("07:00", 20.0), temperature_block("22:00", 17.0)]}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_preheat_settings",
        Some("climate.salon"),
        json!({"enabled": true}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 05:30").await;
    let full = handle.view().await.unwrap();
    assert_eq!(full["state"]["zones"]["climate.salon"]["source"], "preheat");
    assert_eq!(
        full["extensions"]["preheat"]["zones"]["climate.salon"]["status"],
        "active"
    );
    assert!(
        orders_of(&orders, "climate.salon").is_empty(),
        "{:?}",
        orders_of(&orders, "climate.salon")
    );
    climat.stop().await;
}

/// Une sonde de pièce mal choisie (la météo de dehors) donne une avance
/// énorme ; une fois la sonde retirée, le plan se refait avec la sonde du
/// thermostat, sans attendre un autre changement ni le prochain réveil.
#[tokio::test(start_paused = true)]
async fn a_plan_follows_the_change_of_room_sensor() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-09 22:00"));
    somfy(&core, "climate.rdc", "eco", 19.6);
    sensor(&core, "sensor.meteo_temperature", 4.3);
    sensor(&core, "sensor.temperature_exterieure", 3.9);
    let orders = devices(&core, clock.clone());
    let climat = start(&core, clock.clone()).await;
    let handle = climat.handle();
    // En observation, comme une zone qu'on vient d'ajouter.
    call(&handle, "add_zone", Some("climate.rdc"), json!({}))
        .await
        .unwrap();
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [
            preset_block("06:15", "confort"),
            preset_block("21:30", "eco")
        ]}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "enable_room_sensor_assist",
        Some("climate.rdc"),
        json!({"room_temperature_entity_id": "sensor.meteo_temperature"}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_preheat_settings",
        Some("climate.rdc"),
        json!({"enabled": true, "preset_temperatures": {"confort": 19.0, "eco": 16.0},
            "outdoor_temperature_entity_id": "sensor.temperature_exterieure"}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-09 22:10").await;
    let preheat = view(&handle, "preheat").await;
    let zone = &preheat["zones"]["climate.rdc"];
    assert_eq!(zone["status"], "planned", "{zone}");
    assert_eq!(zone["plan"]["lead_minutes"], 400, "{zone}");
    assert_eq!(
        zone["plan"]["temperature_source_entity_id"],
        "sensor.meteo_temperature"
    );

    call(
        &handle,
        "disable_room_sensor_assist",
        Some("climate.rdc"),
        json!({"room_temperature_entity_id": null}),
    )
    .await
    .unwrap();
    // Tout de suite : le plan ne garde pas l'ancienne sonde jusqu'au
    // prochain réveil.
    let preheat = view(&handle, "preheat").await;
    let zone = &preheat["zones"]["climate.rdc"];
    // 19,6 °C au thermostat pour 19 visés : plus rien à préchauffer.
    assert_eq!(zone["status"], "idle", "{zone}");
    assert_eq!(zone["reason"], "delta_too_small", "{zone}");
    let sent = orders_of(&orders, "climate.rdc");
    assert!(sent.is_empty(), "{sent:?}");
    climat.stop().await;
}

/// Sur un vrai hub, d'autres capteurs changent sans arrêt : le réveil
/// périodique du moteur ne doit pas être repoussé à chaque fois, sinon un
/// plan écarté par l'anti-rebond ne serait jamais refait.
#[tokio::test(start_paused = true)]
async fn a_busy_hub_does_not_starve_the_periodic_replan() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 00:00"));
    thermostat(&core, "climate.salon", 17.0, 17.0);
    let _orders = devices(&core, clock.clone());
    let climat = start(&core, clock.clone()).await;
    let handle = climat.handle();
    piloted(
        &handle,
        "climate.salon",
        json!([
            temperature_block("07:00", 20.0),
            temperature_block("22:00", 17.0)
        ]),
    )
    .await;
    call(
        &handle,
        "set_preheat_settings",
        Some("climate.salon"),
        json!({"enabled": true}),
    )
    .await
    .unwrap();
    // Un capteur sans rapport change toutes les 20 s, pendant tout l'essai.
    let busy = |seconds: u64| {
        let core = core.clone();
        async move {
            for step in 0..u32::try_from(seconds / 20).unwrap() {
                tokio::time::sleep(std::time::Duration::from_secs(20)).await;
                sensor(&core, "sensor.compteur", f64::from(step));
                for _ in 0..20 {
                    tokio::task::yield_now().await;
                }
            }
        }
    };
    busy(120).await;
    let preheat = view(&handle, "preheat").await;
    assert_eq!(
        preheat["zones"]["climate.salon"]["plan"]["lead_minutes"], 105,
        "{preheat}"
    );
    // La pièce perd 1 °C, puis 10 s plus tard encore un peu : le second
    // changement tombe dans l'anti-rebond du plan tout juste refait.
    measure(&core, "climate.salon", 16.5);
    busy(20).await;
    measure(&core, "climate.salon", 16.0);
    busy(180).await;
    let preheat = view(&handle, "preheat").await;
    // 30 + 25 × 4 = 130 min.
    assert_eq!(
        preheat["zones"]["climate.salon"]["plan"]["lead_minutes"], 130,
        "{preheat}"
    );
    climat.stop().await;
}
