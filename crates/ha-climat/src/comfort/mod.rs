//! Confort et qualité d'air (spécification §8), **en observation
//! seulement** : le module mesure, classe, prévient et publie, il n'envoie
//! jamais d'ordre au chauffage.
//!
//! * [`settings`] : les réglages d'une zone (`Zone::comfort`) ;
//! * [`formulas`] : point de rosée, humidité absolue, Humidex (une seule
//!   formule de Magnus) ;
//! * [`assess`] : l'évaluation pure d'une zone ;
//! * [`Comfort`] : l'extension du moteur : entités par zone
//!   (`sensor.climat_<z>_confort`, `_aeration`, `_air`), événement
//!   `comfort_assessment_changed` (seulement quand la clé sémantique
//!   change, jamais à la première évaluation), service `set_comfort`, vue.

pub mod assess;
pub mod formulas;
pub mod settings;

use std::collections::BTreeMap;

use ha_core::{Attributes, EntityId};
use jiff::Timestamp;
use serde_json::{Map, Value, json};

use crate::extension::{
    Ctx, EntityState, Extension, Observation, ObserveCtx, ServiceKind, ServiceSpec,
};
use crate::model::{Document, zone_slug};
pub use assess::{Assessment, assess};
pub use settings::ZoneSettings;

/// Le service qui règle le confort d'une zone.
pub const SET_COMFORT: &str = "set_comfort";

const SERVICES: &[ServiceSpec] = &[ServiceSpec {
    name: SET_COMFORT,
    kind: ServiceKind::Edit,
}];

/// L'événement émis quand le sens du bilan d'une zone change.
pub const EVENT: &str = "comfort_assessment_changed";

/// L'extension : un bilan par zone dont le confort est activé.
#[derive(Debug, Default)]
pub struct Comfort {
    /// Pour chaque zone : (clé sémantique, `range_summary`) de la dernière
    /// évaluation. Vide au démarrage : la première évaluation n'annonce rien.
    last: BTreeMap<String, (Value, Value)>,
}

fn zone_assessment(ctx: &Ctx<'_>, zone: &str, settings: &ZoneSettings) -> Assessment {
    assess(ctx.states, ctx.now, &ctx.document.members(zone), settings)
}

fn attributes(value: Value) -> Attributes {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

/// Fusion « merge patch » : un objet fusionne, `null` efface, le reste remplace.
fn merge(target: &mut Value, patch: &Value) {
    match (target, patch) {
        (Value::Object(target), Value::Object(patch)) => {
            for (key, value) in patch {
                if value.is_null() {
                    target.insert(key.clone(), Value::Null);
                } else {
                    merge(target.entry(key.clone()).or_insert(Value::Null), value);
                }
            }
        }
        (target, patch) => *target = patch.clone(),
    }
}

impl Comfort {
    fn evaluate(&mut self, ctx: &mut ObserveCtx<'_>) {
        let mut events = Vec::new();
        {
            let read = ctx.read();
            let enabled: Vec<&str> = read
                .document
                .zones
                .iter()
                .filter(|(_, z)| z.comfort.enabled)
                .map(|(key, _)| key.as_str())
                .collect();
            self.last.retain(|zone, _| enabled.contains(&zone.as_str()));
            for zone in enabled {
                let settings = &read.document.zones[zone].comfort;
                let assessment = zone_assessment(&read, zone, settings);
                let key = assessment.semantic_key();
                let summary = assessment.range_summary.clone();
                if let Some((previous_key, previous_summary)) = self.last.get(zone)
                    && *previous_key != key
                {
                    events.push(event_payload(zone, &assessment, previous_summary));
                }
                self.last.insert(zone.to_owned(), (key, summary));
            }
        }
        for payload in events {
            ctx.fire(EVENT, payload);
        }
    }
}

fn event_payload(zone: &str, a: &Assessment, previous_summary: &Value) -> Attributes {
    let status = |v: &Value| v.get("status").cloned();
    attributes(json!({
        "zone": zone,
        "condition": a.condition,
        "air_quality": a.air_quality,
        "data_quality": a.data_quality,
        "data_issues": a.data_issues,
        "range_summary": a.range_summary,
        "previous_range_summary": previous_summary,
        "range_summary_changed": a.range_summary != *previous_summary,
        "range_status_changed": status(&a.range_summary) != status(previous_summary),
        "temperature": a.temperature,
        "humidity": a.humidity,
        "co2": a.co2,
        "derived_metrics": a.derived_metrics,
        "comfort_zone": a.comfort_zone,
        "outdoor": a.outdoor,
        "ventilation_opportunity": a.ventilation_opportunity,
        "insights": a.insights,
    }))
}

/// L'état publié par `sensor.climat_<z>_aeration`. « unavailable » est réservé
/// aux appareils qui ne répondent plus (il déclenche l'alerte « ne répond
/// plus ») : un réglage éteint devient `not_monitored`, une donnée manquante
/// `unknown`. Le détail reste dans l'attribut `reason`.
fn entity_ventilation_state(v: &assess::VentilationOpportunity) -> &'static str {
    match (v.state, v.reason) {
        ("unavailable", "outdoor_comparison_disabled" | "monitoring_off") => "not_monitored",
        ("unavailable", _) => "unknown",
        (state, _) => state,
    }
}

fn sensor(id: &str, state: &str, attributes: Value) -> Option<EntityState> {
    Some(EntityState {
        entity_id: EntityId::new(id).ok()?,
        state: state.to_owned(),
        attributes: match attributes {
            Value::Object(mut map) => {
                map.retain(|_, v| !v.is_null());
                map
            }
            _ => Map::new(),
        },
    })
}

fn zone_name(document: &Document, zone: &str) -> String {
    document
        .zones
        .get(zone)
        .and_then(|z| z.name.clone())
        .or_else(|| document.room_groups.get(zone).map(|g| g.name.clone()))
        .unwrap_or_else(|| zone_slug(zone))
}

impl Extension for Comfort {
    fn name(&self) -> &'static str {
        "comfort"
    }

    fn watched(&self, document: &Document) -> Vec<String> {
        let mut list: Vec<String> = document
            .zones
            .values()
            .filter(|z| z.comfort.enabled)
            .flat_map(|z| z.comfort.entities())
            .collect();
        list.sort();
        list.dedup();
        list
    }

    fn observe(&mut self, ctx: &mut ObserveCtx<'_>, observation: &Observation<'_>) {
        if matches!(
            observation,
            Observation::Started | Observation::Tick | Observation::StateChanged { .. }
        ) {
            self.evaluate(ctx);
        }
    }

    fn next_wake(&self, ctx: &Ctx<'_>) -> Option<Timestamp> {
        ctx.document
            .zones
            .iter()
            .filter(|(_, z)| z.comfort.enabled)
            .filter_map(|(zone, z)| zone_assessment(ctx, zone, &z.comfort).next_deadline())
            .filter(|deadline| *deadline > ctx.now)
            .min()
    }

    fn services(&self) -> &'static [ServiceSpec] {
        SERVICES
    }

    fn service(
        &mut self,
        ctx: &mut ObserveCtx<'_>,
        name: &str,
        zone: Option<&str>,
        data: &Attributes,
    ) -> Result<(), String> {
        if name != SET_COMFORT {
            return Err(format!("service climat.{name} inconnu"));
        }
        let zone = zone.ok_or("climat.set_comfort vise une zone (entity_id)")?;
        let z = ctx
            .document
            .zones
            .get_mut(zone)
            .ok_or_else(|| format!("zone inconnue « {zone} »"))?;
        let mut value =
            serde_json::to_value(&z.comfort).map_err(|e| format!("réglages illisibles : {e}"))?;
        merge(&mut value, &Value::Object(data.clone()));
        let settings: ZoneSettings = serde_json::from_value(value)
            .map_err(|e| format!("réglages du confort refusés : {e}"))?;
        settings.validate()?;
        z.comfort = settings;
        ctx.changed();
        Ok(())
    }

    fn entities(&self, ctx: &Ctx<'_>) -> Vec<EntityState> {
        let mut list = Vec::new();
        for (zone, z) in &ctx.document.zones {
            let slug = zone_slug(zone);
            let name = zone_name(ctx.document, zone);
            let a = zone_assessment(ctx, zone, &z.comfort);
            let outdoor = a.outdoor.as_ref();
            let aeration = entity_ventilation_state(&a.ventilation_opportunity);
            list.extend(sensor(
                &format!("sensor.climat_{slug}_confort"),
                a.condition,
                json!({
                    "friendly_name": format!("{name} : confort"),
                    "icon": "mdi:sofa",
                    "zone": zone,
                    "label": assess::condition_label(a.condition),
                    "data_quality": a.data_quality,
                    "data_issues": a.data_issues,
                    "range_summary": a.range_summary,
                    "ventilation_opportunity": a.ventilation_opportunity.state,
                    "comfort_zone": a.comfort_zone,
                    "temperature": a.temperature,
                    "humidity": a.humidity,
                    "derived_metrics": a.derived_metrics,
                    "outdoor": outdoor,
                    "insights": a.insights,
                }),
            ));
            list.extend(sensor(
                &format!("sensor.climat_{slug}_aeration"),
                aeration,
                json!({
                    "friendly_name": format!("{name} : aération"),
                    "icon": "mdi:window-open-variant",
                    "zone": zone,
                    "label": assess::ventilation_label(aeration),
                    "evaluation_scope": a.ventilation_opportunity.evaluation_scope,
                    "reason": a.ventilation_opportunity.reason,
                    "potential_effects": a.ventilation_opportunity.potential_effects,
                    "blocked_by": a.ventilation_opportunity.blocked_by,
                }),
            ));
            list.extend(sensor(
                &format!("sensor.climat_{slug}_air"),
                a.air_quality,
                json!({
                    "friendly_name": format!("{name} : qualité de l'air"),
                    "icon": "mdi:molecule-co2",
                    "zone": zone,
                    "label": assess::air_label(a.air_quality),
                    "availability": a.co2.availability,
                    "co2": a.co2.value,
                    "unit": a.co2.unit,
                    "co2_source": a.co2.entity_id,
                }),
            ));
        }
        list
    }

    fn view(&self, ctx: &Ctx<'_>) -> Value {
        let zones: Map<String, Value> = ctx
            .document
            .zones
            .iter()
            .map(|(zone, z)| {
                let a = zone_assessment(ctx, zone, &z.comfort);
                let labels = json!({
                    "condition": assess::condition_label(a.condition),
                    "air_quality": assess::air_label(a.air_quality),
                    "ventilation": assess::ventilation_label(a.ventilation_opportunity.state),
                });
                (
                    zone.clone(),
                    json!({"settings": z.comfort, "assessment": a, "labels": labels}),
                )
            })
            .collect();
        json!({"zones": zones, "defaults": ZoneSettings::default()})
    }
}
