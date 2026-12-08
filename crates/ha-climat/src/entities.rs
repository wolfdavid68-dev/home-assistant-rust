//! Les entités publiées par le moteur (propriétaire `climat`, décision 9).
//!
//! | Entité | État |
//! |---|---|
//! | `select.climat_mode` | « Défaut », le nom d'un mode, ou « Manuel » |
//! | `switch.climat_planning` | `on` (planning actif) / `off` (pause globale) |
//! | `sensor.climat_prochain_evenement` | l'instant du prochain bloc (horodatage) |
//! | `sensor.climat_etat` | `pause`, `forçage`, `planning` ou `inactif` |
//! | `sensor.climat_<zone>_consigne` | la consigne (°C), le préréglage, `arrêt` ou `aucune` |
//! | `sensor.climat_<zone>_forcage` | `aucun`, `coup de chaud`, `pause`, `manuel` ou `désactivée` |
//! | `sensor.climat_<zone>_controle` | `automatique`, `manuel` ou `observation` |
//! | `sensor.climat_<zone>_envoi` | l'état de l'envoi ([`crate::delivery::Status::label`]) |
//!
//! `<zone>` : l'identifiant du `climate.*` sans le domaine (`rdc`), ou
//! `groupe_<nom>` pour un groupe de pièce.

use std::collections::BTreeMap;

use ha_core::{Attributes, EntityId};
use serde_json::{Value, json};

use crate::delivery::Report;
use crate::extension::EntityState;
use crate::model::{Action, Document, GlobalMode, zone_slug};
use crate::resolve::{Occurrence, Resolution, Source};
use crate::services::{DEFAULT_OPTION, MANUAL_OPTION, MODE_ENTITY, PLANNING_ENTITY};
use crate::time::iso;

/// Le prochain événement.
pub const NEXT_EVENT_ENTITY: &str = "sensor.climat_prochain_evenement";
/// L'état du planificateur.
pub const STATE_ENTITY: &str = "sensor.climat_etat";
/// Événements gardés dans l'attribut `events` du prochain événement.
const NEXT_EVENTS: usize = 10;

fn entity(id: &str, state: impl Into<String>, attributes: Value) -> Option<EntityState> {
    Some(EntityState {
        entity_id: EntityId::new(id).ok()?,
        state: state.into(),
        attributes: match attributes {
            Value::Object(mut map) => {
                map.retain(|_, v| !v.is_null());
                map
            }
            _ => Attributes::new(),
        },
    })
}

/// Le choix affiché par `select.climat_mode`.
#[must_use]
pub fn mode_option(document: &Document) -> String {
    if let Some(mode) = document.active_mode() {
        return mode.name.clone();
    }
    let global = &document.global;
    if global.base_profile_ids.is_empty() && global.zone_profile_overrides.is_empty() {
        DEFAULT_OPTION.to_owned()
    } else {
        MANUAL_OPTION.to_owned()
    }
}

/// Ce que montre `sensor.climat_<zone>_consigne`.
fn target_state(resolution: &Resolution) -> String {
    let Some(intent) = &resolution.intent else {
        return "aucune".into();
    };
    match intent.action {
        Action::TurnOff => "arrêt".into(),
        Action::SetTemperature => intent
            .temperature
            .or(intent.target_temp_low)
            .map_or_else(|| intent.label(), |t| format!("{t}")),
        _ => intent.label(),
    }
}

fn zone_name(document: &Document, zone: &str) -> String {
    document
        .zones
        .get(zone)
        .and_then(|z| z.name.clone())
        .or_else(|| document.room_groups.get(zone).map(|g| g.name.clone()))
        .unwrap_or_else(|| zone_slug(zone))
}

/// Toutes les entités du moteur.
#[must_use]
pub fn build(
    document: &Document,
    resolutions: &[Resolution],
    reports: &BTreeMap<String, Report>,
    timeline: &[Occurrence],
) -> Vec<EntityState> {
    let global = &document.global;
    let mut options = vec![DEFAULT_OPTION.to_owned()];
    options.extend(document.modes.iter().map(|m| m.name.clone()));
    options.push(MANUAL_OPTION.to_owned());
    let mut entities = vec![
        entity(
            MODE_ENTITY,
            mode_option(document),
            json!({
                "friendly_name": "Mode du chauffage",
                "icon": "mdi:home-thermometer",
                "options": options,
                "mode_id": document.active_mode().map(|m| m.key.clone()),
                "base_profile_ids": global.base_profile_ids,
                "zone_profile_overrides": global.zone_profile_overrides,
            }),
        ),
        entity(
            PLANNING_ENTITY,
            if global.mode == GlobalMode::Auto {
                "on"
            } else {
                "off"
            },
            json!({
                "friendly_name": "Planning du chauffage",
                "icon": "mdi:calendar-clock",
                "paused_until": global.paused_until.map(iso),
                "paused_started_at": global.paused_started_at.map(iso),
            }),
        ),
    ];
    let next = timeline.first();
    entities.push(entity(
        NEXT_EVENT_ENTITY,
        next.map_or_else(|| "unknown".to_owned(), |o| iso(o.when)),
        json!({
            "friendly_name": "Prochain changement du chauffage",
            "device_class": "timestamp",
            "zone": next.map(|o| o.zone.clone()),
            "action": next.map(|o| o.intent.action.as_str()),
            "label": next.map(|o| o.intent.label()),
            "intent": next.map(|o| &o.intent),
            "weekday": next.map(|o| crate::time::weekday_key(o.weekday)),
            "start": next.map(|o| o.start.to_string()),
            "when": next.map(|o| iso(o.when)),
            "target_when": next.and_then(|o| o.target_when).map(iso),
            "event_count": timeline.len(),
            "events": timeline.iter().take(NEXT_EVENTS).map(Occurrence::to_json).collect::<Vec<_>>(),
        }),
    ));
    let status = if global.mode != GlobalMode::Auto {
        "pause"
    } else if document
        .zones
        .values()
        .any(|z| z.boost.is_some() || !z.pauses.is_empty())
    {
        "forçage"
    } else if resolutions.iter().any(|r| r.source == Source::Schedule) {
        "planning"
    } else {
        "inactif"
    };
    entities.push(entity(
        STATE_ENTITY,
        status,
        json!({
            "friendly_name": "État du chauffage",
            "global_mode": global.mode,
            "paused_until": global.paused_until.map(iso),
            "paused_started_at": global.paused_started_at.map(iso),
            "zones": document.zones.len(),
        }),
    ));
    for resolution in resolutions {
        entities.extend(zone_entities(
            document,
            resolution,
            reports.get(&resolution.zone),
        ));
    }
    entities.into_iter().flatten().collect()
}

fn zone_entities(
    document: &Document,
    resolution: &Resolution,
    report: Option<&Report>,
) -> Vec<Option<EntityState>> {
    let zone = resolution.zone.as_str();
    let Some(z) = document.zones.get(zone) else {
        return Vec::new();
    };
    let slug = zone_slug(zone);
    let name = zone_name(document, zone);
    let manual = z.manual();
    let forcing = if !z.enabled {
        "désactivée"
    } else if z.boost.is_some() {
        "coup de chaud"
    } else if z.pauses.iter().any(|p| !p.is_manual()) {
        "pause"
    } else if manual.is_some() {
        "manuel"
    } else {
        "aucun"
    };
    let control = if z.observe_only {
        "observation"
    } else if manual.is_some() {
        "manuel"
    } else {
        "automatique"
    };
    let profile = resolution
        .owner
        .profile()
        .and_then(|id| document.profile(id));
    let mode = document.active_mode();
    let report = report.cloned().unwrap_or_default();
    vec![
        entity(
            &format!("sensor.climat_{slug}_consigne"),
            target_state(resolution),
            json!({
                "friendly_name": format!("{name} : consigne"),
                "icon": "mdi:thermostat",
                "zone": zone,
                "source": resolution.source.as_str(),
                "label": resolution.intent.as_ref().map(crate::model::Intent::label),
                "intent": resolution.intent,
                "block": resolution.block.as_ref().map(Occurrence::to_json),
                "next": resolution.upcoming.first().map(Occurrence::to_json),
                "observe_only": z.observe_only,
            }),
        ),
        entity(
            &format!("sensor.climat_{slug}_forcage"),
            forcing,
            json!({
                "friendly_name": format!("{name} : forçage"),
                "icon": "mdi:hand-back-right",
                "zone": zone,
                "started_at": z.boost.as_ref().map(|b| iso(b.started_at))
                    .or_else(|| z.pauses.iter().map(|p| p.started_at).min().map(iso)),
                "until": z.boost.as_ref().map(|b| iso(b.until)).or_else(|| z.pause_until().map(iso)),
                "action": z.pause_action(),
                "boost": z.boost.as_ref().map(|b| json!({"intent": b.intent, "until": iso(b.until)})),
                "pause_count": z.pauses.len(),
                "pause_ids": z.pauses.iter().map(|p| p.pause_id.clone()).collect::<Vec<_>>(),
                "manual": manual.map(|m| json!({"until": m.until.map(iso), "info": m.manual})),
            }),
        ),
        entity(
            &format!("sensor.climat_{slug}_controle"),
            control,
            json!({
                "friendly_name": format!("{name} : contrôle"),
                "icon": "mdi:robot",
                "zone": zone,
                "schedule_source": resolution.owner.to_json(),
                "profile_id": profile.map(|p| p.key.clone()),
                "profile_name": profile.map(|p| p.name.clone()),
                "mode_id": mode.map(|m| m.key.clone()),
                "mode_name": mode.map(|m| m.name.clone()),
                "manual_source": manual.and_then(|m| m.manual.as_ref()).map(|i| i.source),
                "manual_started_at": manual.map(|m| iso(m.started_at)),
                "manual_until": manual.and_then(|m| m.until).map(iso),
                "manual_policy": manual.and_then(|m| m.manual.as_ref()).map(|i| i.policy),
                "external_change_policy": z.external_change_policy,
            }),
        ),
        entity(
            &format!("sensor.climat_{slug}_envoi"),
            report.status.label(),
            {
                let mut attributes = report.to_json();
                if let Value::Object(map) = &mut attributes {
                    map.insert("friendly_name".into(), json!(format!("{name} : envoi")));
                    map.insert("icon".into(), json!("mdi:send-check"));
                    map.insert("zone".into(), json!(zone));
                }
                attributes
            },
        ),
    ]
}
