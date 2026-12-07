//! Diagnostic (spécification §9) : ce qui ne va pas dans le planning du
//! chauffage, dit simplement.
//!
//! * [`issues`] : la détection (pure) : appareil absent ou indisponible,
//!   bloc que l'appareil ne comprend pas, envoi épuisé ou non confirmé,
//!   sonde du confort inutilisable, planning vide…
//! * [`Diagnostics`] : l'extension du moteur : `sensor.climat_diagnostic`
//!   (`ok` / `avertissement` / `erreur`), l'historique en mémoire (100
//!   entrées, le plus récent d'abord, vidé au redémarrage), l'événement
//!   `diagnostic_issue_changed` et la vue détaillée.
//!
//! Les problèmes présents au démarrage ne sont pas annoncés : pendant les
//! deux premières minutes (le temps que les intégrations publient leurs
//! appareils), tout ce qui apparaît est simplement retenu comme existant.

pub mod issues;

use std::collections::{BTreeMap, VecDeque};

use ha_core::{Attributes, EntityId};
use jiff::{SignedDuration, Timestamp};
use serde_json::{Map, Value, json};

use crate::capabilities::Capabilities;
use crate::delivery::Status;
use crate::extension::{
    Ctx, EntityState, Extension, Observation, ObserveCtx, ServiceKind, ServiceSpec,
};
use crate::model::Intent;
use crate::time::iso;
pub use issues::{Issue, IssueKey, Severity, detect};

/// Taille de l'historique.
pub const HISTORY_LIMIT: usize = 100;
/// Après le démarrage, durée pendant laquelle rien n'est annoncé.
pub const STARTUP_GRACE: SignedDuration = SignedDuration::from_secs(120);
/// L'entité du diagnostic.
pub const ENTITY: &str = "sensor.climat_diagnostic";
/// L'événement émis quand un problème apparaît ou disparaît.
pub const EVENT: &str = "diagnostic_issue_changed";
/// Le service qui vide l'historique.
pub const CLEAR_HISTORY: &str = "clear_diagnostic_history";

const SERVICES: &[ServiceSpec] = &[ServiceSpec {
    name: CLEAR_HISTORY,
    kind: ServiceKind::Daily,
}];

/// Une entrée de l'historique.
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub at: Timestamp,
    /// `detected`, `resolved`, `delivery` ou `applied`.
    pub kind: &'static str,
    /// `control`, `delivery`, `availability`, `comfort`.
    pub category: &'static str,
    pub severity: Option<Severity>,
    pub zone: Option<String>,
    pub entity_id: Option<String>,
    pub code: Option<String>,
    pub data: Value,
}

impl Entry {
    fn to_json(&self) -> Value {
        json!({
            "at": iso(self.at),
            "kind": self.kind,
            "category": self.category,
            "severity": self.severity.map(Severity::as_str),
            "zone": self.zone,
            "entity_id": self.entity_id,
            "code": self.code,
            "data": self.data,
        })
    }
}

/// L'extension.
#[derive(Debug, Default)]
pub struct Diagnostics {
    /// Le dernier état d'envoi de chaque zone.
    deliveries: BTreeMap<String, Status>,
    /// Les problèmes connus, avec l'instant où ils sont apparus.
    known: BTreeMap<IssueKey, (Issue, Timestamp)>,
    /// Le plus récent en premier.
    history: VecDeque<Entry>,
    started: Option<Timestamp>,
}

/// Pour `extension::defaults()` : `Box::new(diagnostics::Diagnostics)` (même
/// nom que le type ; `Diagnostics::default()` marche aussi).
#[allow(
    non_upper_case_globals,
    reason = "même nom que le type, pour `Box::new(diagnostics::Diagnostics)` de extension.rs"
)]
pub const Diagnostics: Diagnostics = Diagnostics {
    deliveries: BTreeMap::new(),
    known: BTreeMap::new(),
    history: VecDeque::new(),
    started: None,
};

fn attributes(value: Value) -> Attributes {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

impl Diagnostics {
    fn push(&mut self, entry: Entry) {
        self.history.push_front(entry);
        self.history.truncate(HISTORY_LIMIT);
    }

    fn quiet(&self, now: Timestamp) -> bool {
        self.started
            .and_then(|start| start.checked_add(STARTUP_GRACE).ok())
            .is_some_and(|until| now < until)
    }

    /// Compare les problèmes d'aujourd'hui à ceux qu'on connaissait.
    fn refresh(&mut self, ctx: &mut ObserveCtx<'_>) {
        let now = ctx.now;
        let current = detect(&ctx.read(), &self.deliveries);
        let quiet = self.quiet(now);
        let mut events = Vec::new();
        let mut entries = Vec::new();
        let present: BTreeMap<IssueKey, Issue> =
            current.into_iter().map(|i| (i.key(), i)).collect();
        for (key, found) in &present {
            if !self.known.contains_key(key) {
                self.known.insert(key.clone(), (found.clone(), now));
                if !quiet {
                    entries.push(change_entry(now, "detected", found));
                    events.push(change_event("detected", found));
                }
            }
        }
        let gone: Vec<IssueKey> = self
            .known
            .keys()
            .filter(|key| !present.contains_key(*key))
            .cloned()
            .collect();
        for key in gone {
            if let Some((found, _)) = self.known.remove(&key)
                && !quiet
            {
                entries.push(change_entry(now, "resolved", &found));
                events.push(change_event("resolved", &found));
            }
        }
        for entry in entries {
            self.push(entry);
        }
        for payload in events {
            ctx.fire(EVENT, payload);
        }
    }

    fn view_issues(&self, issues: &[Issue]) -> Vec<Value> {
        issues
            .iter()
            .map(|found| {
                let mut value = serde_json::to_value(found).unwrap_or(Value::Null);
                let since = self.known.get(&found.key()).map(|(_, since)| iso(*since));
                value["since"] = json!(since);
                value
            })
            .collect()
    }
}

fn change_entry(now: Timestamp, kind: &'static str, found: &Issue) -> Entry {
    Entry {
        at: now,
        kind,
        category: found.category,
        severity: Some(found.severity),
        zone: found.zone.clone(),
        entity_id: found.entity_id.clone(),
        code: Some(found.code.clone()),
        data: json!({"purpose": found.purpose, "message": found.message, "details": found.data}),
    }
}

fn change_event(change: &str, found: &Issue) -> Attributes {
    attributes(json!({
        "change": change,
        "severity": found.severity.as_str(),
        "code": found.code,
        "zone": found.zone,
        "entity_id": found.entity_id,
        "purpose": found.purpose,
    }))
}

fn label(status: &str) -> &'static str {
    match status {
        "ok" => "ok",
        "warning" => "avertissement",
        _ => "erreur",
    }
}

impl Extension for Diagnostics {
    fn name(&self) -> &'static str {
        "diagnostics"
    }

    fn observe(&mut self, ctx: &mut ObserveCtx<'_>, observation: &Observation<'_>) {
        match observation {
            Observation::Started => self.started = Some(ctx.now),
            Observation::Delivery { zone, status } => {
                let previous = self.deliveries.insert((*zone).to_owned(), *status);
                if previous != Some(*status) {
                    self.push(Entry {
                        at: ctx.now,
                        kind: "delivery",
                        category: "delivery",
                        severity: None,
                        zone: Some((*zone).to_owned()),
                        entity_id: None,
                        code: None,
                        data: json!({"status": status.as_str()}),
                    });
                }
            }
            Observation::Applied {
                zone,
                intent,
                source,
            } => self.push(applied_entry(ctx.now, zone, intent, source)),
            Observation::Tick | Observation::StateChanged { .. } => {}
        }
        // Une zone retirée n'a plus d'état d'envoi.
        let document = &ctx.document;
        self.deliveries
            .retain(|zone, _| document.zones.contains_key(zone));
        self.refresh(ctx);
    }

    fn services(&self) -> &'static [ServiceSpec] {
        SERVICES
    }

    fn service(
        &mut self,
        _ctx: &mut ObserveCtx<'_>,
        name: &str,
        _zone: Option<&str>,
        _data: &Attributes,
    ) -> Result<(), String> {
        if name == CLEAR_HISTORY {
            self.history.clear();
            Ok(())
        } else {
            Err(format!("service climat.{name} inconnu"))
        }
    }

    fn entities(&self, ctx: &Ctx<'_>) -> Vec<EntityState> {
        let found = detect(ctx, &self.deliveries);
        let status = issues::status(&found);
        let count = |severity| found.iter().filter(|i| i.severity == severity).count();
        let (errors, warnings) = (count(Severity::Error), count(Severity::Warning));
        let mut codes: Vec<&str> = found.iter().map(|i| i.code.as_str()).collect();
        codes.sort_unstable();
        codes.dedup();
        let zones = ctx.document.zones.values().filter(|z| z.enabled).count();
        let bad_zones = found
            .iter()
            .filter_map(|i| i.zone.as_deref())
            .collect::<std::collections::BTreeSet<_>>();
        let attributes = attributes(json!({
            "friendly_name": "Diagnostic du chauffage",
            "icon": "mdi:stethoscope",
            "status": status,
            "scheduler_mode": ctx.document.global.mode,
            "units_ok": zones.saturating_sub(bad_zones.len()),
            "units_warning": zones_with(&found, Severity::Warning),
            "units_error": zones_with(&found, Severity::Error),
            "issue_count": found.len(),
            "warning_count": warnings,
            "error_count": errors,
            "issue_codes": codes,
            "issues": self.view_issues(&found).into_iter().take(20).collect::<Vec<_>>(),
        }));
        EntityId::new(ENTITY)
            .map(|entity_id| {
                vec![EntityState {
                    entity_id,
                    state: label(status).to_owned(),
                    attributes,
                }]
            })
            .unwrap_or_default()
    }

    fn view(&self, ctx: &Ctx<'_>) -> Value {
        let found = detect(ctx, &self.deliveries);
        let status = issues::status(&found);
        let mut zones = Map::new();
        for (zone, z) in &ctx.document.zones {
            let own: Vec<&Issue> = found
                .iter()
                .filter(|i| i.zone.as_deref() == Some(zone))
                .collect();
            let devices: Vec<Value> = ctx
                .document
                .targets(zone)
                .iter()
                .map(|target| {
                    let state = ctx.states.state(target);
                    let caps = Capabilities::of(state.as_deref());
                    json!({
                        "entity_id": target,
                        "state": state.as_ref().map(|s| s.state().to_owned()),
                        "capabilities": caps.to_json(),
                    })
                })
                .collect();
            zones.insert(
                zone.clone(),
                json!({
                    "status": issues::status(&own.iter().map(|i| (*i).clone()).collect::<Vec<_>>()),
                    "enabled": z.enabled,
                    "observe_only": z.observe_only,
                    "issue_codes": own.iter().map(|i| i.code.clone()).collect::<Vec<_>>(),
                    "delivery": self.deliveries.get(zone).map(|s| s.as_str()),
                    "devices": devices,
                    "comfort_enabled": z.comfort.enabled,
                }),
            );
        }
        json!({
            "status": status,
            "label": label(status),
            "error_count": found.iter().filter(|i| i.severity == Severity::Error).count(),
            "warning_count": found.iter().filter(|i| i.severity == Severity::Warning).count(),
            "issues": self.view_issues(&found),
            "zones": zones,
            "history": self.history.iter().map(Entry::to_json).collect::<Vec<_>>(),
            "history_limit": HISTORY_LIMIT,
        })
    }
}

fn zones_with(found: &[Issue], severity: Severity) -> usize {
    found
        .iter()
        .filter(|i| i.severity == severity)
        .filter_map(|i| i.zone.as_deref())
        .collect::<std::collections::BTreeSet<_>>()
        .len()
}

fn applied_entry(now: Timestamp, zone: &str, intent: &Intent, source: &str) -> Entry {
    Entry {
        at: now,
        kind: "applied",
        category: "control",
        severity: None,
        zone: Some(zone.to_owned()),
        entity_id: None,
        code: None,
        data: json!({"label": intent.label(), "source": source}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(n: usize) -> Entry {
        Entry {
            at: Timestamp::UNIX_EPOCH,
            kind: "delivery",
            category: "delivery",
            severity: None,
            zone: None,
            entity_id: None,
            code: None,
            data: json!({"n": n}),
        }
    }

    #[test]
    fn the_history_keeps_the_hundred_latest_most_recent_first() {
        let mut diagnostics = Diagnostics::default();
        for n in 0..130 {
            diagnostics.push(entry(n));
        }
        assert_eq!(diagnostics.history.len(), HISTORY_LIMIT);
        assert_eq!(diagnostics.history.front().unwrap().data["n"], 129);
        assert_eq!(diagnostics.history.back().unwrap().data["n"], 30);
    }

    #[test]
    fn the_startup_grace_is_two_minutes() {
        let mut diagnostics = Diagnostics::default();
        let start = Timestamp::UNIX_EPOCH;
        assert!(!diagnostics.quiet(start), "sans démarrage, rien n'est tu");
        diagnostics.started = Some(start);
        assert!(diagnostics.quiet(start.checked_add(SignedDuration::from_secs(119)).unwrap()));
        assert!(!diagnostics.quiet(start.checked_add(SignedDuration::from_secs(120)).unwrap()));
    }
}
