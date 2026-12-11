//! L'évaluation du confort d'une zone (spécification §8.4) : une fonction
//! pure (réglages + états + heure → [`Assessment`]), sans bus ni horloge.
//!
//! Arbitrages de la spécification §11.17 (écarts avec Velair) :
//!
//! * une seule formule de Magnus (voir [`super::formulas`]) ;
//! * le modèle `guided` est **borné** à `[Tmin, Tmax]`, comme
//!   `temperature_aware` : hors de la plage de température, on garde la
//!   plage d'humidité des bornes ;
//! * `temperature_comfortable` (resp. `humidity_comfortable`) veut dire :
//!   « seule la température (resp. l'humidité) est exploitable, et elle est
//!   dans la plage » ; `comfortable` exige les deux mesures ;
//! * la sonde de repli (`current_temperature` / `current_humidity` de la
//!   zone) prend le relais quand la sonde choisie est absente, **périmée**
//!   ou invalide (Velair : seulement absente) ;
//! * la clé qui décide d'un événement contient la zone de confort
//!   *configurée*, jamais la plage effective (qui bouge avec la température) ;
//! * le CO2 est vérifié en ppm (une autre unité rend la mesure invalide).

use std::collections::BTreeMap;
use std::time::SystemTime;

use jiff::{SignedDuration, Timestamp};
use serde::Serialize;
use serde_json::{Value, json};

use super::formulas::{self, Position, round2, round3};
use super::settings::{ComfortModel, Derived, DerivedSource, ZoneSettings};
use crate::extension::States;

/// État d'une mesure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Availability {
    /// Pas surveillée (aucune sonde, ou option éteinte).
    NotMonitored,
    /// Lue, à jour.
    Current,
    /// Sonde absente, indisponible ou inconnue.
    Missing,
    /// Dernière lecture trop ancienne.
    Stale,
    /// Valeur inutilisable (pas un nombre, hors domaine, mauvaise unité).
    Invalid,
}

impl Availability {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotMonitored => "not_monitored",
            Self::Current => "current",
            Self::Missing => "missing",
            Self::Stale => "stale",
            Self::Invalid => "invalid",
        }
    }
}

/// Une mesure.
#[derive(Debug, Clone, Serialize)]
pub struct Metric {
    pub availability: Availability,
    pub value: Option<f64>,
    pub unit: Option<&'static str>,
    /// L'entité réellement lue.
    pub entity_id: Option<String>,
    /// `sensor` (entité choisie) ou `climate` (attribut de la zone).
    pub source: Option<&'static str>,
    /// Lue sur un attribut du climate : utilisable mais non vérifiée.
    pub unverified: bool,
    /// La sonde choisie était inutilisable : on lit l'attribut de la zone.
    pub using_fallback: bool,
    /// La sonde choisie, quand on lit autre chose.
    pub configured_entity_id: Option<String>,
    /// `cold|comfortable|hot`, `dry|comfortable|humid`, `good|elevated|poor`.
    pub condition: Option<&'static str>,
    /// Position dans la plage (température, humidité, Humidex).
    pub position: Option<&'static str>,
    pub issues: Vec<String>,
}

impl Metric {
    fn new(availability: Availability) -> Self {
        Self {
            availability,
            value: None,
            unit: None,
            entity_id: None,
            source: None,
            unverified: false,
            using_fallback: false,
            configured_entity_id: None,
            condition: None,
            position: None,
            issues: Vec::new(),
        }
    }

    #[must_use]
    pub fn is_current(&self) -> bool {
        self.availability == Availability::Current && self.value.is_some()
    }

    fn value(&self) -> Option<f64> {
        self.is_current().then_some(self.value).flatten()
    }

    /// La part « sémantique » : rien de numérique.
    fn semantic(&self) -> Value {
        json!([
            self.availability,
            self.condition,
            self.position,
            self.entity_id,
            self.configured_entity_id,
            self.using_fallback,
            self.unverified,
            self.unit,
            self.issues,
        ])
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Temperature,
    Humidity,
    Co2,
}

impl Kind {
    fn unit(self) -> &'static str {
        match self {
            Self::Temperature => "°C",
            Self::Humidity => "%",
            Self::Co2 => "ppm",
        }
    }
}

struct Reading {
    metric: Metric,
    /// Quand la lecture devient périmée.
    deadline: Option<Timestamp>,
}

fn to_timestamp(time: SystemTime) -> Option<Timestamp> {
    Timestamp::try_from(time).ok()
}

/// Lit une sonde.
fn read_sensor(
    states: &dyn States,
    entity_id: &str,
    kind: Kind,
    now: Timestamp,
    stale_after: SignedDuration,
) -> Reading {
    let mut metric = Metric::new(Availability::Missing);
    metric.entity_id = Some(entity_id.to_owned());
    metric.source = Some("sensor");
    metric.unit = Some(kind.unit());
    let Some(state) = states.state(entity_id) else {
        return Reading {
            metric,
            deadline: None,
        };
    };
    let text = state.state().trim();
    if matches!(text, "" | "unavailable" | "unknown") {
        return Reading {
            metric,
            deadline: None,
        };
    }
    metric.availability = Availability::Invalid;
    let Ok(mut value) = text.parse::<f64>() else {
        return Reading {
            metric,
            deadline: None,
        };
    };
    if !value.is_finite() {
        return Reading {
            metric,
            deadline: None,
        };
    }
    let unit = state
        .attributes()
        .get("unit_of_measurement")
        .and_then(Value::as_str)
        .map(str::trim);
    let valid = match kind {
        Kind::Temperature => {
            if unit == Some("°F") {
                value = formulas::fahrenheit_to_celsius(value);
            }
            value > -100.0 && value < 100.0
        }
        Kind::Humidity => (0.0..=100.0).contains(&value),
        Kind::Co2 => {
            // Une autre unité que le ppm est refusée (§11.17).
            unit.is_none_or(|u| u.eq_ignore_ascii_case("ppm")) && (0.0..=100_000.0).contains(&value)
        }
    };
    if !valid {
        return Reading {
            metric,
            deadline: None,
        };
    }
    metric.value = Some(round3(value));
    let updated = to_timestamp(state.last_updated());
    let deadline = updated.and_then(|t| t.checked_add(stale_after).ok());
    metric.availability = match deadline {
        Some(deadline) if deadline <= now => Availability::Stale,
        _ => Availability::Current,
    };
    Reading {
        deadline: (metric.availability == Availability::Current)
            .then_some(deadline)
            .flatten(),
        metric,
    }
}

/// L'attribut de la zone (`current_temperature`, `current_humidity`).
fn climate_attribute(states: &dyn States, members: &[String], kind: Kind) -> Option<(String, f64)> {
    let name = match kind {
        Kind::Temperature => "current_temperature",
        Kind::Humidity => "current_humidity",
        Kind::Co2 => return None,
    };
    members.iter().find_map(|member| {
        let state = states.state(member)?;
        let value = state.attributes().get(name)?.as_f64()?;
        let usable = match kind {
            Kind::Temperature => value > -100.0 && value < 100.0,
            _ => (0.0..=100.0).contains(&value),
        };
        usable.then(|| (member.clone(), round3(value)))
    })
}

fn indoor(
    states: &dyn States,
    members: &[String],
    entity: Option<&str>,
    kind: Kind,
    now: Timestamp,
    stale_after: SignedDuration,
    deadlines: &mut Vec<Timestamp>,
) -> Metric {
    let configured = entity.map(|id| read_sensor(states, id, kind, now, stale_after));
    if let Some(reading) = &configured
        && reading.metric.is_current()
    {
        deadlines.extend(reading.deadline);
        return reading.metric.clone();
    }
    if let Some((member, value)) = climate_attribute(states, members, kind) {
        let mut metric = Metric::new(Availability::Current);
        metric.value = Some(value);
        metric.unit = Some(kind.unit());
        metric.entity_id = Some(member);
        metric.source = Some("climate");
        metric.unverified = true;
        if let Some(reading) = configured {
            metric.using_fallback = true;
            metric.configured_entity_id = reading.metric.entity_id;
        }
        return metric;
    }
    match configured {
        Some(reading) => reading.metric,
        None if kind == Kind::Temperature => {
            let mut metric = Metric::new(Availability::Missing);
            metric.unit = Some(kind.unit());
            metric
        }
        None => Metric::new(Availability::NotMonitored),
    }
}

fn outdoor_sensor(
    states: &dyn States,
    entity: Option<&str>,
    kind: Kind,
    now: Timestamp,
    stale_after: SignedDuration,
    deadlines: &mut Vec<Timestamp>,
) -> Metric {
    match entity {
        Some(id) => {
            let reading = read_sensor(states, id, kind, now, stale_after);
            deadlines.extend(reading.deadline);
            reading.metric
        }
        None if kind == Kind::Temperature => {
            let mut metric = Metric::new(Availability::Missing);
            metric.unit = Some(kind.unit());
            metric
        }
        None => Metric::new(Availability::NotMonitored),
    }
}

// ---------------------------------------------------------------------
// Zone de confort
// ---------------------------------------------------------------------

/// La plage d'humidité (%) à la température `t` (°C).
#[must_use]
pub fn humidity_range_at(settings: &ZoneSettings, t: f64) -> (f64, f64) {
    let (tmin, tmax) = (
        settings.temperature_range.min,
        settings.temperature_range.max,
    );
    match settings.comfort_model {
        ComfortModel::Simple => (settings.humidity_range.min, settings.humidity_range.max),
        ComfortModel::TemperatureAware => {
            let ratio = ((t - tmin) / (tmax - tmin)).clamp(0.0, 1.0);
            let (cold, warm) = (
                settings.temperature_aware.at_temperature_min,
                settings.temperature_aware.at_temperature_max,
            );
            (
                round2(cold.min + ratio * (warm.min - cold.min)),
                round2(cold.max + ratio * (warm.max - cold.max)),
            )
        }
        ComfortModel::Guided => {
            let reference = f64::midpoint(tmin, tmax);
            let t = t.clamp(tmin, tmax);
            let (Some(es_ref), Some(es_t)) = (
                formulas::saturation_pressure(reference),
                formulas::saturation_pressure(t),
            ) else {
                return (settings.humidity_range.min, settings.humidity_range.max);
            };
            let project = |rh: f64| round2((100.0 * es_ref * rh / 100.0 / es_t).clamp(0.0, 100.0));
            (
                project(settings.humidity_range.min),
                project(settings.humidity_range.max),
            )
        }
    }
}

/// La géométrie de la zone de confort : réglages, points du graphique et
/// plage effective à `t`.
fn comfort_zone(settings: &ZoneSettings, t: Option<f64>) -> Value {
    let (tmin, tmax) = (
        settings.temperature_range.min,
        settings.temperature_range.max,
    );
    let points: Vec<Value> = match settings.comfort_model {
        ComfortModel::Guided => (0..17)
            .map(|i| {
                let temperature = tmin + (tmax - tmin) * f64::from(i) / 16.0;
                let (low, high) = humidity_range_at(settings, temperature);
                json!({"temperature": round3(temperature), "humidity_min": low, "humidity_max": high})
            })
            .collect(),
        _ => [tmin, tmax]
            .into_iter()
            .map(|temperature| {
                let (low, high) = humidity_range_at(settings, temperature);
                json!({"temperature": temperature, "humidity_min": low, "humidity_max": high})
            })
            .collect(),
    };
    let effective = t.map(|t| {
        let (low, high) = humidity_range_at(settings, t);
        json!({"temperature": t, "minimum": low, "maximum": high})
    });
    let mut zone = json!({
        "model": settings.comfort_model.as_str(),
        "temperature_min": tmin,
        "temperature_max": tmax,
        "humidity_min": settings.humidity_range.min,
        "humidity_max": settings.humidity_range.max,
        "points": points,
        "effective_humidity_range": effective,
    });
    if settings.comfort_model == ComfortModel::Guided {
        zone["reference"] = json!({
            "temperature": round3(f64::midpoint(tmin, tmax)),
            "humidity_min": settings.humidity_range.min,
            "humidity_max": settings.humidity_range.max,
        });
    }
    zone
}

// ---------------------------------------------------------------------
// Extérieur
// ---------------------------------------------------------------------

/// Une comparaison intérieur / extérieur.
#[derive(Debug, Clone, Serialize)]
pub struct Comparison {
    pub availability: Availability,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub absolute_humidity_delta: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub equivalent_indoor_relative_humidity: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub equivalent_indoor_relative_humidity_delta: Option<f64>,
    pub effect: Option<&'static str>,
    pub potential: Option<&'static str>,
    pub blocked_by: Vec<&'static str>,
}

impl Comparison {
    fn new(availability: Availability) -> Self {
        Self {
            availability,
            delta: None,
            absolute_humidity_delta: None,
            equivalent_indoor_relative_humidity: None,
            equivalent_indoor_relative_humidity_delta: None,
            effect: None,
            potential: None,
            blocked_by: Vec::new(),
        }
    }

    fn semantic(&self) -> Value {
        json!([
            self.availability,
            self.effect,
            self.potential,
            self.blocked_by
        ])
    }
}

/// L'air extérieur et sa comparaison avec l'intérieur.
#[derive(Debug, Clone, Serialize)]
pub struct OutdoorAssessment {
    pub enabled: bool,
    pub data_quality: &'static str,
    pub data_issues: Vec<String>,
    pub temperature: Metric,
    pub humidity: Metric,
    pub absolute_humidity: Metric,
    pub indoor_absolute_humidity: Metric,
    pub comparison: BTreeMap<&'static str, Comparison>,
    /// La plage de confort telle qu'elle serait à la température extérieure.
    pub comfort_zone: Value,
}

fn combined(items: &[&Metric]) -> Availability {
    let values: Vec<Availability> = items.iter().map(|m| m.availability).collect();
    if values.contains(&Availability::NotMonitored) {
        Availability::NotMonitored
    } else if values.contains(&Availability::Stale) {
        Availability::Stale
    } else if values.contains(&Availability::Invalid) {
        Availability::Invalid
    } else if values.iter().all(|a| *a == Availability::Current) {
        Availability::Current
    } else {
        Availability::Missing
    }
}

fn derived_absolute(temperature: &Metric, humidity: &Metric) -> Metric {
    let mut metric = Metric::new(if humidity.availability == Availability::NotMonitored {
        Availability::NotMonitored
    } else {
        combined(&[temperature, humidity])
    });
    metric.unit = Some("g/m³");
    metric.source = Some("computed");
    if metric.availability == Availability::Current {
        match formulas::absolute_humidity(
            temperature.value.unwrap_or(f64::NAN),
            humidity.value.unwrap_or(f64::NAN),
        ) {
            Some(value) => metric.value = Some(value),
            None => metric.availability = Availability::Invalid,
        }
    }
    metric
}

struct Thresholds {
    temperature: f64,
    humidity: f64,
    absolute: f64,
}

#[allow(
    clippy::similar_names,
    clippy::too_many_arguments,
    reason = "six mesures nommées par lieu et par grandeur"
)]
fn compare(
    indoor_t: &Metric,
    indoor_h: &Metric,
    indoor_ah: &Metric,
    out_t: &Metric,
    out_h: &Metric,
    out_ah: &Metric,
    settings: &ZoneSettings,
) -> BTreeMap<&'static str, Comparison> {
    let th = Thresholds {
        temperature: settings.ventilation.temperature_threshold,
        humidity: settings.ventilation.humidity_threshold,
        absolute: settings.ventilation.absolute_humidity_threshold,
    };
    let (tmin, tmax) = (
        settings.temperature_range.min,
        settings.temperature_range.max,
    );

    // Température.
    let mut temperature = Comparison::new(combined(&[indoor_t, out_t]));
    if let (Some(inside), Some(outside)) = (indoor_t.value(), out_t.value()) {
        let delta = outside - inside;
        temperature.delta = Some(round2(delta));
        temperature.effect = Some(if delta <= -th.temperature {
            "cooler"
        } else if delta >= th.temperature {
            "warmer"
        } else {
            "similar"
        });
        let closer = formulas::range_distance(outside, tmin, tmax)
            < formulas::range_distance(inside, tmin, tmax);
        if inside > tmax && delta <= -th.temperature && closer {
            temperature.potential = Some("cooling");
        } else if inside < tmin && delta >= th.temperature && closer {
            temperature.potential = Some("warming");
        }
    }

    // Humidité : l'air extérieur est ramené à la température intérieure.
    let mut humidity = Comparison::new(if out_h.availability == Availability::NotMonitored {
        Availability::NotMonitored
    } else {
        combined(&[indoor_t, indoor_h, indoor_ah, out_t, out_h, out_ah])
    });
    let mut humidity_known: Option<(f64, f64, f64, f64)> = None;
    if humidity.availability == Availability::Current {
        let (inside_t, inside_h) = (
            indoor_t.value().unwrap_or(f64::NAN),
            indoor_h.value().unwrap_or(f64::NAN),
        );
        let ah_out = out_ah.value().unwrap_or(f64::NAN);
        let ah_in = indoor_ah.value().unwrap_or(f64::NAN);
        match formulas::humidity_from_absolute(inside_t, ah_out) {
            None => humidity.availability = Availability::Invalid,
            Some(projected) => {
                let delta = projected - inside_h;
                let absolute_delta = ah_out - ah_in;
                humidity.absolute_humidity_delta = Some(round2(absolute_delta));
                humidity.equivalent_indoor_relative_humidity = Some(round2(projected));
                humidity.equivalent_indoor_relative_humidity_delta = Some(round2(delta));
                humidity.effect =
                    Some(if delta <= -th.humidity && absolute_delta <= -th.absolute {
                        "drier"
                    } else if delta >= th.humidity && absolute_delta >= th.absolute {
                        "more_humid"
                    } else {
                        "similar"
                    });
                humidity_known = Some((inside_h, projected, delta, absolute_delta));
                let (hmin, hmax) = humidity_range_at(settings, inside_t);
                let closer = formulas::range_distance(projected, hmin, hmax)
                    < formulas::range_distance(inside_h, hmin, hmax);
                if inside_h > hmax
                    && delta <= -th.humidity
                    && absolute_delta <= -th.absolute
                    && closer
                {
                    humidity.potential = Some("drying");
                } else if inside_h < hmin
                    && delta >= th.humidity
                    && absolute_delta >= th.absolute
                    && closer
                {
                    humidity.potential = Some("humidifying");
                }
            }
        }
    }

    // Blocages croisés : un gain d'un côté ne doit pas aggraver l'autre.
    if temperature.potential.is_some()
        && let (Some((inside_h, projected, delta, absolute_delta)), Some(inside_t)) =
            (humidity_known, indoor_t.value())
    {
        let (hmin, hmax) = humidity_range_at(settings, inside_t);
        if delta.abs() >= th.humidity
            && absolute_delta.abs() >= th.absolute
            && formulas::range_distance(projected, hmin, hmax)
                > formulas::range_distance(inside_h, hmin, hmax)
        {
            temperature.blocked_by = vec!["humidity"];
        }
    }
    if humidity.potential.is_some()
        && let (Some(inside), Some(outside)) = (indoor_t.value(), out_t.value())
        && (outside - inside).abs() >= th.temperature
        && formulas::range_distance(outside, tmin, tmax)
            > formulas::range_distance(inside, tmin, tmax)
    {
        humidity.blocked_by = vec!["temperature"];
    }

    BTreeMap::from([("temperature", temperature), ("humidity", humidity)])
}

// ---------------------------------------------------------------------
// Occasion d'aérer, messages, synthèse
// ---------------------------------------------------------------------

/// L'occasion d'aérer (§8.4).
#[derive(Debug, Clone, Serialize)]
pub struct VentilationOpportunity {
    /// `unavailable|no_opportunity|may_help|comfort_possible|trade_off|already_comfortable`.
    pub state: &'static str,
    pub evaluation_scope: Option<&'static str>,
    pub potential_effects: Vec<&'static str>,
    pub blocked_by: Vec<&'static str>,
    pub reason: &'static str,
}

impl VentilationOpportunity {
    fn new(state: &'static str, reason: &'static str) -> Self {
        Self {
            state,
            evaluation_scope: None,
            potential_effects: Vec::new(),
            blocked_by: Vec::new(),
            reason,
        }
    }

    fn semantic(&self) -> Value {
        json!([
            self.state,
            self.evaluation_scope,
            self.potential_effects,
            self.blocked_by
        ])
    }
}

/// Un message d'aide, dans l'ordre d'importance.
#[derive(Debug, Clone, Serialize)]
pub struct Insight {
    pub code: String,
    pub kind: &'static str,
    pub tone: &'static str,
    pub metrics: Vec<&'static str>,
}

/// Le bilan d'une zone.
#[derive(Debug, Clone, Serialize)]
pub struct Assessment {
    pub enabled: bool,
    /// Les 13 valeurs de `condition` : `monitoring_off`, `no_readings`,
    /// `temperature_comfortable`, `humidity_comfortable`, `comfortable`,
    /// `cold`, `hot`, `dry`, `humid`, `cold_and_dry`, `cold_and_humid`,
    /// `hot_and_dry`, `hot_and_humid`.
    pub condition: &'static str,
    /// `not_monitored|unavailable|good|elevated|poor`.
    pub air_quality: &'static str,
    /// `complete|unverified|partial|stale|unavailable`.
    pub data_quality: &'static str,
    pub data_issues: Vec<String>,
    pub temperature: Metric,
    pub humidity: Metric,
    pub co2: Metric,
    pub derived_metrics: BTreeMap<&'static str, Metric>,
    pub comfort_zone: Value,
    pub outdoor: Option<OutdoorAssessment>,
    pub range_summary: Value,
    pub ventilation_opportunity: VentilationOpportunity,
    pub insights: Vec<Insight>,
    /// Quand une mesure à jour deviendra périmée (pour réveiller le moteur).
    #[serde(skip)]
    pub deadlines: Vec<Timestamp>,
}

/// Le libellé français d'une condition.
#[must_use]
pub fn condition_label(condition: &str) -> &'static str {
    match condition {
        "monitoring_off" => "suivi désactivé",
        "no_readings" => "aucune mesure",
        "temperature_comfortable" => "température confortable",
        "humidity_comfortable" => "humidité confortable",
        "comfortable" => "confortable",
        "cold" => "froid",
        "hot" => "chaud",
        "dry" => "air sec",
        "humid" => "air humide",
        "cold_and_dry" => "froid et sec",
        "cold_and_humid" => "froid et humide",
        "hot_and_dry" => "chaud et sec",
        "hot_and_humid" => "chaud et humide",
        _ => "inconnu",
    }
}

/// Le libellé français de l'occasion d'aérer.
#[must_use]
pub fn ventilation_label(state: &str) -> &'static str {
    match state {
        "unavailable" | "unknown" => "indisponible",
        "not_monitored" => "non surveillé",
        "no_opportunity" => "aucune occasion",
        "may_help" => "aérer peut aider",
        "comfort_possible" => "aérer rendrait le confort",
        "trade_off" => "aérer a un revers",
        "already_comfortable" => "déjà confortable",
        _ => "inconnu",
    }
}

/// Le libellé français de la qualité d'air.
#[must_use]
pub fn air_label(state: &str) -> &'static str {
    match state {
        "not_monitored" => "non surveillé",
        "unavailable" => "indisponible",
        "good" => "bon",
        "elevated" => "à surveiller",
        "poor" => "mauvais",
        _ => "inconnu",
    }
}

fn disabled(settings: &ZoneSettings) -> Assessment {
    Assessment {
        enabled: false,
        condition: "monitoring_off",
        air_quality: "not_monitored",
        data_quality: "unavailable",
        data_issues: Vec::new(),
        temperature: Metric::new(Availability::NotMonitored),
        humidity: Metric::new(Availability::NotMonitored),
        co2: Metric::new(Availability::NotMonitored),
        derived_metrics: BTreeMap::new(),
        comfort_zone: comfort_zone(settings, None),
        outdoor: None,
        range_summary: json!({"status": "unavailable", "thermal_relation": "unavailable",
            "positions": {"temperature": null, "humidity": null, "humidex": null}}),
        ventilation_opportunity: VentilationOpportunity::new("unavailable", "monitoring_off"),
        insights: Vec::new(),
        deadlines: Vec::new(),
    }
}

fn classify(position: Position, below: &'static str, above: &'static str) -> &'static str {
    match position {
        Position::Below => below,
        Position::Within => "comfortable",
        Position::Above => above,
    }
}

fn condition_of(t: Option<Position>, h: Option<Position>) -> &'static str {
    let hot_or_cold = match t {
        Some(Position::Below) => Some("cold"),
        Some(Position::Above) => Some("hot"),
        _ => None,
    };
    let dry_or_humid = match h {
        Some(Position::Below) => Some("dry"),
        Some(Position::Above) => Some("humid"),
        _ => None,
    };
    match (hot_or_cold, dry_or_humid) {
        (Some("cold"), Some("dry")) => "cold_and_dry",
        (Some("cold"), Some(_)) => "cold_and_humid",
        (Some(_), Some("dry")) => "hot_and_dry",
        (Some(_), Some(_)) => "hot_and_humid",
        (Some(one), None) | (None, Some(one)) => one,
        // Aucune mesure sortie de sa plage.
        (None, None) => match (t, h) {
            (None, None) => "no_readings",
            (Some(_), None) => "temperature_comfortable",
            (None, Some(_)) => "humidity_comfortable",
            (Some(_), Some(_)) => "comfortable",
        },
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "états, réglages et délais de lecture"
)]
fn derived_metric(
    states: &dyn States,
    settings: &ZoneSettings,
    config: &Derived,
    name: &'static str,
    t: &Metric,
    h: &Metric,
    now: Timestamp,
    stale_after: SignedDuration,
    deadlines: &mut Vec<Timestamp>,
) -> Metric {
    let unit = match name {
        "dew_point" => "°C",
        "absolute_humidity" => "g/m³",
        _ => "",
    };
    let mut metric;
    if config.source == DerivedSource::Entity {
        let kind = Kind::Temperature;
        let reading = match &config.entity_id {
            Some(id) => read_sensor(states, id, kind, now, stale_after),
            None => Reading {
                metric: Metric::new(Availability::Missing),
                deadline: None,
            },
        };
        deadlines.extend(reading.deadline);
        metric = reading.metric;
        // Les entités dérivées ne sont pas forcément en °C (g/m³, indice) :
        // on relit la valeur brute sans la borne des températures.
        if metric.availability == Availability::Invalid
            && let Some(id) = &config.entity_id
            && let Some(state) = states.state(id)
            && let Ok(value) = state.state().trim().parse::<f64>()
            && value.is_finite()
        {
            metric.value = Some(round3(value));
            metric.availability = Availability::Current;
        }
        metric.unit = Some(unit);
    } else {
        metric = Metric::new(combined(&[t, h]));
        metric.source = Some("computed");
        metric.unit = Some(unit);
        if metric.availability == Availability::Current {
            let (tv, hv) = (t.value.unwrap_or(f64::NAN), h.value.unwrap_or(f64::NAN));
            let value = match name {
                "dew_point" => formulas::dew_point(tv, hv),
                "absolute_humidity" => formulas::absolute_humidity(tv, hv),
                _ => formulas::humidex(tv, hv),
            };
            match value {
                Some(value) => metric.value = Some(value),
                None => metric.availability = Availability::Invalid,
            }
        }
    }
    if name == "humidex" && metric.is_current() {
        let position = formulas::position(
            metric.value.unwrap_or(f64::NAN),
            settings.temperature_range.min,
            settings.temperature_range.max,
        );
        metric.position = Some(position.as_str());
    }
    metric
}

fn issue_codes(name: &str, metric: &Metric) -> Vec<String> {
    let mut issues = Vec::new();
    match metric.availability {
        Availability::NotMonitored | Availability::Current => {}
        other => issues.push(format!("{name}_{}", other.as_str())),
    }
    if metric.unverified {
        issues.push(format!("{name}_unverified"));
    }
    issues
}

fn range_summary(temperature: &Metric, humidity: &Metric, humidex: Option<&Metric>) -> Value {
    let temperature_position = temperature.position;
    let humidity_position = humidity.position;
    let humidex_availability = humidex.map(|m| m.availability);
    let humidex_position = humidex.filter(|m| m.is_current()).and_then(|m| m.position);
    let positions = json!({
        "temperature": temperature_position,
        "humidity": humidity_position,
        "humidex": humidex_position,
    });
    if temperature_position.is_none() {
        return json!({"status": "unavailable", "thermal_relation": "unavailable", "positions": positions});
    }
    let thermal_relation = match humidex_availability {
        None | Some(Availability::NotMonitored) => "not_evaluated",
        Some(Availability::Current) if humidex_position.is_some() => {
            if humidex_position == temperature_position {
                "aligned"
            } else {
                "mixed"
            }
        }
        _ => "unavailable",
    };
    let humidity_unusable =
        humidity.availability != Availability::NotMonitored && humidity_position.is_none();
    let status = if thermal_relation == "unavailable" || humidity_unusable {
        "unavailable"
    } else if thermal_relation == "mixed" {
        "mixed"
    } else if [temperature_position, humidity_position, humidex_position]
        .into_iter()
        .flatten()
        .all(|p| p == "within")
    {
        "within_range"
    } else {
        "outside_range"
    };
    json!({"status": status, "thermal_relation": thermal_relation, "positions": positions})
}

/// Évalue le confort d'une zone. `members` : les appareils de la zone (pour
/// `current_temperature` / `current_humidity`).
#[must_use]
pub fn assess(
    states: &dyn States,
    now: Timestamp,
    members: &[String],
    settings: &ZoneSettings,
) -> Assessment {
    if !settings.enabled {
        return disabled(settings);
    }
    let stale_after = SignedDuration::from_mins(i64::from(settings.stale_after_minutes));
    let mut deadlines = Vec::new();

    let mut temperature = indoor(
        states,
        members,
        settings.temperature_entity.as_deref(),
        Kind::Temperature,
        now,
        stale_after,
        &mut deadlines,
    );
    let mut humidity = indoor(
        states,
        members,
        settings.humidity_entity.as_deref(),
        Kind::Humidity,
        now,
        stale_after,
        &mut deadlines,
    );
    let mut co2 = match &settings.co2_entity {
        Some(id) => {
            let reading = read_sensor(states, id, Kind::Co2, now, stale_after);
            deadlines.extend(reading.deadline);
            reading.metric
        }
        None => Metric::new(Availability::NotMonitored),
    };

    let (tmin, tmax) = (
        settings.temperature_range.min,
        settings.temperature_range.max,
    );
    let temperature_position = temperature
        .value()
        .map(|t| formulas::position(t, tmin, tmax));
    temperature.position = temperature_position.map(Position::as_str);
    temperature.condition = temperature_position.map(|p| classify(p, "cold", "hot"));

    // Humidité : plage au niveau de la température mesurée (au milieu de la
    // plage de température sans mesure).
    let reference_t = temperature
        .value()
        .unwrap_or_else(|| f64::midpoint(tmin, tmax));
    let (hmin, hmax) = humidity_range_at(settings, reference_t);
    let humidity_position = humidity.value().map(|h| formulas::position(h, hmin, hmax));
    humidity.position = humidity_position.map(Position::as_str);
    humidity.condition = humidity_position.map(|p| classify(p, "dry", "humid"));

    let condition = condition_of(temperature_position, humidity_position);

    // Air.
    let air_quality = match co2.availability {
        Availability::NotMonitored => "not_monitored",
        Availability::Current => {
            let value = co2.value.unwrap_or(0.0);
            let level = if value >= settings.co2_poor {
                "poor"
            } else if value >= settings.co2_attention {
                "elevated"
            } else {
                "good"
            };
            co2.condition = Some(level);
            level
        }
        _ => "unavailable",
    };

    // Qualité des données (les mesures surveillées de la pièce).
    let monitored: Vec<(&str, &Metric)> = [
        ("temperature", &temperature),
        ("humidity", &humidity),
        ("co2", &co2),
    ]
    .into_iter()
    .filter(|(_, m)| m.availability != Availability::NotMonitored)
    .collect();
    let mut data_issues: Vec<String> = monitored
        .iter()
        .flat_map(|(name, metric)| issue_codes(name, metric))
        .collect();
    let current = monitored.iter().filter(|(_, m)| m.is_current()).count();
    let data_quality = if current == 0 {
        if !monitored.is_empty()
            && monitored
                .iter()
                .all(|(_, m)| m.availability == Availability::Stale)
        {
            "stale"
        } else {
            "unavailable"
        }
    } else if current < monitored.len() {
        "partial"
    } else if monitored.iter().any(|(_, m)| m.unverified) {
        "unverified"
    } else {
        "complete"
    };

    // Mesures dérivées.
    let mut derived_metrics = BTreeMap::new();
    for (name, config) in [
        ("dew_point", &settings.derived.dew_point),
        ("absolute_humidity", &settings.derived.absolute_humidity),
        ("humidex", &settings.derived.humidex),
    ] {
        if config.enabled {
            let metric = derived_metric(
                states,
                settings,
                config,
                name,
                &temperature,
                &humidity,
                now,
                stale_after,
                &mut deadlines,
            );
            data_issues.extend(issue_codes(name, &metric));
            derived_metrics.insert(name, metric);
        }
    }

    // Extérieur.
    let outdoor = settings.outdoor.enabled.then(|| {
        let out_t = outdoor_sensor(
            states,
            settings.outdoor.temperature_entity.as_deref(),
            Kind::Temperature,
            now,
            stale_after,
            &mut deadlines,
        );
        let out_h = outdoor_sensor(
            states,
            settings.outdoor.humidity_entity.as_deref(),
            Kind::Humidity,
            now,
            stale_after,
            &mut deadlines,
        );
        let indoor_ah = derived_absolute(&temperature, &humidity);
        let outside_ah = derived_absolute(&out_t, &out_h);
        let comparison = compare(
            &temperature,
            &humidity,
            &indoor_ah,
            &out_t,
            &out_h,
            &outside_ah,
            settings,
        );
        let mut issues = Vec::new();
        for (name, metric) in [
            ("outdoor_temperature", &out_t),
            ("outdoor_humidity", &out_h),
        ] {
            issues.extend(issue_codes(name, metric));
        }
        let usable = [&out_t, &out_h]
            .into_iter()
            .filter(|m| m.availability != Availability::NotMonitored)
            .collect::<Vec<_>>();
        let quality = if usable.iter().all(|m| m.is_current()) {
            "complete"
        } else if usable.iter().any(|m| m.is_current()) {
            "partial"
        } else if usable.iter().all(|m| m.availability == Availability::Stale) {
            "stale"
        } else {
            "unavailable"
        };
        OutdoorAssessment {
            enabled: true,
            data_quality: quality,
            data_issues: issues,
            comfort_zone: comfort_zone(settings, out_t.value()),
            temperature: out_t,
            humidity: out_h,
            absolute_humidity: outside_ah,
            indoor_absolute_humidity: indoor_ah,
            comparison,
        }
    });
    if let Some(out) = &outdoor {
        data_issues.extend(out.data_issues.clone());
    }

    let ventilation = ventilation(
        condition,
        &temperature,
        &humidity,
        outdoor.as_ref(),
        settings,
    );
    let insights = insights(
        co2.condition,
        outdoor.as_ref(),
        derived_metrics.get("humidex"),
        &temperature,
    );
    let summary = range_summary(&temperature, &humidity, derived_metrics.get("humidex"));

    deadlines.sort();
    deadlines.dedup();
    Assessment {
        enabled: true,
        condition,
        air_quality,
        data_quality,
        data_issues,
        comfort_zone: comfort_zone(settings, temperature.value()),
        temperature,
        humidity,
        co2,
        derived_metrics,
        outdoor,
        range_summary: summary,
        ventilation_opportunity: ventilation,
        insights,
        deadlines,
    }
}

fn ventilation(
    condition: &'static str,
    temperature: &Metric,
    humidity: &Metric,
    outdoor: Option<&OutdoorAssessment>,
    settings: &ZoneSettings,
) -> VentilationOpportunity {
    let unavailable = |reason| VentilationOpportunity::new("unavailable", reason);
    let Some(out) = outdoor else {
        return unavailable("outdoor_comparison_disabled");
    };
    if !temperature.is_current() {
        return unavailable("indoor_temperature_unavailable");
    }
    let humidity_monitored = humidity.availability != Availability::NotMonitored;
    if humidity_monitored && !humidity.is_current() {
        return unavailable("indoor_humidity_unavailable");
    }
    if !out.temperature.is_current() {
        return unavailable("outdoor_temperature_unavailable");
    }
    let outdoor_humidity_configured = out.humidity.availability != Availability::NotMonitored;
    if humidity_monitored && outdoor_humidity_configured && !out.humidity.is_current() {
        return unavailable("outdoor_humidity_unavailable");
    }
    let scope = if humidity_monitored && outdoor_humidity_configured {
        "temperature_and_humidity"
    } else {
        "temperature_only"
    };
    let mut result = VentilationOpportunity::new("already_comfortable", "already_comfortable");
    result.evaluation_scope = Some(scope);
    // « Déjà confortable » : les mesures exploitables sont toutes dans leur
    // plage (`comfortable`, ou `temperature_comfortable` sans humidité).
    if matches!(condition, "comfortable" | "temperature_comfortable") {
        return result;
    }
    let mut effects = Vec::new();
    let mut blocked: Vec<&'static str> = Vec::new();
    for dimension in ["temperature", "humidity"] {
        if let Some(item) = out.comparison.get(dimension) {
            if let Some(potential) = item.potential {
                effects.push(potential);
            }
            for blocker in &item.blocked_by {
                if !blocked.contains(blocker) {
                    blocked.push(blocker);
                }
            }
        }
    }
    result.potential_effects = effects;
    if !blocked.is_empty() {
        result.state = "trade_off";
        result.reason = "known_trade_off";
        result.blocked_by = blocked;
        return result;
    }
    if result.potential_effects.is_empty() {
        result.state = "no_opportunity";
        result.reason = "no_useful_difference";
        return result;
    }
    let outside_t = out.temperature.value.unwrap_or(f64::NAN);
    let temperature_inside =
        (settings.temperature_range.min..=settings.temperature_range.max).contains(&outside_t);
    let humidity_inside = if humidity_monitored && outdoor_humidity_configured {
        let (hmin, hmax) = humidity_range_at(settings, outside_t);
        (hmin..=hmax).contains(&out.humidity.value.unwrap_or(f64::NAN))
    } else {
        !humidity_monitored
    };
    if temperature_inside && humidity_inside {
        result.state = "comfort_possible";
        result.reason = "outdoor_conditions_within_comfort";
    } else {
        result.state = "may_help";
        result.reason = if humidity_monitored && !outdoor_humidity_configured {
            "outdoor_humidity_not_configured"
        } else {
            "moves_toward_comfort"
        };
    }
    result
}

fn insights(
    co2: Option<&'static str>,
    outdoor: Option<&OutdoorAssessment>,
    humidex: Option<&Metric>,
    temperature: &Metric,
) -> Vec<Insight> {
    let mut list = Vec::new();
    if let Some(level @ ("elevated" | "poor")) = co2 {
        list.push(Insight {
            code: format!("co2_{level}"),
            kind: "context",
            tone: if level == "poor" {
                "critical"
            } else {
                "attention"
            },
            metrics: vec!["co2"],
        });
    }
    if let Some(out) = outdoor {
        let items: Vec<&Comparison> = out.comparison.values().collect();
        if items.iter().any(|c| !c.blocked_by.is_empty()) {
            list.push(Insight {
                code: "ventilation_has_tradeoff".into(),
                kind: "context",
                tone: "attention",
                metrics: vec!["temperature", "humidity", "outdoor"],
            });
        } else {
            for (dimension, key) in [("temperature", "temperature"), ("humidity", "humidity")] {
                let Some(item) = out.comparison.get(key) else {
                    continue;
                };
                let (code, tone) = match item.potential {
                    Some("cooling") => ("ventilation_may_help_cool", "cool"),
                    Some("warming") => ("ventilation_may_help_warm", "warm"),
                    Some("drying") => ("ventilation_may_help_reduce_humidity", "cool"),
                    Some("humidifying") => ("ventilation_may_help_increase_humidity", "warm"),
                    _ => continue,
                };
                list.push(Insight {
                    code: code.into(),
                    kind: "context",
                    tone,
                    metrics: vec![dimension, "outdoor"],
                });
            }
        }
    }
    if let (Some(humidex), Some(t)) = (humidex.and_then(Metric::value), temperature.value())
        && humidex - t >= 1.0
    {
        list.push(Insight {
            code: "humidex_feels_warmer".into(),
            kind: "context",
            tone: "warm",
            metrics: vec!["temperature", "humidex"],
        });
    }
    list
}

impl Assessment {
    /// La clé sémantique : ne change que lorsque *le sens* change (état,
    /// disponibilité, source, occasion d'aérer, messages), jamais pour une
    /// valeur numérique.
    #[must_use]
    pub fn semantic_key(&self) -> Value {
        let outdoor = self.outdoor.as_ref().map(|o| {
            json!([
                o.data_quality,
                o.data_issues,
                o.temperature.semantic(),
                o.humidity.semantic(),
                o.comparison
                    .iter()
                    .map(|(k, c)| (k, c.semantic()))
                    .collect::<BTreeMap<_, _>>(),
            ])
        });
        let zone = &self.comfort_zone;
        json!({
            "condition": self.condition,
            "air_quality": self.air_quality,
            "data_quality": self.data_quality,
            "data_issues": self.data_issues,
            "temperature": self.temperature.semantic(),
            "humidity": self.humidity.semantic(),
            "co2": self.co2.semantic(),
            "derived": self.derived_metrics.iter().map(|(k, m)| (k, m.semantic())).collect::<BTreeMap<_, _>>(),
            "insights": self.insights.iter().map(|i| json!([i.code, i.kind, i.tone, i.metrics])).collect::<Vec<_>>(),
            "outdoor": outdoor,
            "range_summary": self.range_summary,
            "ventilation": self.ventilation_opportunity.semantic(),
            "zone": [zone["model"], zone["temperature_min"], zone["temperature_max"],
                     zone["humidity_min"], zone["humidity_max"]],
        })
    }

    /// Le plus tôt qu'une mesure devient périmée.
    #[must_use]
    pub fn next_deadline(&self) -> Option<Timestamp> {
        self.deadlines.first().copied()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::comfort::settings::{Derived, DerivedMetrics, Outdoor, Range};
    use ha_core::{Core, EntityId};

    const ZONE: &str = "climate.salon";

    fn members() -> Vec<String> {
        vec![ZONE.to_owned()]
    }

    /// Un hub avec le climate de la zone (température et humidité mesurées
    /// par l'appareil) et des sondes.
    fn world(temperature: f64, humidity: f64, sensors: &[(&str, &str, Value)]) -> Core {
        let core = Core::new();
        let Value::Object(attributes) =
            json!({"current_temperature": temperature, "current_humidity": humidity})
        else {
            unreachable!()
        };
        core.states
            .set(EntityId::new(ZONE).unwrap(), "heat", attributes)
            .unwrap();
        for (id, state, attributes) in sensors {
            let attributes = match attributes {
                Value::Object(map) => map.clone(),
                _ => ha_core::Attributes::new(),
            };
            core.states
                .set(EntityId::new(id).unwrap(), *state, attributes)
                .unwrap();
        }
        core
    }

    fn on() -> ZoneSettings {
        ZoneSettings {
            enabled: true,
            ..ZoneSettings::default()
        }
    }

    fn run(core: &Core, settings: &ZoneSettings) -> Assessment {
        assess(&core.states, Timestamp::now(), &members(), settings)
    }

    #[test]
    fn disabled_zone_is_monitoring_off() {
        let core = world(21.0, 50.0, &[]);
        let a = run(&core, &ZoneSettings::default());
        assert_eq!(a.condition, "monitoring_off");
        assert_eq!(a.air_quality, "not_monitored");
        assert_eq!(a.ventilation_opportunity.state, "unavailable");
        assert_eq!(a.ventilation_opportunity.reason, "monitoring_off");
    }

    #[test]
    fn the_thirteen_conditions() {
        // (température, humidité) → condition, plages 20–24 °C et 40–60 %.
        let cases = [
            (22.0, 50.0, "comfortable"),
            (18.0, 50.0, "cold"),
            (26.0, 50.0, "hot"),
            (22.0, 30.0, "dry"),
            (22.0, 70.0, "humid"),
            (18.0, 30.0, "cold_and_dry"),
            (18.0, 70.0, "cold_and_humid"),
            (26.0, 30.0, "hot_and_dry"),
            (26.0, 70.0, "hot_and_humid"),
            // Bornes incluses.
            (20.0, 40.0, "comfortable"),
            (24.0, 60.0, "comfortable"),
        ];
        for (t, h, expected) in cases {
            let core = world(t, h, &[]);
            assert_eq!(run(&core, &on()).condition, expected, "{t} °C / {h} %");
        }
    }

    #[test]
    fn a_single_usable_reading_gives_the_partial_conditions() {
        // Température seule (aucune humidité nulle part).
        let core = Core::new();
        core.states
            .set(
                EntityId::new(ZONE).unwrap(),
                "heat",
                match json!({"current_temperature": 22.0}) {
                    Value::Object(m) => m,
                    _ => unreachable!(),
                },
            )
            .unwrap();
        let a = run(&core, &on());
        assert_eq!(a.condition, "temperature_comfortable");
        assert_eq!(a.humidity.availability, Availability::NotMonitored);
        assert_eq!(a.data_quality, "unverified");
        // Rien du tout.
        let core = Core::new();
        let a = run(&core, &on());
        assert_eq!(a.condition, "no_readings");
        assert_eq!(a.data_quality, "unavailable");
        // Humidité seule.
        assert_eq!(condition_of(None, Some(Position::Above)), "humid");
        assert_eq!(
            condition_of(None, Some(Position::Within)),
            "humidity_comfortable"
        );
    }

    #[test]
    fn a_chosen_sensor_wins_over_the_climate_attribute() {
        let core = world(
            30.0,
            80.0,
            &[
                ("sensor.salon_t", "21.5", json!({})),
                ("sensor.salon_h", "45", json!({})),
            ],
        );
        let settings = ZoneSettings {
            temperature_entity: Some("sensor.salon_t".into()),
            humidity_entity: Some("sensor.salon_h".into()),
            ..on()
        };
        let a = run(&core, &settings);
        assert_eq!(a.condition, "comfortable");
        assert_eq!(a.temperature.source, Some("sensor"));
        assert_eq!(a.data_quality, "complete");
        assert_eq!(a.data_issues, Vec::<String>::new());
    }

    #[test]
    fn a_missing_or_stale_sensor_falls_back_to_the_climate() {
        let settings = ZoneSettings {
            temperature_entity: Some("sensor.salon_t".into()),
            ..on()
        };
        // Absente.
        let core = world(22.0, 50.0, &[]);
        let a = run(&core, &settings);
        assert!(a.temperature.using_fallback);
        assert!(a.temperature.unverified);
        assert_eq!(a.data_quality, "unverified");
        assert!(a.data_issues.contains(&"temperature_unverified".to_owned()));
        // Périmée : la sonde est trop vieille (Velair ne basculait pas ici).
        let core = world(22.0, 50.0, &[("sensor.salon_t", "19", json!({}))]);
        let later = Timestamp::now()
            .checked_add(SignedDuration::from_mins(121))
            .unwrap();
        let a = assess(&core.states, later, &members(), &settings);
        assert!(a.temperature.using_fallback);
        assert_eq!(a.temperature.value, Some(22.0));
        // Sans repli possible, elle reste « périmée ».
        let core = Core::new();
        core.states
            .set(
                EntityId::new("sensor.salon_t").unwrap(),
                "19",
                ha_core::Attributes::new(),
            )
            .unwrap();
        let a = assess(&core.states, later, &[], &settings);
        assert_eq!(a.temperature.availability, Availability::Stale);
        assert_eq!(a.data_quality, "stale");
        assert_eq!(a.condition, "no_readings");
        assert!(a.next_deadline().is_none());
    }

    #[test]
    fn a_fresh_sensor_gives_a_wake_up_deadline() {
        let core = world(22.0, 50.0, &[("sensor.salon_t", "21", json!({}))]);
        let settings = ZoneSettings {
            temperature_entity: Some("sensor.salon_t".into()),
            ..on()
        };
        let a = run(&core, &settings);
        let deadline = a.next_deadline().unwrap();
        let wait = deadline.duration_since(Timestamp::now());
        assert!(wait > SignedDuration::from_mins(119) && wait <= SignedDuration::from_mins(120));
    }

    #[test]
    fn invalid_readings_are_flagged() {
        let core = world(
            22.0,
            50.0,
            &[
                ("sensor.t", "abc", json!({})),
                ("sensor.h", "140", json!({})),
                ("sensor.c", "900", json!({"unit_of_measurement": "ppb"})),
            ],
        );
        let settings = ZoneSettings {
            temperature_entity: Some("sensor.t".into()),
            humidity_entity: Some("sensor.h".into()),
            co2_entity: Some("sensor.c".into()),
            ..on()
        };
        let a = run(&core, &settings);
        assert_eq!(a.co2.availability, Availability::Invalid, "unité ≠ ppm");
        assert_eq!(a.air_quality, "unavailable");
        // Les deux autres retombent sur la zone.
        assert!(a.temperature.using_fallback && a.humidity.using_fallback);
    }

    #[test]
    fn fahrenheit_sensors_are_converted() {
        let core = Core::new();
        core.states
            .set(
                EntityId::new("sensor.t").unwrap(),
                "71.6",
                match json!({"unit_of_measurement": "°F"}) {
                    Value::Object(m) => m,
                    _ => unreachable!(),
                },
            )
            .unwrap();
        let settings = ZoneSettings {
            temperature_entity: Some("sensor.t".into()),
            ..on()
        };
        let a = run(&core, &settings);
        assert_eq!(a.temperature.value, Some(22.0));
    }

    #[test]
    fn co2_thresholds_are_inclusive() {
        for (ppm, expected) in [
            ("999", "good"),
            ("1000", "elevated"),
            ("1499", "elevated"),
            ("1500", "poor"),
        ] {
            let core = world(
                22.0,
                50.0,
                &[("sensor.c", ppm, json!({"unit_of_measurement": "ppm"}))],
            );
            let settings = ZoneSettings {
                co2_entity: Some("sensor.c".into()),
                ..on()
            };
            let a = run(&core, &settings);
            assert_eq!(a.air_quality, expected, "{ppm} ppm");
        }
        let core = world(22.0, 50.0, &[]);
        assert_eq!(run(&core, &on()).air_quality, "not_monitored");
        let settings = ZoneSettings {
            co2_entity: Some("sensor.absent".into()),
            ..on()
        };
        assert_eq!(run(&core, &settings).air_quality, "unavailable");
    }

    #[test]
    fn comfort_models() {
        // Simple : fixe.
        let simple = on();
        assert_eq!(humidity_range_at(&simple, 18.0), (40.0, 60.0));
        assert_eq!(humidity_range_at(&simple, 30.0), (40.0, 60.0));
        // Température-aware : interpolation, bornée.
        let aware = ZoneSettings {
            comfort_model: ComfortModel::TemperatureAware,
            ..on()
        };
        assert_eq!(humidity_range_at(&aware, 20.0), (45.0, 65.0));
        assert_eq!(humidity_range_at(&aware, 24.0), (35.0, 55.0));
        assert_eq!(humidity_range_at(&aware, 22.0), (40.0, 60.0));
        assert_eq!(
            humidity_range_at(&aware, 10.0),
            (45.0, 65.0),
            "pas d'extrapolation"
        );
        assert_eq!(humidity_range_at(&aware, 35.0), (35.0, 55.0));
        // Guidé : pression de vapeur constante depuis 22 °C.
        let guided = ZoneSettings {
            comfort_model: ComfortModel::Guided,
            ..on()
        };
        assert_eq!(humidity_range_at(&guided, 22.0), (40.0, 60.0));
        let (low, high) = humidity_range_at(&guided, 24.0);
        assert!(low < 40.0 && high < 60.0, "{low}–{high}");
        let (cold_low, cold_high) = humidity_range_at(&guided, 20.0);
        assert!(cold_low > 40.0 && cold_high > 60.0);
        // Borné à [Tmin, Tmax] (§11.17) : hors plage, la plage de la borne.
        assert_eq!(
            humidity_range_at(&guided, 10.0),
            humidity_range_at(&guided, 20.0)
        );
        assert_eq!(
            humidity_range_at(&guided, 40.0),
            humidity_range_at(&guided, 24.0)
        );
        // Le graphique guidé : 17 points.
        let zone = comfort_zone(&guided, Some(22.0));
        assert_eq!(zone["points"].as_array().unwrap().len(), 17);
        assert_eq!(zone["reference"]["temperature"], 22.0);
    }

    #[test]
    fn the_effective_range_follows_the_measured_temperature() {
        let aware = ZoneSettings {
            comfort_model: ComfortModel::TemperatureAware,
            ..on()
        };
        // 62 % : dans la plage à 20 °C (45–65), trop humide à 24 °C (35–55).
        assert_eq!(
            run(&world(20.0, 62.0, &[]), &aware).condition,
            "comfortable"
        );
        assert_eq!(run(&world(24.0, 62.0, &[]), &aware).condition, "humid");
    }

    #[test]
    fn derived_metrics_are_computed_or_read() {
        let core = world(24.0, 80.0, &[("sensor.rosee", "17.5", json!({}))]);
        let settings = ZoneSettings {
            derived: DerivedMetrics {
                dew_point: Derived {
                    enabled: true,
                    source: DerivedSource::Entity,
                    entity_id: Some("sensor.rosee".into()),
                },
                absolute_humidity: Derived {
                    enabled: true,
                    ..Derived::default()
                },
                humidex: Derived {
                    enabled: true,
                    ..Derived::default()
                },
            },
            ..on()
        };
        let a = run(&core, &settings);
        assert_eq!(a.derived_metrics["dew_point"].value, Some(17.5));
        let ah = a.derived_metrics["absolute_humidity"].value.unwrap();
        assert!((ah - 17.4).abs() < 0.1, "{ah}");
        let humidex = &a.derived_metrics["humidex"];
        assert!(humidex.value.unwrap() > 30.0);
        assert_eq!(humidex.position, Some("above"));
        assert!(a.insights.iter().any(|i| i.code == "humidex_feels_warmer"));
        // La synthèse des plages : la température est dans la plage, l'Humidex non.
        assert_eq!(a.range_summary["thermal_relation"], "mixed");
        assert_eq!(a.range_summary["status"], "mixed");
    }

    fn outdoor_settings() -> ZoneSettings {
        ZoneSettings {
            outdoor: Outdoor {
                enabled: true,
                temperature_entity: Some("sensor.dehors_t".into()),
                humidity_entity: Some("sensor.dehors_h".into()),
            },
            ..on()
        }
    }

    fn outside(t: &str, h: &str) -> Vec<(&'static str, String, Value)> {
        vec![
            ("sensor.dehors_t", t.to_owned(), json!({})),
            ("sensor.dehors_h", h.to_owned(), json!({})),
        ]
    }

    fn ventilation_for(
        indoor: (f64, f64),
        out: (&str, &str),
        settings: &ZoneSettings,
    ) -> Assessment {
        let owned = outside(out.0, out.1);
        let sensors: Vec<(&str, &str, Value)> = owned
            .iter()
            .map(|(id, state, attrs)| (*id, state.as_str(), attrs.clone()))
            .collect();
        run(&world(indoor.0, indoor.1, &sensors), settings)
    }

    #[test]
    fn ventilation_opportunity_states() {
        let settings = outdoor_settings();
        // Déjà confortable.
        let a = ventilation_for((22.0, 50.0), ("10", "50"), &settings);
        assert_eq!(a.ventilation_opportunity.state, "already_comfortable");
        // Chaud dedans, extérieur dans la zone de confort : le confort est possible.
        let a = ventilation_for((27.0, 55.0), ("22", "55"), &settings);
        assert_eq!(
            a.ventilation_opportunity.state, "comfort_possible",
            "{:?}",
            a.ventilation_opportunity
        );
        assert_eq!(a.ventilation_opportunity.potential_effects, vec!["cooling"]);
        assert!(
            a.insights
                .iter()
                .any(|i| i.code == "ventilation_may_help_cool")
        );
        // Extérieur plus frais mais encore hors zone : ça peut aider.
        let a = ventilation_for((27.0, 55.0), ("26", "55"), &settings);
        assert_eq!(a.ventilation_opportunity.state, "may_help");
        assert_eq!(a.ventilation_opportunity.reason, "moves_toward_comfort");
        // Pas de différence utile.
        let a = ventilation_for((27.0, 55.0), ("27.5", "55"), &settings);
        assert_eq!(a.ventilation_opportunity.state, "no_opportunity");
        // Refroidirait mais assècherait trop : compromis, et l'humidité bloque.
        let a = ventilation_for((27.0, 50.0), ("18", "50"), &settings);
        assert_eq!(a.ventilation_opportunity.state, "trade_off");
        assert_eq!(a.ventilation_opportunity.blocked_by, vec!["humidity"]);
        assert!(
            a.insights
                .iter()
                .any(|i| i.code == "ventilation_has_tradeoff")
        );
        assert_eq!(
            a.outdoor.as_ref().unwrap().comparison["temperature"].effect,
            Some("cooler")
        );
    }

    #[test]
    fn drying_is_an_opportunity_when_it_does_not_cost_comfort() {
        // 22 °C / 75 % dedans ; dehors 21 °C / 40 % : bien plus sec en valeur absolue.
        let settings = outdoor_settings();
        let a = ventilation_for((22.0, 75.0), ("21", "40"), &settings);
        let humidity = &a.outdoor.as_ref().unwrap().comparison["humidity"];
        assert_eq!(humidity.effect, Some("drier"));
        assert_eq!(humidity.potential, Some("drying"));
        assert_eq!(a.ventilation_opportunity.potential_effects, vec!["drying"]);
        assert!(
            a.insights
                .iter()
                .any(|i| i.code == "ventilation_may_help_reduce_humidity")
        );
    }

    #[test]
    fn ventilation_needs_its_inputs() {
        let settings = outdoor_settings();
        // Sondes extérieures absentes.
        let a = run(&world(27.0, 55.0, &[]), &settings);
        assert_eq!(a.ventilation_opportunity.state, "unavailable");
        assert_eq!(
            a.ventilation_opportunity.reason,
            "outdoor_temperature_unavailable"
        );
        // Comparaison éteinte.
        let a = run(&world(27.0, 55.0, &[]), &on());
        assert_eq!(
            a.ventilation_opportunity.reason,
            "outdoor_comparison_disabled"
        );
        // Température seule quand l'humidité extérieure n'est pas suivie.
        let settings = ZoneSettings {
            outdoor: Outdoor {
                enabled: true,
                temperature_entity: Some("sensor.dehors_t".into()),
                humidity_entity: None,
            },
            ..on()
        };
        let core = world(27.0, 55.0, &[("sensor.dehors_t", "22", json!({}))]);
        let a = run(&core, &settings);
        assert_eq!(
            a.ventilation_opportunity.evaluation_scope,
            Some("temperature_only")
        );
        assert_eq!(a.ventilation_opportunity.state, "may_help");
        assert_eq!(
            a.ventilation_opportunity.reason,
            "outdoor_humidity_not_configured"
        );
    }

    #[test]
    fn the_semantic_key_ignores_numbers_but_not_meaning() {
        let settings = outdoor_settings();
        let key = |indoor: (f64, f64), out: (&str, &str)| {
            ventilation_for(indoor, out, &settings).semantic_key()
        };
        // Des valeurs qui bougent sans changer le sens : même clé.
        assert_eq!(
            key((22.0, 50.0), ("10", "50")),
            key((22.4, 52.0), ("11", "48"))
        );
        // Passer de confortable à chaud : la clé change.
        assert_ne!(
            key((22.0, 50.0), ("10", "50")),
            key((26.0, 50.0), ("10", "50"))
        );
        // Même condition, mais l'extérieur change le conseil.
        assert_ne!(
            key((27.0, 55.0), ("22", "55")),
            key((27.0, 55.0), ("26", "55"))
        );
    }

    #[test]
    fn the_semantic_key_follows_the_configured_zone_not_the_effective_range() {
        let guided = ZoneSettings {
            comfort_model: ComfortModel::Guided,
            ..on()
        };
        let a = run(&world(21.0, 50.0, &[]), &guided);
        let b = run(&world(21.5, 50.0, &[]), &guided);
        assert_ne!(
            a.comfort_zone["effective_humidity_range"],
            b.comfort_zone["effective_humidity_range"]
        );
        assert_eq!(a.semantic_key(), b.semantic_key());
        let wider = ZoneSettings {
            temperature_range: Range {
                min: 19.0,
                max: 24.0,
            },
            ..guided
        };
        assert_ne!(
            a.semantic_key(),
            run(&world(21.0, 50.0, &[]), &wider).semantic_key()
        );
    }
}
