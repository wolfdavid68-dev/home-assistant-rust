//! Préchauffage adaptatif (spécification §5) : le prochain bloc est
//! appliqué **en avance**, juste assez pour que la pièce soit à la consigne
//! à l'heure du bloc. L'avance est apprise, zone par zone et direction par
//! direction (`heat` / `cool`), à partir de ce qui s'est réellement passé.
//!
//! # Déroulé
//!
//! 1. **Cible et direction** ([`target_of`]) : seuls les blocs à consigne
//!    (`set_temperature`) sont concernés, jamais un arrêt. Écart par rapport
//!    à Velair : un bloc **préréglage** (`confort`, `eco` sur les zones
//!    Somfy) est aussi préchauffé si la zone donne la température de ce
//!    préréglage dans `preset_temperatures`.
//! 2. **Prédiction** ([`predict::predict`]) : modèle initial
//!    `30 + 25 × écart` tant qu'il n'y a pas 5 échantillons complets, puis
//!    percentile pondéré des min/° des échantillons semblables, plancher des
//!    échecs récents, arrondi aux 5 minutes, bornes `min_start` /
//!    `max_lead`.
//! 3. **Planification** ([`Extension::preheated`]) : départ = heure du bloc
//!    − avance, strictement après le début du bloc précédent ; une zone
//!    « dépendante » attend que son **maître** soit parti (§5.6). Le plan est
//!    recalculé quand la température bouge d'au moins 0,2 °C (anti-rebond
//!    30 s) ; une fois parti, il est **verrouillé** jusqu'à l'heure du bloc.
//! 4. **Apprentissage** : une session s'ouvre quand l'ordre anticipé est
//!    **accepté** par l'appareil ; elle se clôt « complète » dès que la
//!    cible est atteinte, « partielle » si elle ne l'est pas à l'heure du
//!    bloc ; elle est abandonnée sans rien écrire si un coup de chaud, une
//!    pause, un changement de planning ou de source s'en mêle. Les sessions
//!    vivent en mémoire (perdues au redémarrage, comme dans Velair).
//!
//! # Température de référence
//!
//! La sonde de pièce si la zone en a une ([`crate::room`]), sans repli si
//! elle est indisponible ; sinon `current_temperature` de l'appareil.

pub mod predict;

use std::collections::BTreeMap;

use ha_core::{Attributes, EntityId};
use jiff::{SignedDuration, Timestamp};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::extension::{
    Ctx, EntityState, Extension, Observation, ObserveCtx, ServiceKind, ServiceSpec,
};
use crate::model::{Action, Document, GlobalMode, Intent, zone_slug};
use crate::resolve::{self, Occurrence, Plan};
use crate::room;
use crate::time::{ts, weekday_key};

pub use predict::Prediction;

/// Anti-rebond d'un nouveau plan.
pub const REPLAN_DEBOUNCE: SignedDuration = SignedDuration::from_secs(30);
/// Variation de température qui fait recalculer un plan.
pub const REPLAN_MIN_TEMPERATURE_CHANGE: f64 = 0.2;
/// Échantillons gardés au plus par zone (garde-fou de validation).
const MAX_SAMPLES_PER_ZONE: usize = 1100;

// ---------------------------------------------------------------------------
// Réglages
// ---------------------------------------------------------------------------

/// La borne d'une plage qui sert de référence en mode fixe.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RangeReference {
    Low,
    High,
}

/// Réglages du préchauffage d'une zone (`Zone::preheat`, §5.2).
///
/// ```json
/// {"enabled": true, "master_entity_id": null, "max_lead_minutes": 1440,
///  "minimum_delta_temperature": 0.3, "learning_history_size": 120,
///  "similar_sample_count": 25, "comfort_percentile": 80,
///  "adaptive_percentile_enabled": true, "partial_expiry_days": 30,
///  "recency_decay_days": 30, "min_start_minutes": 10,
///  "fallback_minutes_per_degree": 25.0, "use_outdoor_temperature": true,
///  "outdoor_temperature_entity_id": "sensor.temperature_exterieure",
///  "preset_temperatures": {"confort": 19.0, "eco": 16.0},
///  "target_range_reference": null}
/// ```
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ZoneSettings {
    pub enabled: bool,
    /// La zone dont ce préchauffage dépend (§5.6) : un seul niveau.
    pub master_entity_id: Option<String>,
    /// 0 à 1440.
    pub max_lead_minutes: u32,
    /// 0 à 9 °C.
    pub minimum_delta_temperature: f64,
    /// 10 à 500 échantillons utiles par direction.
    pub learning_history_size: u32,
    /// 5 à 100.
    pub similar_sample_count: u32,
    /// 50 à 95.
    pub comfort_percentile: u32,
    pub adaptive_percentile_enabled: bool,
    /// 1 à 365.
    pub partial_expiry_days: u32,
    /// 1 à 365.
    pub recency_decay_days: u32,
    /// 0 à 1440 : une avance plus courte n'est pas prise (aucune avance).
    pub min_start_minutes: u32,
    /// Modèle initial, min/°C (1 à 120).
    pub fallback_minutes_per_degree: f64,
    pub use_outdoor_temperature: bool,
    /// Le capteur de température extérieure du hub.
    pub outdoor_temperature_entity_id: Option<String>,
    /// Écart : température visée par un préréglage (`confort` → 19), pour
    /// préchauffer une zone pilotée par préréglages.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub preset_temperatures: BTreeMap<String, f64>,
    /// Plage en mode fixe (`heat` / `cool`) : la borne de référence.
    pub target_range_reference: Option<RangeReference>,
}

impl Default for ZoneSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            master_entity_id: None,
            max_lead_minutes: 1440,
            minimum_delta_temperature: 0.3,
            learning_history_size: 120,
            similar_sample_count: 25,
            comfort_percentile: 80,
            adaptive_percentile_enabled: true,
            partial_expiry_days: 30,
            recency_decay_days: 30,
            min_start_minutes: 10,
            fallback_minutes_per_degree: 25.0,
            use_outdoor_temperature: true,
            outdoor_temperature_entity_id: None,
            preset_temperatures: BTreeMap::new(),
            target_range_reference: None,
        }
    }
}

fn bounded(name: &str, value: u32, min: u32, max: u32) -> Result<(), String> {
    if (min..=max).contains(&value) {
        Ok(())
    } else {
        Err(format!("{name} hors bornes ({min} à {max})"))
    }
}

impl ZoneSettings {
    pub fn validate(&self) -> Result<(), String> {
        bounded("avance maximale", self.max_lead_minutes, 0, 1440)?;
        bounded("historique", self.learning_history_size, 10, 500)?;
        bounded("échantillons semblables", self.similar_sample_count, 5, 100)?;
        bounded("percentile de confort", self.comfort_percentile, 50, 95)?;
        bounded("expiration des partiels", self.partial_expiry_days, 1, 365)?;
        bounded("décroissance", self.recency_decay_days, 1, 365)?;
        bounded("avance minimale", self.min_start_minutes, 0, 1440)?;
        if !(0.0..=9.0).contains(&self.minimum_delta_temperature) {
            return Err("écart minimal hors bornes (0 à 9 °C)".into());
        }
        if !(1.0..=120.0).contains(&self.fallback_minutes_per_degree) {
            return Err("modèle initial hors bornes (1 à 120 min/°C)".into());
        }
        for entity in self
            .master_entity_id
            .iter()
            .chain(&self.outdoor_temperature_entity_id)
        {
            EntityId::new(entity).map_err(|_| format!("entité invalide « {entity} »"))?;
        }
        for (preset, value) in &self.preset_temperatures {
            if preset.trim().is_empty() || !(5.0..=35.0).contains(value) {
                return Err(format!(
                    "température du préréglage « {preset} » hors bornes (5 à 35 °C)"
                ));
            }
        }
        Ok(())
    }
}

/// Fusionne des données partielles dans des réglages (champs inconnus
/// refusés). Sert aussi à la sonde de pièce et au retour prévu.
pub fn merge<T: Serialize + DeserializeOwned>(current: &T, data: &Attributes) -> Result<T, String> {
    let mut value = serde_json::to_value(current).map_err(|e| e.to_string())?;
    if let Value::Object(map) = &mut value {
        for (key, field) in data {
            if key == "expected_revision" {
                continue;
            }
            map.insert(key.clone(), field.clone());
        }
    }
    serde_json::from_value(value).map_err(|error| format!("réglages invalides : {error}"))
}

// ---------------------------------------------------------------------------
// Apprentissage persisté
// ---------------------------------------------------------------------------

/// La direction d'un préchauffage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    Heat,
    Cool,
}

impl Direction {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Heat => "heat",
            Self::Cool => "cool",
        }
    }
}

/// La qualité d'une observation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Quality {
    /// La cible a été atteinte.
    Complete,
    /// Pas atteinte à l'heure du bloc.
    Partial,
    /// Inutilisable (`invalid_reason`).
    Invalid,
}

/// Une observation (§5.1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sample {
    pub mode: Direction,
    #[serde(with = "ts")]
    pub created_at: Timestamp,
    /// L'heure du bloc.
    #[serde(with = "ts")]
    pub scheduled_time: Timestamp,
    /// L'acceptation de l'ordre anticipé.
    #[serde(with = "ts")]
    pub start_time: Timestamp,
    pub startup_minutes: i64,
    pub target_temp: f64,
    pub initial_temp: f64,
    #[serde(default)]
    pub observed_temp: Option<f64>,
    pub delta_t: f64,
    #[serde(default)]
    pub outdoor_temp_start: Option<f64>,
    #[serde(default)]
    pub outdoor_temp_target: Option<f64>,
    /// `climate` ou `room_sensor`.
    pub temperature_source: String,
    pub temperature_source_entity_id: String,
    pub reached: bool,
    #[serde(default)]
    pub minutes_to_reach: Option<i64>,
    pub quality: Quality,
    #[serde(default)]
    pub invalid_reason: Option<String>,
}

/// Ce que le préchauffage a appris : zone → observations, des plus
/// anciennes aux plus récentes (`Document::preheat_learning`).
///
/// ```json
/// {"zones": {"climate.salon": [{"mode": "heat", "created_at": "…",
///   "scheduled_time": "…", "start_time": "…", "startup_minutes": 60,
///   "target_temp": 20.0, "initial_temp": 18.0, "observed_temp": 19.8,
///   "delta_t": 2.0, "outdoor_temp_start": 4.0, "outdoor_temp_target": 5.0,
///   "temperature_source": "climate", "temperature_source_entity_id": "climate.salon",
///   "reached": true, "minutes_to_reach": 42, "quality": "complete", "invalid_reason": null}]}}
/// ```
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Learning {
    pub zones: BTreeMap<String, Vec<Sample>>,
}

impl Learning {
    pub fn validate(&self) -> Result<(), String> {
        for (zone, samples) in &self.zones {
            if samples.len() > MAX_SAMPLES_PER_ZONE {
                return Err(format!("{zone} : trop d'échantillons"));
            }
            for sample in samples {
                let numbers = [sample.target_temp, sample.initial_temp, sample.delta_t];
                if numbers.iter().any(|n| !n.is_finite()) {
                    return Err(format!("{zone} : échantillon illisible"));
                }
            }
        }
        Ok(())
    }

    /// Ajoute une observation et applique la rétention (§5.7) : par
    /// direction, les `history` utiles les plus récentes et les 10 invalides
    /// les plus récentes.
    pub fn record(&mut self, zone: &str, sample: Sample, history: usize) {
        let samples = self.zones.entry(zone.to_owned()).or_default();
        samples.push(sample);
        for direction in [Direction::Heat, Direction::Cool] {
            for invalid in [false, true] {
                let keep = if invalid {
                    predict::MAX_INVALID_SAMPLES
                } else {
                    history
                };
                let matching = samples
                    .iter()
                    .filter(|s| s.mode == direction && (s.quality == Quality::Invalid) == invalid)
                    .count();
                let mut drop = matching.saturating_sub(keep);
                samples.retain(|s| {
                    if drop > 0 && s.mode == direction && (s.quality == Quality::Invalid) == invalid
                    {
                        drop -= 1;
                        false
                    } else {
                        true
                    }
                });
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Cible et plan (pur)
// ---------------------------------------------------------------------------

/// Une cible de préchauffage.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Aim {
    pub direction: Direction,
    pub target: f64,
    /// `scalar`, `range` ou `preset`.
    pub kind: &'static str,
    /// `temperature`, `target_temp_low` ou `target_temp_high`.
    pub boundary: &'static str,
}

/// La cible et la direction d'un bloc (§5.3). `Err` : la raison.
pub fn target_of(
    intent: &Intent,
    settings: &ZoneSettings,
    device_mode: Option<&str>,
    current: f64,
) -> Result<Aim, &'static str> {
    let d = settings.minimum_delta_temperature;
    let heat_if_below = |target: f64, kind, boundary| {
        if current < target - d {
            Ok(Aim {
                direction: Direction::Heat,
                target,
                kind,
                boundary,
            })
        } else {
            Err("delta_too_small")
        }
    };
    match intent.action {
        Action::TurnOff => Err("off_block"),
        Action::SetHvacMode => Err("not_a_temperature_block"),
        Action::SetClimateOptions => {
            let target = intent
                .preset_mode
                .as_ref()
                .and_then(|p| settings.preset_temperatures.get(p))
                .copied()
                .ok_or("target_not_resolved")?;
            if device_mode == Some("off") {
                return Err("climate_off");
            }
            if device_mode == Some("cool") {
                return if current > target + d {
                    Ok(Aim {
                        direction: Direction::Cool,
                        target,
                        kind: "preset",
                        boundary: "temperature",
                    })
                } else {
                    Err("delta_too_small")
                };
            }
            heat_if_below(target, "preset", "temperature")
        }
        Action::SetTemperature => {
            if intent.temperature_only && device_mode == Some("off") {
                return Err("climate_off");
            }
            let mode = intent
                .hvac_mode
                .as_deref()
                .or(device_mode)
                .unwrap_or("heat");
            let cool = |target: f64, kind, boundary| {
                if current > target + d {
                    Ok(Aim {
                        direction: Direction::Cool,
                        target,
                        kind,
                        boundary,
                    })
                } else {
                    Err("delta_too_small")
                }
            };
            match (
                intent.temperature,
                intent.target_temp_low,
                intent.target_temp_high,
            ) {
                (Some(t), _, _) => match mode {
                    "heat" => heat_if_below(t, "scalar", "temperature"),
                    "cool" => cool(t, "scalar", "temperature"),
                    "auto" | "heat_cool" => {
                        if current < t {
                            heat_if_below(t, "scalar", "temperature")
                        } else {
                            cool(t, "scalar", "temperature")
                        }
                    }
                    "off" => Err("climate_off"),
                    _ => Err("unsupported_mode"),
                },
                (None, Some(low), Some(high)) => match mode {
                    "heat_cool" => {
                        if current < low - d {
                            heat_if_below(low, "range", "target_temp_low")
                        } else {
                            cool(high, "range", "target_temp_high")
                        }
                    }
                    "auto" => Err("unsupported_range_mode"),
                    "heat" | "cool" => match settings.target_range_reference {
                        None => Err("range_reference_not_configured"),
                        Some(reference) => {
                            let (target, boundary) = match reference {
                                RangeReference::Low => (low, "target_temp_low"),
                                RangeReference::High => (high, "target_temp_high"),
                            };
                            if mode == "heat" {
                                heat_if_below(target, "range", boundary)
                            } else {
                                cool(target, "range", boundary)
                            }
                        }
                    },
                    _ => Err("unsupported_mode"),
                },
                _ => Err("target_not_resolved"),
            }
        }
    }
}

/// Le plan d'une occurrence (ce qu'on publierait).
#[derive(Debug, Clone, PartialEq)]
pub struct Planned {
    /// L'heure du bloc.
    pub target_when: Timestamp,
    /// Le départ anticipé.
    pub start: Timestamp,
    pub lead_minutes: i64,
    pub aim: Aim,
    pub current: f64,
    pub outdoor: Option<f64>,
    pub source: TemperatureSourceInfo,
    pub prediction: Prediction,
    /// La dépendance : (maître, départ du maître).
    pub master: Option<(String, Timestamp)>,
}

/// La source de température d'un plan.
#[derive(Debug, Clone, PartialEq)]
pub struct TemperatureSourceInfo {
    pub kind: &'static str,
    pub entity_id: String,
}

/// Pourquoi il n'y a pas de plan.
#[derive(Debug, Clone, PartialEq)]
pub struct NoPlan {
    pub reason: &'static str,
    /// La prédiction, si on est allé jusque-là.
    pub prediction: Option<Box<Prediction>>,
}

fn no_plan(reason: &'static str) -> NoPlan {
    NoPlan {
        reason,
        prediction: None,
    }
}

/// Une prédiction pour une intention, sans règle du prédécesseur ni maître
/// (le retour prévu s'en sert aussi). `Ok((cible, prédiction, courante,
/// extérieure, source))`.
pub fn predict_for(
    ctx: &Ctx<'_>,
    zone: &str,
    intent: &Intent,
) -> Result<(Aim, Prediction, f64, Option<f64>, TemperatureSourceInfo), NoPlan> {
    let document = ctx.document;
    let z = document
        .zones
        .get(zone)
        .ok_or_else(|| no_plan("unknown_zone"))?;
    let settings = &z.preheat;
    let source = room::reference_temperature(document, ctx.states, zone);
    let current = source
        .value
        .ok_or_else(|| no_plan("temperature_unavailable"))?;
    let mode = room::device_mode(document, ctx.states, zone);
    let aim = target_of(intent, settings, mode.as_deref(), current).map_err(no_plan)?;
    let outdoor = if settings.use_outdoor_temperature {
        settings
            .outdoor_temperature_entity_id
            .as_deref()
            .and_then(|e| room::number_state(ctx.states, e))
    } else {
        None
    };
    let samples = document
        .preheat_learning
        .zones
        .get(zone)
        .map_or(&[][..], Vec::as_slice);
    // Avec une sonde : seuls les échantillons de la même source.
    let same_source: Vec<Sample> = samples
        .iter()
        .filter(|s| s.temperature_source_entity_id == source.entity_id)
        .cloned()
        .collect();
    let situation = predict::Situation {
        direction: aim.direction,
        target: aim.target,
        current,
        outdoor,
    };
    let prediction = predict::predict(&same_source, &situation, settings, ctx.now);
    Ok((
        aim,
        prediction,
        current,
        outdoor,
        TemperatureSourceInfo {
            kind: source.kind,
            entity_id: source.entity_id,
        },
    ))
}

/// Ce qui rend une zone inéligible au préchauffage (§5.5).
fn ineligible(document: &Document, zone: &str) -> Option<&'static str> {
    let z = document.zones.get(zone)?;
    if !z.preheat.enabled {
        return Some("disabled");
    }
    if document.global.mode != GlobalMode::Auto {
        return Some("scheduler_not_auto");
    }
    if !z.enabled {
        return Some("zone_disabled");
    }
    if z.boost.is_some() {
        return Some("boost");
    }
    if z.pause_action().is_some() {
        return Some("paused");
    }
    None
}

/// Le bloc courant et les prochains d'une zone (planning effectif).
fn projection(ctx: &Ctx<'_>, zone: &str) -> Result<resolve::Projection, &'static str> {
    match resolve::plan(ctx.document, zone) {
        Ok(Plan::Week(week)) => Ok(resolve::project(zone, &week, ctx.tz, ctx.now)),
        Ok(Plan::Pause(_)) => Err("profile_paused"),
        Err(_) => Err("invalid_schedule"),
    }
}

/// Le plan propre d'une zone pour son prochain bloc, sans maître.
fn own_plan(ctx: &Ctx<'_>, zone: &str, next: &Occurrence) -> Result<Planned, NoPlan> {
    if let Some(reason) = ineligible(ctx.document, zone) {
        return Err(no_plan(reason));
    }
    let (aim, prediction, current, outdoor, source) = predict_for(ctx, zone, &next.intent)?;
    let Some(lead) = prediction.lead_minutes else {
        return Err(NoPlan {
            reason: if prediction.limited_by_min_start {
                "limited_by_min_start"
            } else {
                "no_lead_time"
            },
            prediction: Some(Box::new(prediction)),
        });
    };
    let start = next
        .when
        .checked_sub(SignedDuration::from_mins(lead))
        .map_err(|_| no_plan("no_lead_time"))?;
    // Règle du prédécesseur : strictement après le début du bloc précédent.
    let current_block = projection(ctx, zone).map_err(no_plan)?.current;
    if let Some(previous) = current_block
        && start <= previous.when
    {
        return Err(NoPlan {
            reason: "predecessor_window",
            prediction: Some(Box::new(prediction)),
        });
    }
    Ok(Planned {
        target_when: next.when,
        start,
        lead_minutes: lead,
        aim,
        current,
        outdoor,
        source,
        prediction,
        master: None,
    })
}

// ---------------------------------------------------------------------------
// L'extension
// ---------------------------------------------------------------------------

/// Une session d'apprentissage en cours (mémoire).
#[derive(Debug, Clone, PartialEq)]
struct Session {
    target_when: Timestamp,
    accepted_at: Timestamp,
    intent: Intent,
    aim: Aim,
    start_temperature: f64,
    startup_minutes: i64,
    outdoor_start: Option<f64>,
    source: TemperatureSourceInfo,
}

/// Un plan retenu pour une zone (mémoire).
#[derive(Debug, Clone, PartialEq)]
struct Kept {
    /// L'occurrence visée : (heure du bloc, intention).
    target_when: Timestamp,
    intent: Intent,
    planned: Planned,
    planned_at: Timestamp,
    /// Parti : verrouillé jusqu'à l'heure du bloc.
    locked: bool,
    /// L'ordre anticipé a été accepté par l'appareil.
    accepted: bool,
}

/// L'extension de préchauffage.
#[derive(Debug, Default)]
pub struct Preheat {
    plans: BTreeMap<String, Kept>,
    /// Dernière raison d'absence de plan, par zone (vue).
    reasons: BTreeMap<String, NoPlan>,
    sessions: BTreeMap<String, Session>,
}

const SERVICES: &[ServiceSpec] = &[
    ServiceSpec {
        name: "set_preheat_settings",
        kind: ServiceKind::Edit,
    },
    ServiceSpec {
        name: "reset_preheat_learning",
        kind: ServiceKind::Edit,
    },
    ServiceSpec {
        name: "reset_preheat_settings",
        kind: ServiceKind::Edit,
    },
];

fn to_attributes(value: Value) -> Attributes {
    match value {
        Value::Object(map) => map,
        _ => Attributes::new(),
    }
}

fn plan_json(planned: &Planned) -> Value {
    json!({
        "scheduled_when": planned.target_when.to_string(),
        "preconditioning_when": planned.start.to_string(),
        "lead_minutes": planned.lead_minutes,
        "direction": planned.aim.direction.as_str(),
        "target_kind": planned.aim.kind,
        "target_boundary": planned.aim.boundary,
        "target_temperature": planned.aim.target,
        "current_temperature": planned.current,
        "temperature_delta": planned.prediction.delta_temperature,
        "outdoor_temperature": planned.outdoor,
        "temperature_source": planned.source.kind,
        "temperature_source_entity_id": planned.source.entity_id,
        "model_source": planned.prediction.source,
        "comfort_percentile": planned.prediction.comfort_percentile,
        "complete_sample_count": planned.prediction.complete_sample_count,
        "partial_sample_count": planned.prediction.partial_sample_count,
        "dependency": planned.master.as_ref().map(|(m, s)| json!({"master": m, "master_start": s.to_string()})),
        "diagnostics": planned.prediction,
    })
}

impl Preheat {
    /// Le plan d'une zone pour `next`, maître compris (pur, d'après la
    /// mémoire des plans des maîtres).
    fn compute(&self, ctx: &Ctx<'_>, zone: &str, next: &Occurrence) -> Result<Planned, NoPlan> {
        let mut planned = own_plan(ctx, zone, next)?;
        let Some(master) = ctx
            .document
            .zones
            .get(zone)
            .and_then(|z| z.preheat.master_entity_id.clone())
        else {
            return Ok(planned);
        };
        if !ctx.document.zones.contains_key(&master) {
            return Err(no_plan("master_missing"));
        }
        // Le bloc du maître : celui dont la cible est la plus proche, à
        // égalité le plus tôt, parmi ses blocs jusqu'à l'heure du nôtre.
        let upcoming = projection(ctx, &master)
            .map_err(|_| no_plan("master_missing"))?
            .upcoming;
        let mut best: Option<(f64, Planned)> = None;
        for occurrence in upcoming.iter().filter(|o| o.when <= next.when) {
            let Ok(master_plan) = own_plan(ctx, &master, occurrence) else {
                continue;
            };
            let gap = (master_plan.aim.target - planned.aim.target).abs();
            if best.as_ref().is_none_or(|(g, _)| gap < *g) {
                best = Some((gap, master_plan));
            }
        }
        // Le plan verrouillé du maître prime sur un nouveau calcul.
        let master_plan = match (self.plans.get(&master), best) {
            (Some(kept), _) if kept.locked && kept.target_when <= next.when => kept.planned.clone(),
            (_, Some((_, plan))) => plan,
            (_, None) => return Err(no_plan("master_no_preconditioning")),
        };
        if master_plan.aim.direction != planned.aim.direction {
            return Err(no_plan("master_direction_mismatch"));
        }
        if master_plan.start > next.when {
            return Err(no_plan("master_start_after_target"));
        }
        planned.start = planned.start.max(master_plan.start);
        planned.master = Some((master, master_plan.start));
        Ok(planned)
    }

    /// Le maître est parti (ordre accepté, ou départ atteint en observation).
    fn master_started(&self, ctx: &Ctx<'_>, master: &str) -> bool {
        let observe = ctx
            .document
            .zones
            .get(master)
            .is_none_or(|z| z.observe_only);
        self.plans
            .get(master)
            .is_some_and(|k| k.locked && (k.accepted || observe))
    }

    /// Met à jour le plan retenu d'une zone ; émet les événements.
    fn replan(&mut self, ctx: &mut ObserveCtx<'_>, zone: &str) {
        let read = ctx.read();
        let next = projection(&read, zone)
            .ok()
            .and_then(|p| p.upcoming.into_iter().next());
        // Un plan verrouillé tient jusqu'à l'heure du bloc (même si
        // l'estimation recule), tant que l'occurrence existe encore.
        if let Some(kept) = self.plans.get(zone)
            && kept.locked
            && read.now < kept.target_when
            && next
                .as_ref()
                .is_some_and(|n| n.when == kept.target_when && n.intent == kept.intent)
            && ineligible(read.document, zone).is_none()
        {
            return;
        }
        let computed = match &next {
            Some(next) => self.compute(&read, zone, next),
            None => Err(no_plan("no_next_block")),
        };
        let now = read.now;
        match computed {
            Ok(planned) => {
                self.reasons.remove(zone);
                let keep_old = self.plans.get(zone).is_some_and(|kept| {
                    !kept.locked
                        && kept.target_when == planned.target_when
                        && Some(&kept.intent) == next.as_ref().map(|n| &n.intent)
                        && kept.planned.master == planned.master
                        && (((kept.planned.current - planned.current).abs()
                            < replan_threshold(read.document, zone))
                            || now.duration_since(kept.planned_at) < REPLAN_DEBOUNCE)
                        && kept.planned.prediction.complete_sample_count
                            == planned.prediction.complete_sample_count
                });
                if keep_old {
                    return;
                }
                let changed = self
                    .plans
                    .get(zone)
                    .is_none_or(|kept| kept.planned.start != planned.start);
                if changed {
                    let mut data = plan_json(&planned);
                    data["zone"] = json!(zone);
                    ctx.fire("preconditioning_plan_updated", to_attributes(data));
                }
                let intent = next.map_or_else(Intent::off, |n| n.intent);
                self.plans.insert(
                    zone.to_owned(),
                    Kept {
                        target_when: planned.target_when,
                        intent,
                        planned,
                        planned_at: now,
                        locked: false,
                        accepted: false,
                    },
                );
            }
            Err(no) => {
                if let Some(old) = self.plans.remove(zone)
                    && now < old.target_when
                {
                    let reason = if read.document.global.mode == GlobalMode::Auto {
                        "no_longer_planned"
                    } else {
                        "scheduler_not_auto"
                    };
                    ctx.fire(
                        "preconditioning_plan_cancelled",
                        to_attributes(json!({"zone": zone, "reason": reason,
                            "detail": no.reason,
                            "scheduled_when": old.target_when.to_string()})),
                    );
                }
                self.reasons.insert(zone.to_owned(), no);
            }
        }
    }

    /// Verrouille les plans dont le départ est atteint.
    fn lock_due(&mut self, ctx: &Ctx<'_>) {
        let zones: Vec<String> = self.plans.keys().cloned().collect();
        for zone in zones {
            let Some(kept) = self.plans.get(&zone) else {
                continue;
            };
            if kept.locked || kept.planned.start > ctx.now || ctx.now >= kept.target_when {
                continue;
            }
            let waiting = kept
                .planned
                .master
                .as_ref()
                .is_some_and(|(master, _)| !self.master_started(ctx, master));
            if !waiting && let Some(kept) = self.plans.get_mut(&zone) {
                kept.locked = true;
            }
        }
        // Plans passés.
        self.plans.retain(|_, k| ctx.now < k.target_when);
    }

    /// Ouvre une session d'apprentissage : l'ordre anticipé est accepté.
    fn open_session(&mut self, ctx: &mut ObserveCtx<'_>, zone: &str, intent: &Intent) {
        let read = ctx.read();
        let Some(kept) = self.plans.get_mut(zone) else {
            return;
        };
        kept.accepted = true;
        kept.locked = true;
        let startup = read.now.duration_since(kept.target_when).as_mins().abs();
        let source = room::reference_temperature(read.document, read.states, zone);
        let Some(start_temperature) = source.value else {
            ctx.fire(
                "preconditioning_observation_skipped",
                to_attributes(json!({"zone": zone, "reason": "temperature_unavailable"})),
            );
            return;
        };
        if startup <= 0 || kept.target_when <= read.now {
            ctx.fire(
                "preconditioning_observation_skipped",
                to_attributes(json!({"zone": zone, "reason": "no_lead_time"})),
            );
            return;
        }
        let settings = read
            .document
            .zones
            .get(zone)
            .map(|z| z.preheat.clone())
            .unwrap_or_default();
        let mode = room::device_mode(read.document, read.states, zone);
        let aim = match target_of(intent, &settings, mode.as_deref(), start_temperature) {
            Ok(aim) => aim,
            Err(reason) => {
                ctx.fire(
                    "preconditioning_observation_skipped",
                    to_attributes(json!({"zone": zone, "reason": reason})),
                );
                return;
            }
        };
        let session = Session {
            target_when: kept.target_when,
            accepted_at: read.now,
            intent: intent.clone(),
            aim,
            start_temperature,
            startup_minutes: startup,
            outdoor_start: kept.planned.outdoor,
            source: TemperatureSourceInfo {
                kind: source.kind,
                entity_id: source.entity_id,
            },
        };
        if self.sessions.contains_key(zone) {
            ctx.fire(
                "preconditioning_observation_interrupted",
                to_attributes(json!({"zone": zone, "reason": "new_target"})),
            );
        }
        ctx.fire(
            "preconditioning_observation_started",
            to_attributes(json!({"zone": zone, "direction": aim.direction.as_str(),
                "target_temperature": aim.target, "start_temperature": start_temperature,
                "startup_minutes": startup, "scheduled_when": session.target_when.to_string()})),
        );
        self.sessions.insert(zone.to_owned(), session);
    }

    /// Fait avancer les sessions : fin complète, partielle, ou abandon.
    fn follow_sessions(&mut self, ctx: &mut ObserveCtx<'_>) {
        let zones: Vec<String> = self.sessions.keys().cloned().collect();
        for zone in zones {
            let read = ctx.read();
            let Some(session) = self.sessions.get(&zone).cloned() else {
                continue;
            };
            // Abandon sans écriture.
            let abandon = ineligible(read.document, &zone).or_else(|| {
                let source = room::reference_temperature(read.document, read.states, &zone);
                if source.entity_id != session.source.entity_id {
                    return Some("source_changed");
                }
                let still = projection(&read, &zone).is_ok_and(|p| {
                    p.upcoming
                        .iter()
                        .chain(p.current.iter())
                        .any(|o| o.when == session.target_when && o.intent == session.intent)
                });
                (!still).then_some("schedule_changed")
            });
            if let Some(reason) = abandon {
                self.sessions.remove(&zone);
                ctx.fire(
                    "preconditioning_observation_interrupted",
                    to_attributes(json!({"zone": zone, "reason": reason})),
                );
                continue;
            }
            let temperature = room::reference_temperature(read.document, read.states, &zone).value;
            let d = read
                .document
                .zones
                .get(&zone)
                .map_or(0.3, |z| z.preheat.minimum_delta_temperature);
            let reached = temperature.is_some_and(|t| match session.aim.direction {
                Direction::Heat => t >= session.aim.target - d,
                Direction::Cool => t <= session.aim.target + d,
            });
            let due = read.now >= session.target_when;
            if !reached && !due {
                continue;
            }
            self.sessions.remove(&zone);
            let Some(observed) = temperature else {
                ctx.fire(
                    "preconditioning_observation_skipped",
                    to_attributes(json!({"zone": zone, "reason": "temperature_unavailable"})),
                );
                continue;
            };
            let sample = Self::sample(&read, &zone, &session, observed, reached);
            let history = read
                .document
                .zones
                .get(&zone)
                .map_or(120, |z| z.preheat.learning_history_size as usize);
            ctx.fire(
                "preconditioning_observation_recorded",
                to_attributes(json!({"zone": zone, "quality": sample.quality,
                    "minutes_to_reach": sample.minutes_to_reach, "delta_t": sample.delta_t,
                    "startup_minutes": sample.startup_minutes,
                    "invalid_reason": sample.invalid_reason})),
            );
            ctx.document.preheat_learning.record(&zone, sample, history);
            ctx.changed();
        }
    }

    fn sample(
        ctx: &Ctx<'_>,
        zone: &str,
        session: &Session,
        observed: f64,
        reached: bool,
    ) -> Sample {
        let settings = ctx
            .document
            .zones
            .get(zone)
            .map(|z| z.preheat.clone())
            .unwrap_or_default();
        let delta = match session.aim.direction {
            Direction::Heat => session.aim.target - session.start_temperature,
            Direction::Cool => session.start_temperature - session.aim.target,
        };
        let minutes = ctx.now.duration_since(session.accepted_at).as_secs();
        let minutes = (minutes + 30) / 60;
        let outdoor = if settings.use_outdoor_temperature {
            settings
                .outdoor_temperature_entity_id
                .as_deref()
                .and_then(|e| room::number_state(ctx.states, e))
        } else {
            None
        };
        let (mut quality, mut invalid_reason) = if reached {
            (Quality::Complete, None)
        } else {
            (Quality::Partial, None)
        };
        if delta <= settings.minimum_delta_temperature {
            quality = Quality::Invalid;
            invalid_reason = Some("delta_too_small".to_owned());
        } else if reached && minutes < predict::MIN_REACH_MINUTES {
            quality = Quality::Invalid;
            invalid_reason = Some("duration_too_short".to_owned());
        } else if reached && minutes > i64::from(settings.max_lead_minutes) {
            quality = Quality::Invalid;
            invalid_reason = Some("duration_too_long".to_owned());
        }
        Sample {
            mode: session.aim.direction,
            created_at: ctx.now,
            scheduled_time: session.target_when,
            start_time: session.accepted_at,
            startup_minutes: session.startup_minutes,
            target_temp: session.aim.target,
            initial_temp: session.start_temperature,
            observed_temp: Some(observed),
            delta_t: (delta * 1000.0).round() / 1000.0,
            outdoor_temp_start: session.outdoor_start,
            outdoor_temp_target: outdoor,
            temperature_source: session.source.kind.to_owned(),
            temperature_source_entity_id: session.source.entity_id.clone(),
            reached,
            minutes_to_reach: reached.then_some(minutes),
            quality,
            invalid_reason,
        }
    }

    /// L'état d'une zone, pour la vue et l'entité.
    fn zone_view(&self, ctx: &Ctx<'_>, zone: &str) -> (String, Value) {
        let settings = ctx
            .document
            .zones
            .get(zone)
            .map(|z| z.preheat.clone())
            .unwrap_or_default();
        let samples = ctx
            .document
            .preheat_learning
            .zones
            .get(zone)
            .map_or(&[][..], Vec::as_slice);
        let count = |direction: Direction, quality: Quality| {
            samples
                .iter()
                .filter(|s| s.mode == direction && s.quality == quality)
                .count()
        };
        let learning = json!({
            "heat": {"complete": count(Direction::Heat, Quality::Complete),
                     "partial": count(Direction::Heat, Quality::Partial),
                     "invalid": count(Direction::Heat, Quality::Invalid)},
            "cool": {"complete": count(Direction::Cool, Quality::Complete),
                     "partial": count(Direction::Cool, Quality::Partial),
                     "invalid": count(Direction::Cool, Quality::Invalid)},
            "last": samples.last(),
        });
        let session = self.sessions.get(zone).map(|s| {
            json!({"scheduled_when": s.target_when.to_string(),
                "accepted_at": s.accepted_at.to_string(),
                "direction": s.aim.direction.as_str(), "target_temperature": s.aim.target,
                "start_temperature": s.start_temperature, "startup_minutes": s.startup_minutes})
        });
        let plan = self.plans.get(zone).filter(|k| ctx.now < k.target_when);
        let (state, status) = match plan {
            _ if !settings.enabled => ("désactivé".to_owned(), "disabled"),
            Some(kept) if kept.locked || kept.planned.start <= ctx.now => {
                (kept.planned.start.to_string(), "active")
            }
            Some(kept) => (kept.planned.start.to_string(), "planned"),
            None => ("aucun".to_owned(), "idle"),
        };
        let reason = self.reasons.get(zone);
        let waiting = plan.is_some_and(|k| {
            !k.locked
                && k.planned.start <= ctx.now
                && k.planned
                    .master
                    .as_ref()
                    .is_some_and(|(m, _)| !self.master_started(ctx, m))
        });
        let view = json!({
            "status": status,
            "enabled": settings.enabled,
            "reason": if waiting { Some("waiting_for_master") } else { reason.map(|r| r.reason) },
            "plan": plan.map(|k| plan_json(&k.planned)),
            "locked": plan.is_some_and(|k| k.locked),
            "accepted": plan.is_some_and(|k| k.accepted),
            "prediction": reason.and_then(|r| r.prediction.as_ref()),
            "session": session,
            "learning": learning,
            "master_entity_id": settings.master_entity_id,
        });
        (state, view)
    }
}

/// Le seuil de variation qui refait un plan : `min(0,2, écart minimal)`,
/// 0,2 si l'écart minimal est nul.
fn replan_threshold(document: &Document, zone: &str) -> f64 {
    let d = document
        .zones
        .get(zone)
        .map_or(0.3, |z| z.preheat.minimum_delta_temperature);
    if d <= 0.0 {
        REPLAN_MIN_TEMPERATURE_CHANGE
    } else {
        REPLAN_MIN_TEMPERATURE_CHANGE.min(d)
    }
}

/// Vérifie le maître d'une zone : existe, pas elle-même, pas de chaîne.
fn check_master(document: &Document, zone: &str, master: Option<&str>) -> Result<(), String> {
    if let Some(master) = master {
        if master == zone {
            return Err("une zone ne peut pas être son propre maître".into());
        }
        let Some(m) = document.zones.get(master) else {
            return Err(format!("maître inconnu « {master} »"));
        };
        if m.preheat.master_entity_id.is_some() {
            return Err(format!(
                "« {master} » dépend déjà d'un maître (pas de chaîne)"
            ));
        }
    }
    let dependents = document
        .zones
        .iter()
        .any(|(key, z)| key != zone && z.preheat.master_entity_id.as_deref() == Some(zone));
    if master.is_some() && dependents {
        return Err(format!(
            "« {zone} » est le maître d'autres zones (pas de chaîne)"
        ));
    }
    Ok(())
}

impl Extension for Preheat {
    fn name(&self) -> &'static str {
        "preheat"
    }

    fn preheated(&self, ctx: &Ctx<'_>, zone: &str, next: &Occurrence) -> Option<Timestamp> {
        let kept = self
            .plans
            .get(zone)
            .filter(|k| k.target_when == next.when && k.intent == next.intent);
        let planned = match kept {
            Some(kept) if kept.locked => return Some(kept.planned.start),
            Some(kept) => kept.planned.clone(),
            None => self.compute(ctx, zone, next).ok()?,
        };
        // Un dépendant ne part qu'après son maître.
        if let Some((master, _)) = &planned.master
            && !self.master_started(ctx, master)
        {
            return None;
        }
        Some(planned.start)
    }

    fn watched(&self, document: &Document) -> Vec<String> {
        document
            .zones
            .values()
            .filter(|z| z.preheat.enabled)
            .filter_map(|z| z.preheat.outdoor_temperature_entity_id.clone())
            .collect()
    }

    fn observe(&mut self, ctx: &mut ObserveCtx<'_>, observation: &Observation<'_>) {
        // Apprentissage des zones retirées : oublié.
        let before = ctx.document.preheat_learning.zones.len();
        let zones: Vec<String> = ctx.document.zones.keys().cloned().collect();
        ctx.document
            .preheat_learning
            .zones
            .retain(|zone, _| zones.contains(zone));
        if ctx.document.preheat_learning.zones.len() != before {
            ctx.changed();
        }
        self.plans.retain(|zone, _| zones.contains(zone));
        self.sessions.retain(|zone, _| zones.contains(zone));
        match observation {
            Observation::Applied {
                zone,
                intent,
                source,
            } if *source == "preconditioning" => {
                self.open_session(ctx, zone, intent);
            }
            Observation::Delivery { .. }
            | Observation::Applied { .. }
            | Observation::Problems(_) => {}
            Observation::Started | Observation::Tick | Observation::StateChanged { .. } => {
                self.follow_sessions(ctx);
                for zone in &zones {
                    self.replan(ctx, zone);
                }
                let read = ctx.read();
                self.lock_due(&read);
            }
        }
    }

    fn next_wake(&self, ctx: &Ctx<'_>) -> Option<Timestamp> {
        let starts = self
            .plans
            .values()
            .filter(|k| !k.locked)
            .map(|k| k.planned.start);
        let targets = self.sessions.values().map(|s| s.target_when);
        starts.chain(targets).filter(|t| *t > ctx.now).min()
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
        let zone = zone.ok_or("le service vise une zone (entity_id)")?;
        let current = ctx
            .document
            .zones
            .get(zone)
            .map(|z| z.preheat.clone())
            .ok_or_else(|| format!("zone inconnue « {zone} »"))?;
        match name {
            "set_preheat_settings" | "reset_preheat_settings" => {
                let settings = if name == "set_preheat_settings" {
                    merge(&current, data)?
                } else {
                    if let Some(key) = data.keys().find(|k| *k != "expected_revision") {
                        return Err(format!("donnée inattendue « {key} »"));
                    }
                    ZoneSettings {
                        // Remettre les réglages ne coupe pas la fonction.
                        enabled: current.enabled,
                        ..ZoneSettings::default()
                    }
                };
                settings.validate()?;
                check_master(ctx.document, zone, settings.master_entity_id.as_deref())?;
                if let Some(z) = ctx.document.zones.get_mut(zone) {
                    z.preheat = settings;
                }
            }
            "reset_preheat_learning" => {
                let direction = match data.get("direction").and_then(Value::as_str) {
                    None => None,
                    Some("heat") => Some(Direction::Heat),
                    Some("cool") => Some(Direction::Cool),
                    Some(other) => return Err(format!("direction inconnue « {other} »")),
                };
                if let Some(samples) = ctx.document.preheat_learning.zones.get_mut(zone) {
                    samples.retain(|s| direction.is_some_and(|d| s.mode != d));
                    if samples.is_empty() {
                        ctx.document.preheat_learning.zones.remove(zone);
                    }
                }
                ctx.fire(
                    "preconditioning_learning_reset",
                    to_attributes(
                        json!({"zone": zone, "direction": direction.map(Direction::as_str)}),
                    ),
                );
            }
            _ => return Err(format!("service climat.{name} inconnu")),
        }
        ctx.changed();
        // Le plan se refait avec les nouveaux réglages.
        if self.plans.get(zone).is_some_and(|k| !k.locked) {
            self.plans.remove(zone);
        }
        self.sessions.remove(zone);
        self.replan(ctx, zone);
        Ok(())
    }

    fn entities(&self, ctx: &Ctx<'_>) -> Vec<EntityState> {
        ctx.document
            .zones
            .keys()
            .filter_map(|zone| {
                let (state, view) = self.zone_view(ctx, zone);
                let mut attributes = Attributes::new();
                attributes.insert("zone".into(), json!(zone));
                attributes.insert("status".into(), view["status"].clone());
                for key in ["reason", "locked", "accepted", "master_entity_id"] {
                    if !view[key].is_null() {
                        attributes.insert(key.into(), view[key].clone());
                    }
                }
                if let Value::Object(plan) = &view["plan"] {
                    for (key, value) in plan {
                        if key != "diagnostics" && !value.is_null() {
                            attributes.insert(key.clone(), value.clone());
                        }
                    }
                }
                attributes.insert("learning".into(), view["learning"].clone());
                if let Some(next) = self.plans.get(zone) {
                    attributes.insert(
                        "weekday".into(),
                        json!(weekday_key(
                            next.target_when.to_zoned_datetime(ctx.tz.clone()).weekday()
                        )),
                    );
                }
                attributes.insert(
                    "friendly_name".into(),
                    json!(format!("Préchauffage {}", zone_slug(zone))),
                );
                Some(EntityState {
                    entity_id: EntityId::new(&format!(
                        "sensor.climat_{}_prechauffage",
                        zone_slug(zone)
                    ))
                    .ok()?,
                    state,
                    attributes,
                })
            })
            .collect()
    }

    fn view(&self, ctx: &Ctx<'_>) -> Value {
        let zones: serde_json::Map<String, Value> = ctx
            .document
            .zones
            .keys()
            .map(|zone| (zone.clone(), self.zone_view(ctx, zone).1))
            .collect();
        json!({ "zones": zones })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_preset_block_is_preheated_only_with_a_known_temperature() {
        let mut settings = ZoneSettings::default();
        let intent = Intent::preset("confort");
        assert_eq!(
            target_of(&intent, &settings, Some("heat"), 16.0),
            Err("target_not_resolved")
        );
        settings.preset_temperatures.insert("confort".into(), 19.0);
        let aim = target_of(&intent, &settings, Some("heat"), 16.0).unwrap();
        assert_eq!(aim.direction, Direction::Heat);
        assert!((aim.target - 19.0).abs() < 1e-9);
        assert_eq!(
            target_of(&intent, &settings, Some("heat"), 18.8),
            Err("delta_too_small")
        );
    }

    #[test]
    fn direction_follows_the_mode_and_the_gap() {
        let settings = ZoneSettings::default();
        let mut intent = Intent::temperature(20.0);
        assert_eq!(
            target_of(&intent, &settings, Some("heat"), 18.0).map(|a| a.direction),
            Ok(Direction::Heat)
        );
        assert_eq!(
            target_of(&intent, &settings, Some("heat"), 21.0),
            Err("delta_too_small")
        );
        intent.hvac_mode = Some("cool".into());
        assert_eq!(
            target_of(&intent, &settings, Some("heat"), 23.0).map(|a| a.direction),
            Ok(Direction::Cool)
        );
        intent.hvac_mode = Some("auto".into());
        assert_eq!(
            target_of(&intent, &settings, None, 23.0).map(|a| a.direction),
            Ok(Direction::Cool)
        );
        assert_eq!(
            target_of(&Intent::off(), &settings, None, 15.0),
            Err("off_block")
        );
        let mut only = Intent::temperature(20.0);
        only.temperature_only = true;
        assert_eq!(
            target_of(&only, &settings, Some("off"), 15.0),
            Err("climate_off")
        );
    }

    #[test]
    fn a_range_in_a_fixed_mode_needs_a_reference() {
        let mut settings = ZoneSettings::default();
        let mut intent = Intent::temperature(20.0);
        intent.temperature = None;
        intent.target_temp_low = Some(19.0);
        intent.target_temp_high = Some(24.0);
        intent.hvac_mode = Some("heat".into());
        assert_eq!(
            target_of(&intent, &settings, None, 15.0),
            Err("range_reference_not_configured")
        );
        settings.target_range_reference = Some(RangeReference::Low);
        assert_eq!(
            target_of(&intent, &settings, None, 15.0).map(|a| a.target),
            Ok(19.0)
        );
        intent.hvac_mode = Some("heat_cool".into());
        assert_eq!(
            target_of(&intent, &settings, None, 26.0).map(|a| a.target),
            Ok(24.0)
        );
    }

    #[test]
    fn retention_keeps_the_most_recent_samples_per_direction() {
        let mut learning = Learning::default();
        let base = Sample {
            mode: Direction::Heat,
            created_at: Timestamp::UNIX_EPOCH,
            scheduled_time: Timestamp::UNIX_EPOCH,
            start_time: Timestamp::UNIX_EPOCH,
            startup_minutes: 60,
            target_temp: 20.0,
            initial_temp: 18.0,
            observed_temp: None,
            delta_t: 2.0,
            outdoor_temp_start: None,
            outdoor_temp_target: None,
            temperature_source: "climate".into(),
            temperature_source_entity_id: "climate.salon".into(),
            reached: true,
            minutes_to_reach: Some(40),
            quality: Quality::Complete,
            invalid_reason: None,
        };
        for i in 0..15 {
            let mut s = base.clone();
            s.startup_minutes = i;
            learning.record("climate.salon", s, 10);
        }
        for _ in 0..12 {
            let mut s = base.clone();
            s.quality = Quality::Invalid;
            learning.record("climate.salon", s, 10);
        }
        let mut cool = base.clone();
        cool.mode = Direction::Cool;
        learning.record("climate.salon", cool, 10);
        let samples = &learning.zones["climate.salon"];
        let heat: Vec<i64> = samples
            .iter()
            .filter(|s| s.mode == Direction::Heat && s.quality == Quality::Complete)
            .map(|s| s.startup_minutes)
            .collect();
        assert_eq!(heat, (5..15).collect::<Vec<_>>());
        assert_eq!(
            samples
                .iter()
                .filter(|s| s.quality == Quality::Invalid)
                .count(),
            10
        );
        assert_eq!(
            samples.iter().filter(|s| s.mode == Direction::Cool).count(),
            1
        );
    }

    #[test]
    fn settings_bounds_and_merge() {
        let settings = ZoneSettings::default();
        assert!(settings.validate().is_ok());
        let mut data = Attributes::new();
        data.insert("enabled".into(), json!(true));
        data.insert("comfort_percentile".into(), json!(99));
        let merged: ZoneSettings = merge(&settings, &data).unwrap_or_default();
        assert!(merged.enabled);
        assert!(merged.validate().is_err());
        data.insert("inconnu".into(), json!(1));
        assert!(merge(&settings, &data).is_err());
    }
}
