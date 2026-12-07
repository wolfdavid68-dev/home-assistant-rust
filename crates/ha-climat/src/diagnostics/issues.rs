//! La détection des problèmes (spécification §9) : une fonction pure
//! (document, états, états d'envoi) → liste de problèmes.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Value, json};

use crate::capabilities::Capabilities;
use crate::comfort::assess::{self, Availability, Metric};
use crate::delivery::Status;
use crate::extension::Ctx;
use crate::model::Action;
use crate::resolve::{self, Plan};

/// Gravité d'un problème.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Warning,
    Error,
}

impl Severity {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Warning => "warning",
            Self::Error => "error",
        }
    }
}

/// Ce qui identifie un problème : le même ne s'annonce qu'une fois.
pub type IssueKey = (String, Option<String>, Option<String>, Option<String>);

/// Un problème détecté.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Issue {
    pub code: String,
    pub severity: Severity,
    /// Catégorie de l'historique : `control`, `delivery`, `availability`,
    /// `comfort`.
    pub category: &'static str,
    pub zone: Option<String>,
    pub entity_id: Option<String>,
    /// Pour `associated_sensor_unavailable` : à quoi sert la sonde
    /// (`comfort_temperature`, `comfort_humidity`, `comfort_co2`,
    /// `comfort_outdoor_temperature`, `comfort_outdoor_humidity`,
    /// `comfort_dew_point`, `comfort_absolute_humidity`, `comfort_humidex`).
    pub purpose: Option<String>,
    /// Phrase pour l'écran.
    pub message: String,
    /// Détails (jour et heure d'un bloc refusé, état d'envoi…).
    #[serde(skip_serializing_if = "Value::is_null")]
    pub data: Value,
}

impl Issue {
    #[must_use]
    pub fn key(&self) -> IssueKey {
        (
            self.code.clone(),
            self.zone.clone(),
            self.entity_id.clone(),
            self.purpose.clone(),
        )
    }
}

const DAYS: [&str; 7] = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];

fn issue(
    code: &str,
    severity: Severity,
    category: &'static str,
    zone: Option<&str>,
    entity: Option<&str>,
    message: String,
) -> Issue {
    Issue {
        code: code.to_owned(),
        severity,
        category,
        zone: zone.map(str::to_owned),
        entity_id: entity.map(str::to_owned),
        purpose: None,
        message,
        data: Value::Null,
    }
}

fn purpose_issue(zone: &str, purpose: &str, entity: &str, metric: &Metric) -> Issue {
    let mut found = issue(
        "associated_sensor_unavailable",
        Severity::Warning,
        "comfort",
        Some(zone),
        Some(entity),
        format!(
            "La sonde « {entity} » ({}) n'est pas utilisable : {}.",
            purpose_label(purpose),
            match metric.availability {
                Availability::Stale => "sa dernière mesure est trop ancienne",
                Availability::Invalid => "sa valeur est invalide",
                _ => "elle est absente ou indisponible",
            }
        ),
    );
    found.purpose = Some(purpose.to_owned());
    found
}

fn purpose_label(purpose: &str) -> &'static str {
    match purpose {
        "comfort_temperature" => "température de la pièce",
        "comfort_humidity" => "humidité de la pièce",
        "comfort_co2" => "CO2",
        "comfort_outdoor_temperature" => "température extérieure",
        "comfort_outdoor_humidity" => "humidité extérieure",
        "comfort_dew_point" => "point de rosée",
        "comfort_absolute_humidity" => "humidité absolue",
        "comfort_humidex" => "Humidex",
        _ => "sonde",
    }
}

fn delivery_issue(zone: &str, status: Status) -> Option<Issue> {
    let (code, severity, message) = match status {
        Status::Exhausted => (
            "delivery_exhausted",
            Severity::Error,
            "L'ordre n'est pas passé après tous les essais.",
        ),
        Status::InvalidIntent => (
            "delivery_invalid_intent",
            Severity::Error,
            "L'appareil ne comprend pas ce que le planning lui demande.",
        ),
        Status::Failed => (
            "delivery_failed",
            Severity::Warning,
            "Un envoi a échoué ; un nouvel essai suit.",
        ),
        Status::Retrying => (
            "delivery_retrying",
            Severity::Warning,
            "L'envoi est repris (l'appareil n'a pas répondu à temps).",
        ),
        Status::Unconfirmed => (
            "delivery_unconfirmed",
            Severity::Warning,
            "L'ordre est accepté mais l'appareil n'a jamais montré la valeur demandée.",
        ),
        _ => return None,
    };
    let mut found = issue(
        code,
        severity,
        "delivery",
        Some(zone),
        None,
        message.to_owned(),
    );
    found.data = json!({"status": status.as_str()});
    Some(found)
}

/// Les problèmes d'une zone.
fn zone_issues(
    ctx: &Ctx<'_>,
    zone: &str,
    deliveries: &BTreeMap<String, Status>,
    out: &mut Vec<Issue>,
) {
    let document = ctx.document;
    let Some(z) = document.zones.get(zone) else {
        return;
    };
    // Appareils.
    let targets = document.targets(zone);
    let mut caps_of = Vec::new();
    let mut needs_range = false;
    let plan = resolve::plan(document, zone);
    let mut intents = Vec::new();
    match &plan {
        Err(error) => out.push(issue(
            "schedule_invalid",
            Severity::Error,
            "control",
            Some(zone),
            None,
            format!("Le planning ne se résout pas : {error}."),
        )),
        Ok(Plan::Week(week)) => {
            if week.iter().all(Vec::is_empty) {
                out.push(issue(
                    "schedule_empty",
                    Severity::Warning,
                    "control",
                    Some(zone),
                    None,
                    "Le planning effectif est vide : aucun bloc ne sera appliqué.".into(),
                ));
            }
            for (index, day) in week.iter().enumerate() {
                for (start, intent) in day {
                    needs_range |= intent.action == Action::SetTemperature;
                    intents.push((DAYS[index], start.to_string(), intent.clone()));
                }
            }
        }
        Ok(Plan::Pause(_)) => {}
    }
    for target in &targets {
        match ctx.states.state(target) {
            None => out.push(issue(
                "entity_missing",
                Severity::Error,
                "availability",
                Some(zone),
                Some(target),
                format!("L'appareil « {target} » n'existe pas dans le hub."),
            )),
            Some(state) => match state.state() {
                "unavailable" => out.push(issue(
                    "entity_unavailable",
                    Severity::Warning,
                    "availability",
                    Some(zone),
                    Some(target),
                    format!("L'appareil « {target} » est indisponible."),
                )),
                "unknown" => out.push(issue(
                    "entity_unknown",
                    Severity::Warning,
                    "availability",
                    Some(zone),
                    Some(target),
                    format!("L'état de l'appareil « {target} » est inconnu."),
                )),
                _ => {
                    let caps = Capabilities::of(Some(&state));
                    if caps.hvac_modes.is_empty() {
                        out.push(issue(
                            "hvac_modes_not_reported",
                            Severity::Warning,
                            "availability",
                            Some(zone),
                            Some(target),
                            format!("L'appareil « {target} » ne publie pas ses modes."),
                        ));
                    }
                    let attributes = state.attributes();
                    if needs_range
                        && (!attributes.contains_key("min_temp")
                            || !attributes.contains_key("max_temp"))
                    {
                        out.push(issue(
                            "temperature_range_not_reported",
                            Severity::Warning,
                            "availability",
                            Some(zone),
                            Some(target),
                            format!(
                                "L'appareil « {target} » ne publie pas ses bornes de consigne : celles par défaut servent."
                            ),
                        ));
                    }
                    caps_of.push((target.clone(), caps));
                }
            },
        }
    }
    // Blocs que l'appareil ne comprend pas (un problème par appareil).
    for (target, caps) in &caps_of {
        let mut seen = Vec::new();
        for (weekday, start, intent) in &intents {
            if let Err(error) = caps.check(intent)
                && !seen.contains(&error)
            {
                let mut found = issue(
                    "block_invalid_for_device",
                    Severity::Warning,
                    "control",
                    Some(zone),
                    Some(target),
                    format!("Le bloc du {weekday} à {start} ne convient pas à « {target} » : {error}."),
                );
                found.data = json!({"weekday": weekday, "start": start, "reason": error});
                out.push(found);
                seen.push(error);
                break;
            }
        }
    }
    // Envoi.
    if let Some(found) = deliveries
        .get(zone)
        .and_then(|status| delivery_issue(zone, *status))
    {
        out.push(found);
    }
    // Sondes du confort.
    if z.comfort.enabled {
        let a = assess::assess(ctx.states, ctx.now, &document.members(zone), &z.comfort);
        let mut metrics: Vec<(&str, &Metric)> = vec![
            ("comfort_temperature", &a.temperature),
            ("comfort_humidity", &a.humidity),
            ("comfort_co2", &a.co2),
        ];
        if let Some(outdoor) = &a.outdoor {
            metrics.push(("comfort_outdoor_temperature", &outdoor.temperature));
            metrics.push(("comfort_outdoor_humidity", &outdoor.humidity));
        }
        let derived: Vec<(String, &Metric)> = a
            .derived_metrics
            .iter()
            .map(|(name, metric)| (format!("comfort_{name}"), metric))
            .collect();
        for (purpose, metric) in metrics
            .into_iter()
            .map(|(p, m)| (p.to_owned(), m))
            .chain(derived)
        {
            let entity = if metric.using_fallback {
                metric.configured_entity_id.as_deref()
            } else if matches!(
                metric.availability,
                Availability::Missing | Availability::Stale | Availability::Invalid
            ) {
                metric.entity_id.as_deref()
            } else {
                None
            };
            if let Some(entity) = entity {
                out.push(purpose_issue(zone, &purpose, entity, metric));
            }
        }
    }
}

/// Tous les problèmes, du plus grave au plus léger.
#[must_use]
pub fn detect(ctx: &Ctx<'_>, deliveries: &BTreeMap<String, Status>) -> Vec<Issue> {
    let mut found = Vec::new();
    for (zone, z) in &ctx.document.zones {
        if z.enabled {
            zone_issues(ctx, zone, deliveries, &mut found);
        }
    }
    found.sort_by(|a, b| {
        b.severity
            .cmp(&a.severity)
            .then_with(|| a.zone.cmp(&b.zone))
            .then_with(|| a.code.cmp(&b.code))
            .then_with(|| a.entity_id.cmp(&b.entity_id))
            .then_with(|| a.purpose.cmp(&b.purpose))
    });
    found.dedup_by(|a, b| a.key() == b.key());
    found
}

/// Le statut global : `error` s'il y a une erreur, sinon `warning`, sinon `ok`.
#[must_use]
pub fn status(issues: &[Issue]) -> &'static str {
    if issues.iter().any(|i| i.severity == Severity::Error) {
        "error"
    } else if issues.is_empty() {
        "ok"
    } else {
        "warning"
    }
}
