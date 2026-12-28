//! Outils communs des tests bout en bout du lot 2 (préchauffage, sonde de
//! pièce, retour prévu) : horloge virtuelle, appareils simulés, moteur avec
//! les extensions du hub.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    dead_code,
    reason = "tests"
)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use ha_climat::engine::Clock;
use ha_climat::extension;
use ha_climat::{Climat, ClimatError, Config, Handle, Storage};
use ha_core::{Attributes, Core, EntityId, Event, Origin};
use jiff::Timestamp;
use jiff::tz::TimeZone;
use serde_json::{Value, json};

pub const ALL_DAYS: [&str; 7] = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];

pub fn paris() -> TimeZone {
    TimeZone::posix("CET-1CEST,M3.5.0,M10.5.0/3").unwrap()
}

/// Heure de Paris → instant.
pub fn local(text: &str) -> Timestamp {
    jiff::civil::DateTime::strptime("%Y-%m-%d %H:%M", text)
        .unwrap()
        .to_zoned_datetime(paris())
        .unwrap()
        .timestamp()
}

pub fn attributes(value: Value) -> Attributes {
    match value {
        Value::Object(map) => map,
        _ => Attributes::new(),
    }
}

pub fn id(text: &str) -> EntityId {
    EntityId::new(text).unwrap()
}

/// Un thermostat à degrés : `heat`, consigne, température mesurée.
pub fn thermostat(core: &Core, entity: &str, target: f64, current: f64) {
    core.states
        .set(
            id(entity),
            "heat",
            attributes(json!({
                "friendly_name": entity,
                "temperature": target,
                "current_temperature": current,
                "hvac_modes": ["off", "heat"],
                "min_temp": 7, "max_temp": 30, "target_temp_step": 0.5,
            })),
        )
        .unwrap();
}

/// Change la température mesurée d'un thermostat (sans toucher au reste).
pub fn measure(core: &Core, entity: &str, current: f64) {
    let state = core.states.get(&id(entity)).unwrap();
    let mut attrs = state.attributes().clone();
    attrs.insert("current_temperature".into(), json!(current));
    core.states
        .set(id(entity), state.state().to_owned(), attrs)
        .unwrap();
}

/// Une zone Somfy : préréglages confort / éco / programme, et sa mesure.
pub fn somfy(core: &Core, entity: &str, preset: &str, current: f64) {
    core.states
        .set(
            id(entity),
            "heat",
            attributes(json!({
                "friendly_name": entity,
                "temperature": if preset == "eco" { 16.0 } else { 19.0 },
                "current_temperature": current,
                "preset_mode": preset,
                "hvac_modes": ["off", "heat"],
                "preset_modes": ["confort", "eco", "programme"],
                "min_temp": 7, "max_temp": 30, "target_temp_step": 0.5,
            })),
        )
        .unwrap();
}

/// Un capteur numérique (sonde, extérieur).
pub fn sensor(core: &Core, entity: &str, value: f64) {
    core.states
        .set(
            id(entity),
            value.to_string(),
            attributes(json!({"unit_of_measurement": "°C"})),
        )
        .unwrap();
}

/// Un état quelconque (présence…).
pub fn state(core: &Core, entity: &str, value: &str) {
    core.states
        .set(id(entity), value, Attributes::new())
        .unwrap();
}

/// Un ordre reçu par un appareil simulé.
#[derive(Debug, Clone, PartialEq)]
pub struct Order {
    pub at: Timestamp,
    pub entity: String,
    pub service: String,
    pub data: Value,
}

/// Les appareils simulés : ils obéissent tout de suite (consigne ou
/// préréglage), sans changer leur mesure.
pub fn devices(core: &Arc<Core>, clock: Clock) -> Arc<Mutex<Vec<Order>>> {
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
            let Some(state) = core.states.get(entity_id) else {
                continue;
            };
            let mut attrs = state.attributes().clone();
            match service.as_str() {
                "set_temperature" => {
                    if let Some(t) = data.get("temperature") {
                        attrs.insert("temperature".into(), t.clone());
                    }
                }
                "set_preset_mode" => {
                    let preset = data["preset_mode"].as_str().unwrap_or_default();
                    attrs.insert("preset_mode".into(), json!(preset));
                    attrs.insert(
                        "temperature".into(),
                        json!(if preset == "eco" { 16.0 } else { 19.0 }),
                    );
                }
                _ => continue,
            }
            core.states
                .set(entity_id.clone(), state.state().to_owned(), attrs)
                .unwrap();
        }
    });
    orders
}

/// Les `climat_event` émis.
pub fn climat_events(core: &Arc<Core>) -> Arc<Mutex<Vec<Attributes>>> {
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

pub fn named(events: &Mutex<Vec<Attributes>>, name: &str) -> Vec<Attributes> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e["event"] == json!(name))
        .cloned()
        .collect()
}

/// Le moteur avec les extensions du hub.
pub async fn start(core: &Arc<Core>, clock: Clock) -> Climat {
    let config = Config {
        tz: paris(),
        clock,
        extensions: extension::defaults(),
    };
    Climat::start(Arc::clone(core), Storage::memory(), config)
        .await
        .unwrap()
}

pub async fn call(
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

pub fn temperature_block(start: &str, temperature: f64) -> Value {
    json!({"start": start, "action": "set_temperature", "temperature": temperature})
}

pub fn preset_block(start: &str, preset: &str) -> Value {
    json!({"start": start, "action": "set_climate_options", "preset_mode": preset})
}

/// Ajoute une zone pilotée (pas en observation) avec la même journée tous
/// les jours.
pub async fn piloted(handle: &Handle, zone: &str, blocks: Value) {
    call(
        handle,
        "add_zone",
        Some(zone),
        json!({"observe_only": false}),
    )
    .await
    .unwrap();
    call(
        handle,
        "set_daily_schedule",
        Some(zone),
        json!({"weekdays": ALL_DAYS, "blocks": blocks}),
    )
    .await
    .unwrap();
}

/// Avance l'horloge virtuelle jusqu'à `at` (heure de Paris).
pub async fn until(clock: &Clock, at: &str) {
    let target = local(at);
    let now = clock.now();
    if target > now {
        let delta = Duration::try_from(target.duration_since(now)).unwrap();
        tokio::time::sleep(delta).await;
    }
    // Laisse le moteur traiter ce qui tombe à cet instant.
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
}

/// Les ordres d'une entité, `(heure locale HH:MM, service, données)`.
pub fn orders_of(orders: &Mutex<Vec<Order>>, entity: &str) -> Vec<(String, String, Value)> {
    orders
        .lock()
        .unwrap()
        .iter()
        .filter(|o| o.entity == entity)
        .map(|o| {
            (
                o.at.to_zoned_datetime(paris())
                    .strftime("%d %H:%M:%S")
                    .to_string(),
                o.service.clone(),
                o.data.clone(),
            )
        })
        .collect()
}

/// La vue d'une extension.
pub async fn view(handle: &Handle, extension: &str) -> Value {
    handle.view().await.unwrap()["extensions"][extension].clone()
}
