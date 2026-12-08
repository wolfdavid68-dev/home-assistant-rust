//! Absence et retour prévu, bout en bout.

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
use ha_climat::{Climat, Handle};
use ha_core::{Core, Origin};
use serde_json::{Value, json};
use support::*;

/// Le salon : 20 °C toute la journée par défaut ; le Mode « Absence » le
/// met à 16 °C.
async fn house(core: &Arc<Core>, clock: &Clock) -> (Climat, Handle) {
    let climat = start(core, clock.clone()).await;
    let handle = climat.handle();
    piloted(
        &handle,
        "climate.salon",
        json!([temperature_block("00:00", 20.0)]),
    )
    .await;
    let day = json!({"blocks": [temperature_block("00:00", 16.0)]});
    let week: serde_json::Map<String, Value> = ALL_DAYS
        .iter()
        .map(|d| ((*d).to_owned(), day.clone()))
        .collect();
    call(
        &handle,
        "save_profile",
        None,
        json!({"profile": {"key": "absence", "name": "Absence", "zones": {
            "climate.salon": {"behavior": "schedule", "schedule": week}}}}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "save_mode",
        None,
        json!({"mode": {"key": "absence", "name": "Absence", "profile_ids": ["absence"]}}),
    )
    .await
    .unwrap();
    (climat, handle)
}

fn temperatures(orders: &[(String, String, Value)]) -> Vec<(String, f64)> {
    orders
        .iter()
        .filter(|(_, s, _)| s == "set_temperature")
        .map(|(at, _, d)| (at[..8].to_owned(), d["temperature"].as_f64().unwrap()))
        .collect()
}

/// Sans source de présence : départ immédiat (16 °C), préparation à
/// 15 h 50 (écart 4 °C → 130 min avant 18 h), arrivée à 18 h.
#[tokio::test(start_paused = true)]
async fn a_planned_return_prepares_the_house_then_arrives() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 08:00"));
    thermostat(&core, "climate.salon", 20.0, 20.0);
    let orders = devices(&core, clock.clone());
    let events = climat_events(&core);
    let (climat, handle) = house(&core, &clock).await;
    call(
        &handle,
        "set_planned_return_settings",
        None,
        json!({"away_mode_id": "absence"}),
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
    // Une date passée est refusée.
    assert!(
        call(
            &handle,
            "start_planned_return",
            None,
            json!({"return_date": "2026-12-08", "return_time": "07:00"}),
        )
        .await
        .is_err()
    );
    call(
        &handle,
        "start_planned_return",
        None,
        json!({"return_date": "2026-12-08", "return_time": "18:00"}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 08:01").await;
    assert_eq!(
        temperatures(&orders_of(&orders, "climate.salon")),
        [("08 08:00".to_owned(), 16.0)]
    );
    let planned = view(&handle, "planned_return").await;
    assert_eq!(planned["status"], "away", "{planned}");
    assert_eq!(
        core.states.get(&id("select.climat_mode")).unwrap().state(),
        "Absence"
    );
    // La maison refroidit.
    measure(&core, "climate.salon", 16.0);
    until(&clock, "2026-12-08 12:00").await;
    let planned = view(&handle, "planned_return").await;
    let row = &planned["preparation"][0];
    assert_eq!(row["preparation"], "adaptive", "{row}");
    assert_eq!(row["state"], "pending");
    assert_eq!(row["lead_minutes"], 130);
    until(&clock, "2026-12-08 15:51").await;
    let sent = temperatures(&orders_of(&orders, "climate.salon"));
    assert_eq!(
        sent.last().unwrap(),
        &("08 15:50".to_owned(), 20.0),
        "{sent:?}"
    );
    let applied = named(&events, "climate_target_applied");
    assert_eq!(applied.last().unwrap()["source"], "planned_return");
    let planned = view(&handle, "planned_return").await;
    assert_eq!(planned["status"], "preparing");
    assert_eq!(
        planned["episode"]["preparing_entities"],
        json!(["climate.salon"])
    );
    // L'estimation recule (la pièce se réchauffe) : la préparation tient.
    measure(&core, "climate.salon", 19.0);
    until(&clock, "2026-12-08 16:30").await;
    assert_eq!(temperatures(&orders_of(&orders, "climate.salon")).len(), 2);
    until(&clock, "2026-12-08 18:01").await;
    let planned = view(&handle, "planned_return").await;
    assert_eq!(planned["episode"]["state"], "fulfilled", "{planned}");
    assert_eq!(
        core.states.get(&id("select.climat_mode")).unwrap().state(),
        "Défaut"
    );
    // Déjà à 20 : rien de plus n'est envoyé.
    assert_eq!(temperatures(&orders_of(&orders, "climate.salon")).len(), 2);
    let transitions: Vec<Value> = named(&events, "planned_return_changed")
        .iter()
        .map(|e| e["transition"].clone())
        .collect();
    assert_eq!(
        transitions,
        [
            json!("registered"),
            json!("departed"),
            json!("preparation_started"),
            json!("fulfilled")
        ]
    );
    climat.stop().await;
}

/// Départ détecté (personne absente 10 min), heure habituelle du jour ;
/// retour par la présence.
#[tokio::test(start_paused = true)]
async fn presence_starts_and_ends_an_absence() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 07:00"));
    thermostat(&core, "climate.salon", 20.0, 20.0);
    state(&core, "person.a", "home");
    let orders = devices(&core, clock.clone());
    let (climat, handle) = house(&core, &clock).await;
    call(
        &handle,
        "set_planned_return_settings",
        None,
        json!({"enabled": true, "occupancy_entity_ids": ["person.a"],
               "away_mode_id": "absence", "weekly": {"tuesday": "17:30"}}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 08:00").await;
    state(&core, "person.a", "not_home");
    until(&clock, "2026-12-08 08:05").await;
    // Revenu avant la fin du délai : la confirmation repart de zéro.
    state(&core, "person.a", "home");
    until(&clock, "2026-12-08 08:06").await;
    state(&core, "person.a", "not_home");
    until(&clock, "2026-12-08 08:15").await;
    assert!(
        temperatures(&orders_of(&orders, "climate.salon")).is_empty(),
        "{:?}",
        temperatures(&orders_of(&orders, "climate.salon"))
    );
    let planned = view(&handle, "planned_return").await;
    assert_eq!(planned["status"], "confirming_absence", "{planned}");
    until(&clock, "2026-12-08 08:17").await;
    let planned = view(&handle, "planned_return").await;
    assert_eq!(planned["episode"]["state"], "away", "{planned}");
    assert_eq!(planned["episode"]["origin"], "automatic");
    assert_eq!(
        planned["episode"]["return_at"],
        json!(local("2026-12-08 17:30").to_string())
    );
    assert_eq!(
        temperatures(&orders_of(&orders, "climate.salon")),
        [("08 08:16".to_owned(), 16.0)]
    );
    // Retour plus tôt que prévu, par la présence.
    state(&core, "person.a", "home");
    until(&clock, "2026-12-08 12:01").await;
    let planned = view(&handle, "planned_return").await;
    // L'épisode fini est effacé par la présence (verrou levé).
    assert_eq!(planned["episode"]["state"], Value::Null, "{planned}");
    let sent = temperatures(&orders_of(&orders, "climate.salon"));
    assert_eq!(sent.last().unwrap().1, 20.0, "{sent:?}");
    climat.stop().await;
}

/// Annuler pendant l'absence restaure la sélection d'avant ; choisir un
/// Mode à la main annule sans restaurer.
#[tokio::test(start_paused = true)]
async fn cancel_restores_but_an_explicit_mode_choice_does_not() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 08:00"));
    thermostat(&core, "climate.salon", 20.0, 20.0);
    let orders = devices(&core, clock.clone());
    let events = climat_events(&core);
    let (climat, handle) = house(&core, &clock).await;
    call(
        &handle,
        "set_planned_return_settings",
        None,
        json!({"away_mode_id": "absence"}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "start_planned_return",
        None,
        json!({"return_date": "2026-12-09", "return_time": "18:00"}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 09:00").await;
    call(&handle, "cancel_planned_return", None, json!({}))
        .await
        .unwrap();
    until(&clock, "2026-12-08 09:01").await;
    assert_eq!(
        core.states.get(&id("select.climat_mode")).unwrap().state(),
        "Défaut"
    );
    let sent = temperatures(&orders_of(&orders, "climate.salon"));
    assert_eq!(sent.last().unwrap().1, 20.0, "{sent:?}");
    assert!(
        call(&handle, "cancel_planned_return", None, json!({}))
            .await
            .is_err()
    );

    // Nouvel épisode, puis quelqu'un choisit un Mode.
    call(
        &handle,
        "start_planned_return",
        None,
        json!({"return_date": "2026-12-09", "return_time": "18:00"}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 09:30").await;
    core.call_service_from(
        Origin::Automation("Agenda".into()),
        "select",
        "select_option",
        id("select.climat_mode"),
        attributes(json!({"option": "Défaut"})),
    )
    .unwrap();
    until(&clock, "2026-12-08 09:32").await;
    let planned = view(&handle, "planned_return").await;
    assert_eq!(planned["episode"]["state"], "cancelled", "{planned}");
    assert_eq!(planned["episode"]["reason"], "selection_changed");
    let last = named(&events, "planned_return_changed");
    assert_eq!(last.last().unwrap()["transition"], "cancelled");
    climat.stop().await;
}

/// Avec une source de présence, un retour ponctuel attend le départ ;
/// personne n'est parti à l'heure d'arrivée : annulé, sans changer de Mode.
#[tokio::test(start_paused = true)]
async fn an_armed_return_without_departure_is_cancelled_at_arrival_time() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-08 08:00"));
    thermostat(&core, "climate.salon", 20.0, 20.0);
    state(&core, "person.a", "home");
    let orders = devices(&core, clock.clone());
    let events = climat_events(&core);
    let (climat, handle) = house(&core, &clock).await;
    call(
        &handle,
        "set_planned_return_settings",
        None,
        json!({"enabled": true, "occupancy_entity_ids": ["person.a"], "away_mode_id": "absence"}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "start_planned_return",
        None,
        json!({"return_date": "2026-12-08", "return_time": "12:00"}),
    )
    .await
    .unwrap();
    until(&clock, "2026-12-08 08:01").await;
    let planned = view(&handle, "planned_return").await;
    assert_eq!(planned["status"], "armed", "{planned}");
    until(&clock, "2026-12-08 12:01").await;
    // Quelqu'un est là : l'épisode terminé est aussitôt effacé ; l'événement
    // dit pourquoi il a pris fin.
    let ended = named(&events, "planned_return_changed");
    let last = ended.last().unwrap();
    assert_eq!(last["transition"], "cancelled", "{ended:?}");
    assert_eq!(last["reason"], "absence_not_confirmed_before_arrival");
    assert_eq!(
        core.states.get(&id("select.climat_mode")).unwrap().state(),
        "Défaut"
    );
    assert!(
        temperatures(&orders_of(&orders, "climate.salon")).is_empty(),
        "{:?}",
        temperatures(&orders_of(&orders, "climate.salon"))
    );
    climat.stop().await;
}
