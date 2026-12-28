//! Le moteur en entier, avec une horloge virtuelle (`tokio::time::pause`)
//! et des appareils simulés sur le bus.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use ha_climat::engine::Clock;
use ha_climat::extension::Extensions;
use ha_climat::{Climat, ClimatError, Config, Handle, Storage};
use ha_core::{Attributes, Core, EntityId, Event, Health, Origin};
use jiff::Timestamp;
use jiff::tz::TimeZone;
use serde_json::{Value, json};

fn paris() -> TimeZone {
    TimeZone::posix("CET-1CEST,M3.5.0,M10.5.0/3").unwrap()
}

/// Heure de Paris → instant.
fn local(text: &str) -> Timestamp {
    jiff::civil::DateTime::strptime("%Y-%m-%d %H:%M", text)
        .unwrap()
        .to_zoned_datetime(paris())
        .unwrap()
        .timestamp()
}

fn attributes(value: Value) -> Attributes {
    match value {
        Value::Object(map) => map,
        _ => Attributes::new(),
    }
}

fn id(text: &str) -> EntityId {
    EntityId::new(text).unwrap()
}

/// Une zone Somfy : préréglages confort / éco / programme.
fn somfy_state(core: &Core, entity: &str, preset: &str, owner: Option<&'static str>) {
    let attrs = attributes(json!({
        "friendly_name": entity,
        "temperature": if preset == "eco" { 16.0 } else { 19.0 },
        "preset_mode": preset,
        "hvac_modes": ["off", "heat"],
        "preset_modes": ["confort", "eco", "programme"],
        "min_temp": 7, "max_temp": 30, "target_temp_step": 0.5,
    }));
    match owner {
        Some(owner) => core
            .states
            .set_by(owner, id(entity), "heat", attrs)
            .unwrap(),
        None => core.states.set(id(entity), "heat", attrs).unwrap(),
    };
}

/// Un ordre reçu par un appareil simulé.
#[derive(Debug, Clone, PartialEq)]
struct Order {
    at: Timestamp,
    entity: String,
    service: String,
    data: Value,
}

#[derive(Clone, Copy, PartialEq)]
enum Device {
    /// Obéit tout de suite.
    Obeys,
    /// Ne fait rien.
    Deaf,
    /// Répond « accepté » (intégration qui répond) sans changer d'état.
    AcceptsOnly,
}

/// Les appareils simulés : ils notent chaque ordre `climate.*`.
fn devices(core: &Arc<Core>, clock: Clock, behaviour: Device) -> Arc<Mutex<Vec<Order>>> {
    let orders = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&orders);
    let core = Arc::clone(core);
    let mut events = core.bus.subscribe();
    tokio::spawn(async move {
        while let Ok(event) = events.recv().await {
            let Event::CallService {
                domain,
                service,
                entity_id,
                data,
                command,
                ..
            } = event.as_ref()
            else {
                continue;
            };
            if domain != "climate" {
                continue;
            }
            seen.lock().unwrap().push(Order {
                at: clock.now(),
                entity: entity_id.to_string(),
                service: service.clone(),
                data: Value::Object(data.clone()),
            });
            match behaviour {
                Device::Obeys if service == "set_preset_mode" => {
                    let preset = data["preset_mode"].as_str().unwrap().to_owned();
                    let owner = core.states.owner_of(entity_id);
                    let owner = owner.as_deref().map(|_| "somfy");
                    somfy_state(&core, entity_id.as_str(), &preset, owner);
                }
                Device::AcceptsOnly => core.command_done(*command, Ok(())),
                _ => {}
            }
        }
    });
    orders
}

/// Les `climat_event` émis.
fn climat_events(core: &Arc<Core>) -> Arc<Mutex<Vec<Attributes>>> {
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&events);
    let mut bus = core.bus.subscribe();
    tokio::spawn(async move {
        while let Ok(event) = bus.recv().await {
            if let Event::Fired { event_type, data } = event.as_ref()
                && event_type == "climat_event"
            {
                seen.lock().unwrap().push(data.clone());
            }
        }
    });
    events
}

fn event_names(events: &Mutex<Vec<Attributes>>) -> Vec<String> {
    events
        .lock()
        .unwrap()
        .iter()
        .map(|e| e["event"].as_str().unwrap().to_owned())
        .collect()
}

async fn start(core: &Arc<Core>, store: &Storage, clock: Clock) -> Climat {
    let config = Config {
        tz: paris(),
        clock,
        extensions: Extensions::new(),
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

fn preset_block(start: &str, preset: &str) -> Value {
    json!({"start": start, "action": "set_climate_options", "preset_mode": preset})
}

const ALL_DAYS: [&str; 7] = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];

/// Le planning d'aujourd'hui (règle de la maison, novembre 2026) : confort
/// à 6 h 15, éco à 21 h 30 ; un Mode « Jour » (activé par l'automatisation
/// qui lit l'agenda) : éco de 6 h à 18 h, sauf le lundi, toujours en
/// confort.
async fn house_schedule(handle: &Handle) {
    for zone in ["climate.rdc", "climate.etage"] {
        call(handle, "add_zone", Some(zone), json!({}))
            .await
            .unwrap();
        call(
            handle,
            "set_daily_schedule",
            Some(zone),
            json!({"weekdays": ALL_DAYS, "blocks": [
                preset_block("06:15", "confort"), preset_block("21:30", "eco")]}),
        )
        .await
        .unwrap();
    }
    let jour_week = |monday: bool| {
        let workday = json!({"blocks": [
            preset_block("06:00", "eco"), preset_block("18:00", "confort"), preset_block("21:30", "eco")]});
        let mut week = serde_json::Map::new();
        for day in ALL_DAYS {
            week.insert(day.into(), workday.clone());
        }
        if monday {
            week.insert(
                "monday".into(),
                json!({"blocks": [preset_block("06:15", "confort"), preset_block("21:30", "eco")]}),
            );
        }
        Value::Object(week)
    };
    call(
        handle,
        "save_profile",
        None,
        json!({"profile": {"key": "jour", "name": "Jour", "color": "#3366CC", "zones": {
            "climate.rdc": {"behavior": "schedule", "schedule": jour_week(true), "day_layout": "individual"},
            "climate.etage": {"behavior": "schedule", "schedule": jour_week(true), "day_layout": "individual"},
        }}}),
    )
    .await
    .unwrap();
    call(
        handle,
        "save_mode",
        None,
        json!({"mode": {"key": "jour", "name": "Jour", "profile_ids": ["jour"]}}),
    )
    .await
    .unwrap();
}

/// La référence : ce que font les automatisations actuelles, en ordres qui
/// changent quelque chose (l'éco de 6 h d'un jour « Jour » ne change rien :
/// on y est depuis 21 h 30).
fn automation_orders(days: &[(&str, bool)]) -> Vec<(Timestamp, &'static str)> {
    let mut orders = Vec::new();
    for (date, jour) in days {
        let monday = jiff::civil::Date::strptime("%Y-%m-%d", date)
            .unwrap()
            .weekday()
            == jiff::civil::Weekday::Monday;
        if *jour && !monday {
            orders.push((local(&format!("{date} 18:00")), "confort"));
        } else {
            orders.push((local(&format!("{date} 06:15")), "confort"));
        }
        orders.push((local(&format!("{date} 21:30")), "eco"));
    }
    orders
}

#[tokio::test(start_paused = true)]
async fn the_default_schedule_and_the_jour_mode_match_the_current_automations() {
    let core = Arc::new(Core::new());
    let start_at = local("2026-12-07 00:00");
    let clock = Clock::virtual_at(start_at);
    for zone in ["climate.rdc", "climate.etage"] {
        somfy_state(&core, zone, "eco", None);
    }
    let orders = devices(&core, clock.clone(), Device::Obeys);
    let events = climat_events(&core);
    let store = Storage::memory();
    let climat = start(&core, &store, clock.clone()).await;
    let handle = climat.handle();
    house_schedule(&handle).await;
    for zone in ["climate.rdc", "climate.etage"] {
        call(
            &handle,
            "set_zone_options",
            Some(zone),
            json!({"observe_only": false}),
        )
        .await
        .unwrap();
    }
    // Les jours « Jour » de l'agenda (le lundi 14 aussi : il reste en confort).
    let days = [
        ("2026-12-07", false),
        ("2026-12-08", true),
        ("2026-12-09", false),
        ("2026-12-10", true),
        ("2026-12-11", false),
        ("2026-12-12", true),
        ("2026-12-13", false),
        ("2026-12-14", true),
    ];
    let origin = tokio::time::Instant::now();
    for (date, jour) in days {
        // L'automatisation de l'agenda choisit le mode à 0 h 05.
        let at = local(&format!("{date} 00:05"));
        tokio::time::sleep_until(origin + Duration::try_from(at.duration_since(start_at)).unwrap())
            .await;
        let option = if jour { "Jour" } else { "Défaut" };
        core.call_service_from(
            Origin::Automation("Planning Jour".into()),
            "select",
            "select_option",
            id("select.climat_mode"),
            attributes(json!({"option": option})),
        )
        .unwrap();
    }
    let end = local("2026-12-14 23:59");
    tokio::time::sleep_until(origin + Duration::try_from(end.duration_since(start_at)).unwrap())
        .await;

    let expected = automation_orders(&days);
    for zone in ["climate.rdc", "climate.etage"] {
        let got: Vec<(Timestamp, String)> = orders
            .lock()
            .unwrap()
            .iter()
            .filter(|o| o.entity == zone)
            .map(|o| {
                assert_eq!(o.service, "set_preset_mode", "{o:?}");
                (o.at, o.data["preset_mode"].as_str().unwrap().to_owned())
            })
            .collect();
        let want: Vec<(Timestamp, String)> = expected
            .iter()
            .map(|(t, p)| (*t, (*p).to_owned()))
            .collect();
        assert_eq!(got, want, "{zone}");
    }
    // Aucun écho du moteur n'a été pris pour un geste manuel.
    let names = event_names(&events);
    assert!(
        !names
            .iter()
            .any(|n| n == "external_climate_change_detected"),
        "{names:?}"
    );
    assert!(names.iter().any(|n| n == "climate_target_applied"));
    // Le sélecteur montre le mode.
    assert_eq!(
        core.states.get(&id("select.climat_mode")).unwrap().state(),
        "Jour"
    );
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn a_zone_in_observation_sends_nothing() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 06:00"));
    somfy_state(&core, "climate.rdc", "eco", None);
    let orders = devices(&core, clock.clone(), Device::Obeys);
    let store = Storage::memory();
    let climat = start(&core, &store, clock).await;
    let handle = climat.handle();
    call(&handle, "add_zone", Some("climate.rdc"), json!({}))
        .await
        .unwrap();
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [preset_block("06:15", "confort"), preset_block("21:30", "eco")]}),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_mins(30)).await;
    assert!(orders.lock().unwrap().is_empty());
    let consigne = core.states.get(&id("sensor.climat_rdc_consigne")).unwrap();
    assert_eq!(consigne.state(), "confort");
    let envoi = core.states.get(&id("sensor.climat_rdc_envoi")).unwrap();
    assert_eq!(envoi.state(), "observation");
    assert_eq!(
        envoi.attributes()["would_send"][0]["service"],
        json!("climate.set_preset_mode")
    );
    assert_eq!(
        core.states
            .get(&id("sensor.climat_rdc_controle"))
            .unwrap()
            .state(),
        "observation"
    );
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn an_order_that_does_not_take_is_resent_twice_then_given_up() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 06:14"));
    somfy_state(&core, "climate.rdc", "eco", None);
    let orders = devices(&core, clock.clone(), Device::Deaf);
    let store = Storage::memory();
    let climat = start(&core, &store, clock).await;
    let handle = climat.handle();
    call(
        &handle,
        "add_zone",
        Some("climate.rdc"),
        json!({"observe_only": false}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [preset_block("06:15", "confort"), preset_block("21:30", "eco")]}),
    )
    .await
    .unwrap();
    // Le planning vient d'être enregistré : le bloc courant (éco de la veille)
    // est déjà en place, rien ne part.
    tokio::time::sleep(Duration::from_secs(30)).await;
    assert!(orders.lock().unwrap().is_empty());
    // 6 h 15 : un envoi, puis deux renvois (2 s et 10 s), puis abandon.
    tokio::time::sleep(Duration::from_secs(60)).await;
    let times: Vec<i64> = orders
        .lock()
        .unwrap()
        .iter()
        .map(|o| o.at.duration_since(local("2026-12-07 06:15")).as_secs())
        .collect();
    assert_eq!(times, [0, 2, 12]);
    let envoi = core.states.get(&id("sensor.climat_rdc_envoi")).unwrap();
    assert_eq!(envoi.state(), "non confirmé");
    assert_eq!(envoi.attributes()["retry_count"], json!(2));
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn an_integration_that_answers_counts_as_success_and_is_resent_once() {
    let core = Arc::new(Core::new());
    core.answers_commands("somfy");
    core.report("somfy", "Somfy", Health::Connected);
    let clock = Clock::virtual_at(local("2026-12-07 06:14"));
    somfy_state(&core, "climate.rdc", "eco", Some("somfy"));
    let orders = devices(&core, clock.clone(), Device::AcceptsOnly);
    let store = Storage::memory();
    let climat = start(&core, &store, clock).await;
    let handle = climat.handle();
    call(
        &handle,
        "add_zone",
        Some("climate.rdc"),
        json!({"observe_only": false}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [preset_block("06:15", "confort"), preset_block("21:30", "eco")]}),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_secs(70)).await;
    assert_eq!(
        core.states
            .get(&id("sensor.climat_rdc_envoi"))
            .unwrap()
            .state(),
        "réussi"
    );
    tokio::time::sleep(Duration::from_mins(5)).await;
    let count = orders.lock().unwrap().len();
    assert_eq!(count, 2, "un envoi et un seul renvoi");
    assert_eq!(
        core.states
            .get(&id("sensor.climat_rdc_envoi"))
            .unwrap()
            .state(),
        "non confirmé"
    );
    climat.stop().await;
}

async fn piloted_zone(
    core: &Arc<Core>,
    clock: Clock,
    policy: &str,
) -> (Climat, Arc<Mutex<Vec<Order>>>, Arc<Mutex<Vec<Attributes>>>) {
    somfy_state(core, "climate.rdc", "confort", None);
    let orders = devices(core, clock.clone(), Device::Obeys);
    let events = climat_events(core);
    let store = Storage::memory();
    let climat = start(core, &store, clock).await;
    let handle = climat.handle();
    call(
        &handle,
        "add_zone",
        Some("climate.rdc"),
        json!({"observe_only": false}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [preset_block("06:15", "confort"), preset_block("21:30", "eco")]}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_external_change_policy",
        Some("climate.rdc"),
        json!({"policy": policy}),
    )
    .await
    .unwrap();
    (climat, orders, events)
}

#[tokio::test(start_paused = true)]
async fn a_gesture_on_the_device_becomes_a_manual_adjustment_until_the_next_block() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 12:00"));
    let (climat, orders, events) = piloted_zone(&core, clock, "until_next_block").await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    // Quelqu'un passe en éco dans l'appli du fabricant.
    somfy_state(&core, "climate.rdc", "eco", None);
    tokio::time::sleep(Duration::from_secs(5)).await;
    let names = event_names(&events);
    assert!(
        names.contains(&"external_climate_change_detected".to_owned()),
        "{names:?}"
    );
    assert!(
        names.contains(&"zone_control_changed".to_owned()),
        "{names:?}"
    );
    assert_eq!(
        core.states
            .get(&id("sensor.climat_rdc_controle"))
            .unwrap()
            .state(),
        "manuel"
    );
    assert!(orders.lock().unwrap().is_empty(), "rien n'est renvoyé");
    // 21 h 30 : le réglage manuel prend fin, le planning reprend (éco : déjà là).
    tokio::time::sleep(Duration::from_hours(10)).await;
    assert_eq!(
        core.states
            .get(&id("sensor.climat_rdc_controle"))
            .unwrap()
            .state(),
        "automatique"
    );
    // 6 h 15 le lendemain : confort.
    tokio::time::sleep(Duration::from_hours(9)).await;
    let sent: Vec<String> = orders
        .lock()
        .unwrap()
        .iter()
        .map(|o| o.data["preset_mode"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(sent, ["confort"]);
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn a_thermostat_back_on_its_own_schedule_is_put_back_whatever_the_policy() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 12:00"));
    let (climat, orders, events) = piloted_zone(&core, clock, "until_next_block").await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    // Le thermostat repasse sur son programme interne.
    somfy_state(&core, "climate.rdc", "programme", None);
    tokio::time::sleep(Duration::from_secs(5)).await;
    let names = event_names(&events);
    assert!(
        names.contains(&"external_change_reasserted".to_owned()),
        "{names:?}"
    );
    assert_eq!(
        core.states
            .get(&id("sensor.climat_rdc_controle"))
            .unwrap()
            .state(),
        "automatique",
        "ce n'est pas un réglage manuel"
    );
    let sent: Vec<String> = orders
        .lock()
        .unwrap()
        .iter()
        .map(|o| o.data["preset_mode"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(sent, ["confort"]);
    // Et « programme » n'entre pas dans un planning.
    let error = call(
        &climat.handle(),
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [preset_block("06:15", "programme")]}),
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("programme"), "{error}");
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn keep_automatic_puts_the_schedule_back() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 12:00"));
    let (climat, orders, events) = piloted_zone(&core, clock, "keep_automatic").await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    somfy_state(&core, "climate.rdc", "eco", None);
    tokio::time::sleep(Duration::from_secs(5)).await;
    let names = event_names(&events);
    // Chaque édition (ici la politique) s'annonce aux écrans.
    assert!(
        names.contains(&"configuration_changed".to_owned()),
        "{names:?}"
    );
    assert!(
        names.contains(&"external_change_reasserted".to_owned()),
        "{names:?}"
    );
    let sent: Vec<String> = orders
        .lock()
        .unwrap()
        .iter()
        .map(|o| o.data["preset_mode"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(sent, ["confort"]);
    assert_eq!(
        core.states.get(&id("climate.rdc")).unwrap().attributes()["preset_mode"],
        json!("confort")
    );
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn an_order_from_an_automation_is_a_manual_change() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 12:00"));
    let (climat, orders, events) = piloted_zone(&core, clock, "for_duration").await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    core.call_service_from(
        Origin::Automation("Garde".into()),
        "climate",
        "set_preset_mode",
        id("climate.rdc"),
        attributes(json!({"preset_mode": "eco"})),
    )
    .unwrap();
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert!(event_names(&events).contains(&"zone_control_changed".to_owned()));
    let controle = core.states.get(&id("sensor.climat_rdc_controle")).unwrap();
    assert_eq!(controle.state(), "manuel");
    assert_eq!(
        controle.attributes()["manual_policy"],
        json!("for_duration")
    );
    // Deux heures plus tard (durée par défaut), retour au planning : confort.
    tokio::time::sleep(Duration::from_mins(121)).await;
    let last = orders.lock().unwrap().last().cloned().unwrap();
    assert_eq!(last.data["preset_mode"], json!("confort"));
    assert_eq!(last.entity, "climate.rdc");
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn boost_pause_and_services_from_the_bus() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 22:00"));
    somfy_state(&core, "climate.rdc", "eco", None);
    let orders = devices(&core, clock.clone(), Device::Obeys);
    let events = climat_events(&core);
    let store = Storage::memory();
    let climat = start(&core, &store, clock).await;
    let handle = climat.handle();
    call(
        &handle,
        "add_zone",
        Some("climate.rdc"),
        json!({"observe_only": false}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [preset_block("06:15", "confort"), preset_block("21:30", "eco")]}),
    )
    .await
    .unwrap();
    // Une automatisation demande un coup de chaud d'une heure.
    core.call_service_from(
        Origin::Automation("Soirée".into()),
        "climat",
        "boost",
        id("climate.rdc"),
        attributes(json!({"preset_mode": "confort", "duration_minutes": 60})),
    )
    .unwrap();
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(
        core.states
            .get(&id("sensor.climat_rdc_forcage"))
            .unwrap()
            .state(),
        "coup de chaud"
    );
    tokio::time::sleep(Duration::from_mins(61)).await;
    assert_eq!(
        core.states
            .get(&id("sensor.climat_rdc_forcage"))
            .unwrap()
            .state(),
        "aucun"
    );
    let sent: Vec<String> = orders
        .lock()
        .unwrap()
        .iter()
        .map(|o| o.data["preset_mode"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        sent,
        ["confort", "eco"],
        "le coup de chaud, puis le bloc courant"
    );
    let names = event_names(&events);
    assert!(names.contains(&"boost_started".to_owned()));
    let ended = events
        .lock()
        .unwrap()
        .iter()
        .find(|e| e["event"] == "boost_ended")
        .cloned()
        .unwrap();
    assert_eq!(ended["reason"], json!("expired"));
    assert_eq!(ended["restoration"]["type"], json!("schedule"));

    // Pause globale par l'interrupteur, puis reprise.
    core.call_service_from(
        Origin::User("x".into()),
        "switch",
        "turn_off",
        id("switch.climat_planning"),
        Attributes::new(),
    )
    .unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(
        core.states
            .get(&id("switch.climat_planning"))
            .unwrap()
            .state(),
        "off"
    );
    assert_eq!(
        core.states.get(&id("sensor.climat_etat")).unwrap().state(),
        "pause"
    );
    core.call_service_from(
        Origin::User("x".into()),
        "switch",
        "turn_on",
        id("switch.climat_planning"),
        Attributes::new(),
    )
    .unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(
        core.states
            .get(&id("switch.climat_planning"))
            .unwrap()
            .state(),
        "on"
    );
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn the_document_and_its_revision_survive_a_restart() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 12:00"));
    somfy_state(&core, "climate.rdc", "confort", None);
    let store = Storage::memory();
    let climat = start(&core, &store, clock.clone()).await;
    let handle = climat.handle();
    let first = call(&handle, "add_zone", Some("climate.rdc"), json!({}))
        .await
        .unwrap();
    let second = call(
        &handle,
        "set_zone_options",
        Some("climate.rdc"),
        json!({"name": "Rez-de-chaussée"}),
    )
    .await
    .unwrap();
    assert_eq!(second, first + 1);
    // Un geste du quotidien ne change pas la révision.
    call(&handle, "pause", None, json!({"duration_minutes": 30}))
        .await
        .unwrap();
    // Une édition faite sur une révision périmée est refusée.
    let stale = handle
        .call(
            Origin::User("test".into()),
            "set_zone_options",
            Some("climate.rdc".into()),
            attributes(json!({"enabled": false})),
            Some(first),
        )
        .await
        .unwrap_err();
    assert_eq!(stale, ClimatError::Conflict { current: second });
    // Une erreur de validation ne change rien.
    let invalid = call(&handle, "add_zone", Some("light.salon"), json!({}))
        .await
        .unwrap_err();
    assert!(matches!(invalid, ClimatError::Invalid(_)), "{invalid:?}");
    let view = handle.view().await.unwrap();
    assert_eq!(view["revision"], json!(second));
    assert_eq!(view["state"]["global"]["mode"], json!("paused"));
    climat.stop().await;

    let climat = start(&core, &store, clock).await;
    let view = climat.handle().view().await.unwrap();
    assert_eq!(view["revision"], json!(second));
    assert_eq!(
        view["document"]["zones"]["climate.rdc"]["name"],
        json!("Rez-de-chaussée")
    );
    assert_eq!(view["state"]["global"]["mode"], json!("paused"));
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn a_pause_that_ended_while_stopped_is_closed_at_startup() {
    let core = Arc::new(Core::new());
    let start_at = local("2026-12-07 12:00");
    somfy_state(&core, "climate.rdc", "eco", None);
    let store = Storage::memory();
    let climat = start(&core, &store, Clock::virtual_at(start_at)).await;
    let handle = climat.handle();
    call(
        &handle,
        "add_zone",
        Some("climate.rdc"),
        json!({"observe_only": false}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [preset_block("06:15", "confort"), preset_block("21:30", "eco")]}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "pause_zone",
        Some("climate.rdc"),
        json!({"duration_minutes": 30}),
    )
    .await
    .unwrap();
    climat.stop().await;

    // Redémarrage une heure plus tard : la pause est close, le bloc courant
    // (confort) est renvoyé.
    let clock = Clock::virtual_at(local("2026-12-07 13:00"));
    let orders = devices(&core, clock.clone(), Device::Obeys);
    let events = climat_events(&core);
    let climat = start(&core, &store, clock).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    let names = event_names(&events);
    assert!(
        names.contains(&"zone_pause_removed".to_owned()),
        "{names:?}"
    );
    assert!(names.contains(&"zone_resumed".to_owned()));
    let sent = orders.lock().unwrap().clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].data["preset_mode"], json!("confort"));
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn preview_changes_nothing() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 12:00"));
    let store = Storage::memory();
    let climat = start(&core, &store, clock).await;
    let handle = climat.handle();
    call(&handle, "add_zone", Some("climate.rdc"), json!({}))
        .await
        .unwrap();
    let preview = handle
        .preview(
            "set_daily_schedule",
            Some("climate.rdc".into()),
            attributes(json!({"weekdays": ALL_DAYS, "blocks": [preset_block("06:15", "confort")]})),
        )
        .await
        .unwrap();
    assert_eq!(
        preview["weeks"]["climate.rdc"]["monday"][0]["start"],
        json!("06:15")
    );
    assert_eq!(preview["timeline"].as_array().unwrap().len(), 7);
    let view = handle.view().await.unwrap();
    assert_eq!(view["timeline"], json!([]));
    climat.stop().await;
}

#[tokio::test(start_paused = true)]
async fn a_room_group_sends_to_all_its_members_or_to_the_selected_one() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 06:14"));
    for zone in ["climate.rdc", "climate.etage"] {
        somfy_state(&core, zone, "eco", None);
    }
    let orders = devices(&core, clock.clone(), Device::Obeys);
    let store = Storage::memory();
    let climat = start(&core, &store, clock).await;
    let handle = climat.handle();
    call(
        &handle,
        "save_room_group",
        None,
        json!({"key": "group.maison", "group": {"name": "Maison", "members": ["climate.rdc", "climate.etage"]}}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "add_zone",
        Some("group.maison"),
        json!({"observe_only": false}),
    )
    .await
    .unwrap();
    // Un service visant un membre vise la zone du groupe.
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [
            preset_block("06:15", "confort"), preset_block("12:00", "eco"), preset_block("21:30", "eco")]}),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_mins(2)).await;
    let mut targets: Vec<String> = orders
        .lock()
        .unwrap()
        .iter()
        .map(|o| o.entity.clone())
        .collect();
    targets.sort();
    assert_eq!(targets, ["climate.etage", "climate.rdc"]);
    assert_eq!(
        core.states
            .get(&id("sensor.climat_groupe_maison_envoi"))
            .unwrap()
            .state(),
        "réussi"
    );

    // Envoi au seul membre choisi.
    call(
        &handle,
        "save_room_group",
        None,
        json!({"key": "group.maison", "group": {"name": "Maison", "members": ["climate.rdc", "climate.etage"],
               "delivery_mode": "selected", "delivery_entity_id": "climate.etage"}}),
    )
    .await
    .unwrap();
    orders.lock().unwrap().clear();
    tokio::time::sleep(Duration::from_hours(6)).await;
    let targets: Vec<String> = orders
        .lock()
        .unwrap()
        .iter()
        .map(|o| o.entity.clone())
        .collect();
    assert_eq!(targets, ["climate.etage"]);
    climat.stop().await;
}

/// Une zone passée en observation pendant qu'un envoi attend son contrôle :
/// plus rien ne part, pas même un renvoi.
#[tokio::test(start_paused = true)]
async fn a_zone_put_in_observation_during_a_delivery_gets_no_resend() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 06:14"));
    somfy_state(&core, "climate.rdc", "eco", None);
    let orders = devices(&core, clock.clone(), Device::Deaf);
    let store = Storage::memory();
    let climat = start(&core, &store, clock).await;
    let handle = climat.handle();
    call(
        &handle,
        "add_zone",
        Some("climate.rdc"),
        json!({"observe_only": false}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [preset_block("06:15", "confort"), preset_block("21:30", "eco")]}),
    )
    .await
    .unwrap();
    // 6 h 15 vient de passer : l'ordre est parti, son contrôle est à venir.
    tokio::time::sleep(Duration::from_secs(61)).await;
    assert_eq!(orders.lock().unwrap().len(), 1, "l'ordre de 6 h 15");
    call(
        &handle,
        "set_zone_options",
        Some("climate.rdc"),
        json!({"observe_only": true}),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_mins(10)).await;
    let sent = orders.lock().unwrap().clone();
    assert_eq!(sent.len(), 1, "{sent:?}");
    climat.stop().await;
}

/// Au redémarrage, un thermostat resté sur son propre programme est repris
/// tout de suite, sans attendre le bloc suivant.
#[tokio::test(start_paused = true)]
async fn a_thermostat_on_its_own_schedule_at_startup_is_put_back_at_once() {
    let core = Arc::new(Core::new());
    let clock = Clock::virtual_at(local("2026-12-07 12:00"));
    somfy_state(&core, "climate.rdc", "confort", None);
    let store = Storage::memory();
    let climat = start(&core, &store, clock).await;
    let handle = climat.handle();
    call(
        &handle,
        "add_zone",
        Some("climate.rdc"),
        json!({"observe_only": false}),
    )
    .await
    .unwrap();
    call(
        &handle,
        "set_daily_schedule",
        Some("climate.rdc"),
        json!({"weekdays": ALL_DAYS, "blocks": [preset_block("06:15", "confort"), preset_block("21:30", "eco")]}),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_secs(5)).await;
    climat.stop().await;

    // Pendant l'arrêt, le thermostat repasse sur son programme.
    somfy_state(&core, "climate.rdc", "programme", None);
    let clock = Clock::virtual_at(local("2026-12-07 12:30"));
    let orders = devices(&core, clock.clone(), Device::Obeys);
    let climat = start(&core, &store, clock).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    let sent: Vec<String> = orders
        .lock()
        .unwrap()
        .iter()
        .map(|o| o.data["preset_mode"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(sent, ["confort"]);
    climat.stop().await;
}
