//! Absence et retour prévu (spécification §6).
//!
//! L'absence n'est **pas** une couche de la résolution : partir sélectionne
//! le **Mode d'absence** (une base de profils), revenir le **Mode de
//! retour**. Le retour prévu ajoute une **préparation** : chaque zone
//! reçoit, en avance, la consigne qu'elle aura à l'arrivée (rang 3, par
//! [`Extension::return_target`]), avec l'avance du préchauffage
//! ([`crate::preheat::predict_for`], sans règle du prédécesseur).
//!
//! # Cycle de vie d'un épisode
//!
//! ```text
//! (aucun) ──départ confirmé (heure habituelle du jour)──▶ away ──arrivée──▶ fulfilled
//!    │                                                     ▲
//!    └─start_planned_return──▶ armed ──absence confirmée───┘
//!                                │
//!                                └─heure d'arrivée sans départ──▶ cancelled
//! away / armed ──cancel_planned_return──▶ cancelled (ou skipped)
//! ```
//!
//! - **Présence** : `on` / `home` présent ; `off` / `not_home` absent ;
//!   `zone.home` : un nombre > 0 ; `person.*` / `device_tracker.*` dans une
//!   autre zone (`Travail`) : absent ; le reste : inconnu. Un présent suffit ;
//!   tous absents → absent ; sinon inconnu (bloque la confirmation).
//! - **Confirmation d'absence** : l'absence doit tenir `absence_delay_minutes`
//!   (en mémoire : repart de zéro au redémarrage).
//! - **Verrou** : un épisode terminé bloque les départs automatiques jusqu'à
//!   une présence, qui l'efface.
//! - **Annulations implicites** : une sélection explicite de Mode ou de
//!   profil (faite par quelqu'un d'autre que le retour prévu) annule
//!   l'épisode, sans restauration ; changer les réglages aussi
//!   (`configuration_changed`).
//!
//! Le rang 0 de Velair (« bascule de départ en cours ») n'a pas d'équivalent
//! ici : le départ change la sélection dans le même calcul, sans état
//! intermédiaire.

use std::collections::BTreeMap;

use ha_core::{Attributes, EntityId};
use jiff::civil::Date;
use jiff::{SignedDuration, Timestamp};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::extension::{
    Ctx, EntityState, Extension, Observation, ObserveCtx, Problem, ServiceKind, ServiceSpec, States,
};
use crate::model::{Document, GlobalMode, Intent};
use crate::preheat;
use crate::resolve::{self, Plan};
use crate::room;
use crate::time::{Hm, local_instant, parse_weekday, ts, weekday_key};

/// L'entité d'état du retour prévu.
pub const ENTITY: &str = "sensor.climat_retour";
/// « Le planning par défaut » comme Mode d'absence ou de retour.
pub const DEFAULT_MODE: &str = "default";

// ---------------------------------------------------------------------------
// Réglages
// ---------------------------------------------------------------------------

/// Réglages de l'absence et du retour prévu (`Document::planned_return`).
///
/// ```json
/// {"enabled": true, "occupancy_entity_ids": ["person.a", "person.b"],
///  "away_mode_id": "absence", "destination_mode_id": "default",
///  "absence_delay_minutes": 10,
///  "weekly": {"monday": "17:30", "tuesday": "17:30", "saturday": null}}
/// ```
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Settings {
    /// Départs automatiques sur absence (et attente de confirmation d'un
    /// retour ponctuel).
    pub enabled: bool,
    /// Les sources de présence : `person.*`, `device_tracker.*`,
    /// `binary_sensor.*`, `input_boolean.*`, `group.*`, `zone.home`.
    pub occupancy_entity_ids: Vec<String>,
    /// Le Mode d'absence (`default` ou la clé d'un Mode).
    pub away_mode_id: String,
    /// Le Mode de retour.
    pub destination_mode_id: String,
    /// 0 à 1440.
    pub absence_delay_minutes: u32,
    /// Jour → heure de retour habituelle (`HH:MM`) ou `null`.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub weekly: BTreeMap<String, Option<Hm>>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            occupancy_entity_ids: Vec::new(),
            away_mode_id: DEFAULT_MODE.into(),
            destination_mode_id: DEFAULT_MODE.into(),
            absence_delay_minutes: 10,
            weekly: BTreeMap::new(),
        }
    }
}

const PRESENCE_DOMAINS: [&str; 6] = [
    "person",
    "device_tracker",
    "binary_sensor",
    "input_boolean",
    "group",
    "zone",
];

impl Settings {
    pub fn validate(&self) -> Result<(), String> {
        if self.enabled && self.occupancy_entity_ids.is_empty() {
            return Err("au moins une source de présence".into());
        }
        for entity in &self.occupancy_entity_ids {
            let id = EntityId::new(entity).map_err(|_| format!("entité invalide « {entity} »"))?;
            let domain = id.as_str().split('.').next().unwrap_or("");
            if !PRESENCE_DOMAINS.contains(&domain) || (domain == "zone" && entity != "zone.home") {
                return Err(format!("« {entity} » ne dit pas une présence"));
            }
        }
        if self.absence_delay_minutes > 1440 {
            return Err("délai d'absence hors bornes (0 à 1440 minutes)".into());
        }
        for key in self.weekly.keys() {
            parse_weekday(key).ok_or_else(|| format!("jour inconnu « {key} »"))?;
        }
        for mode in [&self.away_mode_id, &self.destination_mode_id] {
            if mode.trim().is_empty() {
                return Err("Mode vide".into());
            }
        }
        Ok(())
    }

    /// Les Modes cités existent.
    fn check_modes(&self, document: &Document) -> Result<(), String> {
        for mode in [&self.away_mode_id, &self.destination_mode_id] {
            if mode != DEFAULT_MODE && document.mode(mode).is_none() {
                return Err(format!("Mode inconnu « {mode} »"));
            }
        }
        Ok(())
    }

    fn sources(&self) -> &[String] {
        if self.enabled {
            &self.occupancy_entity_ids
        } else {
            &[]
        }
    }
}

// ---------------------------------------------------------------------------
// Épisode
// ---------------------------------------------------------------------------

/// L'état d'un épisode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EpisodeState {
    /// Retour ponctuel en attente du départ.
    Armed,
    /// Absents : Mode d'absence appliqué.
    Away,
    Fulfilled,
    Cancelled,
    Skipped,
}

impl EpisodeState {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Armed => "armed",
            Self::Away => "away",
            Self::Fulfilled => "fulfilled",
            Self::Cancelled => "cancelled",
            Self::Skipped => "skipped",
        }
    }

    #[must_use]
    pub fn is_active(self) -> bool {
        matches!(self, Self::Armed | Self::Away)
    }
}

/// D'où vient l'épisode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EpisodeOrigin {
    /// Départ détecté, heure de retour habituelle.
    Automatic,
    /// `start_planned_return`, ou heure ajustée.
    Manual,
}

/// Une sélection (base de profils et exceptions), pour la restaurer.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Selection {
    pub base_profile_ids: Vec<String>,
    pub base_mode_id: Option<String>,
    pub zone_profile_overrides: BTreeMap<String, Option<String>>,
}

impl Selection {
    fn of(document: &Document) -> Self {
        Self {
            base_profile_ids: document.global.base_profile_ids.clone(),
            base_mode_id: document.global.base_mode_id.clone(),
            zone_profile_overrides: document.global.zone_profile_overrides.clone(),
        }
    }

    fn apply(&self, document: &mut Document) {
        document
            .global
            .base_profile_ids
            .clone_from(&self.base_profile_ids);
        document.global.base_mode_id.clone_from(&self.base_mode_id);
        document
            .global
            .zone_profile_overrides
            .clone_from(&self.zone_profile_overrides);
    }

    /// La sélection d'un Mode (`default` : aucun profil).
    fn of_mode(document: &Document, mode: &str) -> Result<Self, String> {
        if mode == DEFAULT_MODE {
            return Ok(Self::default());
        }
        let found = document
            .mode(mode)
            .ok_or_else(|| format!("Mode inconnu « {mode} »"))?;
        Ok(Self {
            base_profile_ids: found.profile_ids.clone(),
            base_mode_id: Some(found.key.clone()),
            zone_profile_overrides: BTreeMap::new(),
        })
    }

    /// Tous les profils cités existent encore.
    fn restorable(&self, document: &Document) -> bool {
        self.base_profile_ids
            .iter()
            .chain(self.zone_profile_overrides.values().flatten())
            .all(|p| document.profile(p).is_some())
    }
}

/// L'épisode d'absence (`Document::planned_return_episode`) ; `state: null`
/// = aucun.
///
/// ```json
/// {"state": "away", "origin": "manual", "started_at": "…", "return_at": "…",
///  "departure_at": "…", "away_mode_id": "absence", "destination_mode_id": "default",
///  "preparing_entities": ["climate.salon"], "previous_selection": {…},
///  "expected_selection": {…}, "awaiting_departure_confirmation": false,
///  "ended_at": null, "reason": null}
/// ```
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Episode {
    pub state: Option<EpisodeState>,
    pub origin: Option<EpisodeOrigin>,
    #[serde(with = "ts::option", skip_serializing_if = "Option::is_none")]
    pub started_at: Option<Timestamp>,
    #[serde(with = "ts::option", skip_serializing_if = "Option::is_none")]
    pub return_at: Option<Timestamp>,
    #[serde(with = "ts::option", skip_serializing_if = "Option::is_none")]
    pub departure_at: Option<Timestamp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub away_mode_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination_mode_id: Option<String>,
    /// Les zones en préparation (verrouillées jusqu'à l'arrivée).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub preparing_entities: Vec<String>,
    /// La sélection d'avant le départ (restaurée par une annulation).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_selection: Option<Selection>,
    /// La sélection posée par l'épisode : si elle change, quelqu'un a
    /// choisi un Mode et l'épisode s'annule.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_selection: Option<Selection>,
    pub awaiting_departure_confirmation: bool,
    #[serde(with = "ts::option", skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<Timestamp>,
    /// La raison de la fin.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl Episode {
    pub fn validate(&self) -> Result<(), String> {
        if self.state.is_some_and(EpisodeState::is_active) && self.started_at.is_none() {
            return Err("épisode sans début".into());
        }
        Ok(())
    }

    fn active(&self) -> bool {
        self.state.is_some_and(EpisodeState::is_active)
    }

    fn terminal(&self) -> bool {
        self.state.is_some_and(|s| !s.is_active())
    }
}

// ---------------------------------------------------------------------------
// Présence
// ---------------------------------------------------------------------------

/// La présence d'une source, ou de la maison.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Presence {
    Present,
    Absent,
    Unknown,
}

impl Presence {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Present => "present",
            Self::Absent => "absent",
            Self::Unknown => "unknown",
        }
    }
}

/// La présence dite par une source.
#[must_use]
pub fn presence_of(entity: &str, state: Option<&str>) -> Presence {
    let Some(state) = state else {
        return Presence::Unknown;
    };
    if entity.starts_with("zone.") {
        return match state.trim().parse::<f64>() {
            Ok(n) if n > 0.0 => Presence::Present,
            Ok(_) => Presence::Absent,
            Err(_) => Presence::Unknown,
        };
    }
    match state {
        "on" | "home" => Presence::Present,
        "off" | "not_home" => Presence::Absent,
        "unknown" | "unavailable" | "" => Presence::Unknown,
        // Une personne dans une autre zone (« Travail ») n'est pas là.
        _ if entity.starts_with("person.") || entity.starts_with("device_tracker.") => {
            Presence::Absent
        }
        _ => Presence::Unknown,
    }
}

/// L'agrégat : un présent suffit ; tous absents → absent ; sinon inconnu.
#[must_use]
pub fn aggregate(values: &[Presence]) -> Presence {
    if values.contains(&Presence::Present) {
        Presence::Present
    } else if !values.is_empty() && values.iter().all(|p| *p == Presence::Absent) {
        Presence::Absent
    } else {
        Presence::Unknown
    }
}

fn presences(settings: &Settings, states: &dyn States) -> Vec<(String, Presence)> {
    settings
        .sources()
        .iter()
        .map(|e| {
            let state = states.state(e);
            (
                e.clone(),
                presence_of(e, state.as_deref().map(ha_core::State::state)),
            )
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Préparation (pur)
// ---------------------------------------------------------------------------

/// L'intention d'arrivée d'une zone : le bloc du planning du Mode de retour
/// à l'heure d'arrivée (continuité hebdomadaire comprise).
#[must_use]
pub fn arrival_intent(ctx: &Ctx<'_>, zone: &str, mode: &str, at: Timestamp) -> Option<Intent> {
    let selection = Selection::of_mode(ctx.document, mode).ok()?;
    let mut document = ctx.document.clone();
    selection.apply(&mut document);
    match resolve::plan(&document, zone).ok()? {
        Plan::Week(week) => resolve::project(zone, &week, ctx.tz, at)
            .current
            .map(|o| o.intent),
        Plan::Pause(_) => None,
    }
}

/// Une ligne de préparation (vue).
#[derive(Debug, Clone, PartialEq)]
struct Row {
    /// `adaptive`, `arrival_only` ou `none`.
    preparation: &'static str,
    /// `configured`, `pending`, `preparing`, `reached`, `suspended`,
    /// `unavailable`.
    state: &'static str,
    reason: Option<&'static str>,
    intent: Option<Intent>,
    start: Option<Timestamp>,
    lead_minutes: Option<i64>,
    direction: Option<&'static str>,
    target_temperature: Option<f64>,
    current_temperature: Option<f64>,
}

impl Row {
    fn json(&self, zone: &str) -> Value {
        json!({
            "zone": zone,
            "preparation": self.preparation,
            "state": self.state,
            "reason": self.reason,
            "arrival_intent": self.intent,
            "start": self.start.map(|t| t.to_string()),
            "lead_minutes": self.lead_minutes,
            "direction": self.direction,
            "target_temperature": self.target_temperature,
            "current_temperature": self.current_temperature,
        })
    }
}

/// Ce qui empêche la préparation d'une zone de s'appliquer.
fn suspended(document: &Document, zone: &str) -> Option<&'static str> {
    let z = document.zones.get(zone)?;
    if document.global.mode != GlobalMode::Auto {
        return Some("scheduler_not_auto");
    }
    if !z.enabled {
        return Some("zone_disabled");
    }
    if z.manual().is_some() {
        return Some("manual_adjustment");
    }
    if z.pause_action().is_some() {
        return Some("paused");
    }
    if z.boost.is_some() {
        return Some("boost");
    }
    None
}

/// La préparation d'une zone pour l'épisode en cours.
fn row(ctx: &Ctx<'_>, zone: &str, episode: &Episode) -> Row {
    let mut row = Row {
        preparation: "none",
        state: "configured",
        reason: None,
        intent: None,
        start: None,
        lead_minutes: None,
        direction: None,
        target_temperature: None,
        current_temperature: None,
    };
    let (Some(return_at), Some(mode)) = (episode.return_at, episode.destination_mode_id.as_deref())
    else {
        return row;
    };
    let Some(intent) = arrival_intent(ctx, zone, mode, return_at) else {
        return row;
    };
    row.intent = Some(intent.clone());
    let preheat_enabled = ctx
        .document
        .zones
        .get(zone)
        .is_some_and(|z| z.preheat.enabled);
    let prediction = preheat::predict_for(ctx, zone, &intent);
    match &prediction {
        Ok((aim, p, current, ..)) => {
            row.direction = Some(aim.direction.as_str());
            row.target_temperature = Some(aim.target);
            row.current_temperature = Some(*current);
            row.preparation = if preheat_enabled {
                "adaptive"
            } else {
                "arrival_only"
            };
            if preheat_enabled && let Some(lead) = p.lead_minutes {
                row.lead_minutes = Some(lead);
                row.start = return_at.checked_sub(SignedDuration::from_mins(lead)).ok();
            }
        }
        Err(no) => {
            row.preparation = if no.reason == "delta_too_small" && preheat_enabled {
                "adaptive"
            } else {
                "arrival_only"
            };
            row.reason = Some(no.reason);
            row.current_temperature =
                room::reference_temperature(ctx.document, ctx.states, zone).value;
        }
    }
    if episode.state != Some(EpisodeState::Away) {
        return row;
    }
    let preparing = episode.preparing_entities.iter().any(|z| z == zone);
    row.state = if let Some(reason) = suspended(ctx.document, zone) {
        row.reason = Some(reason);
        "suspended"
    } else if matches!(prediction, Err(ref no) if no.reason == "temperature_unavailable") {
        "unavailable"
    } else if matches!(prediction, Err(ref no) if no.reason == "delta_too_small") {
        "reached"
    } else if preparing {
        "preparing"
    } else {
        "pending"
    };
    row
}

// ---------------------------------------------------------------------------
// L'extension
// ---------------------------------------------------------------------------

/// L'extension d'absence et de retour prévu.
#[derive(Debug, Default)]
pub struct PlannedReturn {
    /// Quand l'absence sera confirmée (mémoire).
    confirm_at: Option<Timestamp>,
    /// Dernière erreur (Mode introuvable…), pour le statut `error`.
    error: Option<String>,
}

const SERVICES: &[ServiceSpec] = &[
    ServiceSpec {
        name: "start_planned_return",
        kind: ServiceKind::Daily,
    },
    ServiceSpec {
        name: "cancel_planned_return",
        kind: ServiceKind::Daily,
    },
    ServiceSpec {
        name: "set_planned_return_settings",
        kind: ServiceKind::Edit,
    },
];

fn to_attributes(value: Value) -> Attributes {
    match value {
        Value::Object(map) => map,
        _ => Attributes::new(),
    }
}

fn iso(value: Option<Timestamp>) -> Value {
    value.map_or(Value::Null, |t| json!(t.to_string()))
}

/// Émet `planned_return_changed`.
fn changed_event(ctx: &mut ObserveCtx<'_>, transition: &str, extra: Value) {
    let episode = &ctx.document.planned_return_episode;
    let mut data = json!({
        "transition": transition,
        "state": episode.state.map(EpisodeState::as_str),
        "origin": episode.origin,
        "return_at": iso(episode.return_at),
        "away_mode_id": episode.away_mode_id,
        "destination_mode_id": episode.destination_mode_id,
    });
    if let (Value::Object(map), Value::Object(more)) = (&mut data, extra) {
        map.extend(more);
    }
    ctx.fire("planned_return_changed", to_attributes(data));
}

/// Pose une sélection et émet `selection_changed`.
fn select(ctx: &mut ObserveCtx<'_>, selection: &Selection) {
    let before = Selection::of(ctx.document);
    if before == *selection {
        return;
    }
    selection.apply(ctx.document);
    ctx.fire(
        "selection_changed",
        to_attributes(json!({"selection": selection, "previous_selection": before,
            "source": "planned_return"})),
    );
    if before.base_profile_ids != selection.base_profile_ids {
        ctx.fire(
            "profile_changed",
            to_attributes(json!({"profile_ids": selection.base_profile_ids,
                "previous_profile_ids": before.base_profile_ids, "source": "planned_return"})),
        );
    }
}

impl PlannedReturn {
    /// Applique le Mode d'absence : l'épisode passe `away`.
    fn depart(&mut self, ctx: &mut ObserveCtx<'_>) {
        let mode = ctx
            .document
            .planned_return_episode
            .away_mode_id
            .clone()
            .unwrap_or_else(|| DEFAULT_MODE.into());
        let selection = match Selection::of_mode(ctx.document, &mode) {
            Ok(selection) => selection,
            Err(error) => {
                self.error = Some(error.clone());
                changed_event(ctx, "error", json!({"error": error}));
                return;
            }
        };
        let previous = Selection::of(ctx.document);
        select(ctx, &selection);
        let now = ctx.now;
        let episode = &mut ctx.document.planned_return_episode;
        if episode.previous_selection.is_none() {
            episode.previous_selection = Some(previous);
        }
        episode.state = Some(EpisodeState::Away);
        episode.departure_at = Some(now);
        episode.expected_selection = Some(selection);
        self.error = None;
        ctx.changed();
        changed_event(ctx, "departed", Value::Null);
    }

    /// Fin d'un épisode (terminal) ; `restore` : remettre la sélection
    /// d'avant le départ.
    fn end(ctx: &mut ObserveCtx<'_>, state: EpisodeState, reason: &str, restore: bool) {
        let episode = ctx.document.planned_return_episode.clone();
        let mut extra = json!({"reason": reason});
        if restore && episode.state == Some(EpisodeState::Away) {
            match episode.previous_selection.as_ref() {
                Some(previous) if previous.restorable(ctx.document) => select(ctx, previous),
                _ => extra["error"] = json!("restoration_unavailable"),
            }
        }
        let now = ctx.now;
        let e = &mut ctx.document.planned_return_episode;
        e.state = Some(state);
        e.ended_at = Some(now);
        e.reason = Some(reason.to_owned());
        e.preparing_entities.clear();
        e.awaiting_departure_confirmation = false;
        e.expected_selection = None;
        ctx.changed();
        let transition = match state {
            EpisodeState::Fulfilled => "fulfilled",
            EpisodeState::Skipped => "skipped",
            _ => "cancelled",
        };
        changed_event(ctx, transition, extra);
    }

    /// L'arrivée : Mode de retour, épisode `fulfilled`.
    fn arrive(&mut self, ctx: &mut ObserveCtx<'_>, reason: &str) {
        let mode = ctx
            .document
            .planned_return_episode
            .destination_mode_id
            .clone()
            .unwrap_or_else(|| DEFAULT_MODE.into());
        match Selection::of_mode(ctx.document, &mode) {
            Ok(selection) => select(ctx, &selection),
            Err(error) => {
                self.error = Some(error.clone());
                changed_event(ctx, "error", json!({"error": error}));
            }
        }
        Self::end(ctx, EpisodeState::Fulfilled, reason, false);
    }

    /// Le cycle de vie (§6.4), à chaque réveil ou changement.
    fn step(&mut self, ctx: &mut ObserveCtx<'_>) {
        let settings = ctx.document.planned_return.clone();
        let now = ctx.now;
        let list = presences(&settings, ctx.states);
        let values: Vec<Presence> = list.iter().map(|(_, p)| *p).collect();
        let presence = aggregate(&values);
        let episode = ctx.document.planned_return_episode.clone();

        // Une sélection posée par quelqu'un d'autre annule l'épisode.
        if episode.active()
            && let Some(expected) = &episode.expected_selection
            && *expected != Selection::of(ctx.document)
        {
            Self::end(ctx, EpisodeState::Cancelled, "selection_changed", false);
            return;
        }
        // Un épisode terminé se lève à la première présence.
        if episode.terminal() {
            if presence == Presence::Present {
                ctx.document.planned_return_episode = Episode::default();
                ctx.changed();
            }
            self.confirm_at = None;
            return;
        }
        // Armé, mais personne n'est parti avant l'heure d'arrivée.
        if episode.state == Some(EpisodeState::Armed) && episode.return_at.is_some_and(|r| now >= r)
        {
            Self::end(
                ctx,
                EpisodeState::Cancelled,
                "absence_not_confirmed_before_arrival",
                false,
            );
            return;
        }
        // Arrivée.
        if episode.state == Some(EpisodeState::Away) {
            if episode.return_at.is_some_and(|r| now >= r) {
                self.arrive(ctx, "return_time");
                return;
            }
            if presence == Presence::Present && !episode.awaiting_departure_confirmation {
                self.arrive(ctx, "presence");
                return;
            }
        }
        // Confirmation d'absence.
        let can_depart = episode.awaiting_departure_confirmation
            || (episode.state.is_none()
                && settings.enabled
                && ctx.document.global.mode == GlobalMode::Auto);
        if presence == Presence::Absent && can_depart {
            let delay = SignedDuration::from_mins(i64::from(settings.absence_delay_minutes));
            let confirm_at = if let Some(at) = self.confirm_at {
                at
            } else {
                let at = now.checked_add(delay).unwrap_or(now);
                self.confirm_at = Some(at);
                changed_event(
                    ctx,
                    "confirmation_started",
                    json!({"confirm_at": at.to_string()}),
                );
                at
            };
            if now >= confirm_at {
                self.confirm_at = None;
                self.confirmed(ctx, &settings);
            }
        } else if self.confirm_at.take().is_some() {
            changed_event(
                ctx,
                "confirmation_reset",
                json!({"presence": presence.as_str()}),
            );
        }
        if ctx.document.planned_return_episode.state == Some(EpisodeState::Away) {
            Self::prepare(ctx);
        }
    }

    /// L'absence est confirmée.
    fn confirmed(&mut self, ctx: &mut ObserveCtx<'_>, settings: &Settings) {
        let episode = ctx.document.planned_return_episode.clone();
        match episode.state {
            Some(EpisodeState::Armed) => {
                ctx.document
                    .planned_return_episode
                    .awaiting_departure_confirmation = false;
                changed_event(ctx, "absence_confirmed", Value::Null);
                self.depart(ctx);
            }
            Some(EpisodeState::Away) => {
                ctx.document
                    .planned_return_episode
                    .awaiting_departure_confirmation = false;
                ctx.changed();
                changed_event(ctx, "absence_confirmed", Value::Null);
            }
            None => {
                // Départ habituel : l'heure de retour du jour de la confirmation.
                let today = ctx.now.to_zoned_datetime(ctx.tz.clone()).date();
                let return_at = weekly_return(settings, ctx.tz, today).filter(|t| *t > ctx.now);
                ctx.document.planned_return_episode = Episode {
                    state: Some(EpisodeState::Away),
                    origin: Some(EpisodeOrigin::Automatic),
                    started_at: Some(ctx.now),
                    return_at,
                    away_mode_id: Some(settings.away_mode_id.clone()),
                    destination_mode_id: Some(settings.destination_mode_id.clone()),
                    ..Episode::default()
                };
                changed_event(ctx, "absence_confirmed", Value::Null);
                self.depart(ctx);
            }
            _ => {}
        }
    }

    /// Verrouille les zones dont la préparation doit commencer.
    fn prepare(ctx: &mut ObserveCtx<'_>) {
        let episode = ctx.document.planned_return_episode.clone();
        if episode.return_at.is_none() {
            return;
        }
        let zones: Vec<String> = ctx.document.zones.keys().cloned().collect();
        for zone in zones {
            if episode.preparing_entities.contains(&zone) {
                continue;
            }
            let read = ctx.read();
            let r = row(&read, &zone, &episode);
            if r.state != "pending" || r.preparation != "adaptive" {
                continue;
            }
            let Some(start) = r.start.filter(|s| *s <= read.now) else {
                continue;
            };
            ctx.document
                .planned_return_episode
                .preparing_entities
                .push(zone.clone());
            // Pas de renvoi forcé : la résolution change (rang 3), le
            // moteur envoie avec la source `planned_return`.
            ctx.changed();
            changed_event(
                ctx,
                "preparation_started",
                json!({"zone": zone, "start": start.to_string(), "lead_minutes": r.lead_minutes,
                       "arrival_intent": r.intent}),
            );
        }
    }

    fn status(&self, ctx: &Ctx<'_>) -> &'static str {
        let episode = &ctx.document.planned_return_episode;
        if self.error.is_some() {
            return "error";
        }
        if self.confirm_at.is_some() && episode.state.is_none_or(|s| s == EpisodeState::Armed) {
            return "confirming_absence";
        }
        match episode.state {
            Some(EpisodeState::Away) if !episode.preparing_entities.is_empty() => "preparing",
            Some(EpisodeState::Away) => "away",
            Some(EpisodeState::Armed) => "armed",
            Some(state) => state.as_str(),
            None if !ctx.document.planned_return.enabled => "disabled",
            None => "idle",
        }
    }

    fn start(&mut self, ctx: &mut ObserveCtx<'_>, data: &Attributes) -> Result<(), String> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Start {
            return_date: String,
            return_time: Hm,
            #[serde(default)]
            apply_away_now: bool,
            #[serde(default, rename = "expected_revision")]
            _revision: Option<i64>,
        }
        let Start {
            return_date,
            return_time,
            apply_away_now,
            ..
        } = serde_json::from_value(Value::Object(data.clone()))
            .map_err(|error| format!("données invalides : {error}"))?;
        let return_date: Date = return_date
            .parse()
            .map_err(|_| format!("date invalide « {return_date} » (AAAA-MM-JJ)"))?;
        if ctx.document.global.mode != GlobalMode::Auto {
            return Err("le planning est en pause".into());
        }
        let wall = return_time.on(return_date);
        let return_at = ctx
            .tz
            .to_ambiguous_timestamp(wall)
            .unambiguous()
            .ok()
            .or_else(|| {
                // Heure répétée : la première ; heure sautée : refusée.
                let first = local_instant(ctx.tz, wall)?;
                (first.to_zoned_datetime(ctx.tz.clone()).datetime() == wall).then_some(first)
            })
            .ok_or("cette heure n'existe pas (changement d'heure)")?;
        if return_at <= ctx.now {
            return Err("l'arrivée doit être dans le futur".into());
        }
        let settings = ctx.document.planned_return.clone();
        let episode = ctx.document.planned_return_episode.clone();
        if episode.active() {
            // Ajustement de l'heure.
            let e = &mut ctx.document.planned_return_episode;
            e.return_at = Some(return_at);
            e.origin = Some(EpisodeOrigin::Manual);
            e.preparing_entities.clear();
            ctx.changed();
            changed_event(ctx, "arrival_changed", Value::Null);
            if apply_away_now && episode.state == Some(EpisodeState::Armed) {
                self.depart(ctx);
            }
            return Ok(());
        }
        let sources = !settings.sources().is_empty();
        ctx.document.planned_return_episode = Episode {
            state: Some(EpisodeState::Armed),
            origin: Some(EpisodeOrigin::Manual),
            started_at: Some(ctx.now),
            return_at: Some(return_at),
            away_mode_id: Some(settings.away_mode_id.clone()),
            destination_mode_id: Some(settings.destination_mode_id.clone()),
            awaiting_departure_confirmation: sources,
            expected_selection: Some(Selection::of(ctx.document)),
            ..Episode::default()
        };
        self.confirm_at = None;
        ctx.changed();
        changed_event(ctx, "registered", Value::Null);
        if !sources || apply_away_now {
            self.depart(ctx);
        }
        Ok(())
    }
}

/// L'heure de retour habituelle d'un jour.
fn weekly_return(settings: &Settings, tz: &jiff::tz::TimeZone, date: Date) -> Option<Timestamp> {
    let hm = settings
        .weekly
        .get(weekday_key(date.weekday()))
        .copied()
        .flatten()?;
    local_instant(tz, hm.on(date))
}

impl Extension for PlannedReturn {
    fn name(&self) -> &'static str {
        "planned_return"
    }

    fn problems(&self, _ctx: &Ctx<'_>) -> Vec<Problem> {
        self.error
            .iter()
            .map(|error| Problem {
                code: "planned_return_error".into(),
                error: true,
                category: "control",
                zone: None,
                entity_id: None,
                message: format!("Le retour prévu est en erreur ({error})."),
            })
            .collect()
    }

    fn return_target(&self, ctx: &Ctx<'_>, zone: &str) -> Option<Intent> {
        let episode = &ctx.document.planned_return_episode;
        if episode.state != Some(EpisodeState::Away)
            || !episode.preparing_entities.iter().any(|z| z == zone)
        {
            return None;
        }
        // Une zone désactivée (ou reprise en main) après le début de sa
        // préparation n'est plus préparée.
        if suspended(ctx.document, zone).is_some() {
            return None;
        }
        let return_at = episode.return_at.filter(|r| ctx.now < *r)?;
        arrival_intent(
            ctx,
            zone,
            episode
                .destination_mode_id
                .as_deref()
                .unwrap_or(DEFAULT_MODE),
            return_at,
        )
    }

    fn watched(&self, document: &Document) -> Vec<String> {
        document.planned_return.sources().to_vec()
    }

    fn observe(&mut self, ctx: &mut ObserveCtx<'_>, observation: &Observation<'_>) {
        match observation {
            Observation::Started => {
                self.confirm_at = None;
                self.step(ctx);
            }
            Observation::Tick | Observation::StateChanged { .. } => self.step(ctx),
            Observation::Applied { .. }
            | Observation::Delivery { .. }
            | Observation::Problems(_) => {}
        }
    }

    fn next_wake(&self, ctx: &Ctx<'_>) -> Option<Timestamp> {
        let episode = &ctx.document.planned_return_episode;
        let mut instants: Vec<Timestamp> = Vec::new();
        instants.extend(self.confirm_at);
        if episode.active() {
            instants.extend(episode.return_at);
        }
        instants.into_iter().filter(|t| *t > ctx.now).min()
    }

    fn services(&self) -> &'static [ServiceSpec] {
        SERVICES
    }

    fn service(
        &mut self,
        ctx: &mut ObserveCtx<'_>,
        name: &str,
        _zone: Option<&str>,
        data: &Attributes,
    ) -> Result<(), String> {
        match name {
            "start_planned_return" => self.start(ctx, data),
            "cancel_planned_return" => {
                let skip = data.get("skip").and_then(Value::as_bool).unwrap_or(false);
                if let Some(key) = data
                    .keys()
                    .find(|k| !["skip", "expected_revision"].contains(&k.as_str()))
                {
                    return Err(format!("donnée inattendue « {key} »"));
                }
                if !ctx.document.planned_return_episode.active() {
                    return Err("aucun retour prévu en cours".into());
                }
                if skip {
                    Self::end(ctx, EpisodeState::Skipped, "skipped", false);
                } else {
                    Self::end(ctx, EpisodeState::Cancelled, "cancelled", true);
                }
                Ok(())
            }
            "set_planned_return_settings" => {
                let settings: Settings = preheat::merge(&ctx.document.planned_return, data)?;
                settings.validate()?;
                settings.check_modes(ctx.document)?;
                ctx.document.planned_return = settings;
                ctx.changed();
                if ctx.document.planned_return_episode.active() {
                    Self::end(ctx, EpisodeState::Cancelled, "configuration_changed", true);
                }
                self.confirm_at = None;
                self.error = None;
                Ok(())
            }
            _ => Err(format!("service climat.{name} inconnu")),
        }
    }

    fn entities(&self, ctx: &Ctx<'_>) -> Vec<EntityState> {
        let episode = &ctx.document.planned_return_episode;
        let status = self.status(ctx);
        let label = match status {
            "disabled" => "désactivé",
            "confirming_absence" => "confirmation de l'absence",
            "armed" => "en attente du départ",
            "away" => "absents",
            "preparing" => "préparation du retour",
            "fulfilled" => "retour fait",
            "cancelled" => "annulé",
            "skipped" => "ignoré",
            "error" => "erreur",
            _ => "inactif",
        };
        let attributes = to_attributes(json!({
            "status": status,
            "state": episode.state.map(EpisodeState::as_str),
            "return_at": iso(episode.return_at),
            "departure_at": iso(episode.departure_at),
            "preparing_entities": episode.preparing_entities,
            "confirm_at": iso(self.confirm_at),
            "friendly_name": "Retour prévu",
        }));
        let mut attributes = attributes;
        attributes.retain(|_, v| !v.is_null());
        EntityId::new(ENTITY)
            .ok()
            .map(|entity_id| EntityState {
                entity_id,
                state: label.to_owned(),
                attributes,
            })
            .into_iter()
            .collect()
    }

    fn view(&self, ctx: &Ctx<'_>) -> Value {
        let settings = &ctx.document.planned_return;
        let episode = &ctx.document.planned_return_episode;
        let list = presences(settings, ctx.states);
        let values: Vec<Presence> = list.iter().map(|(_, p)| *p).collect();
        let sources: serde_json::Map<String, Value> = list
            .iter()
            .map(|(e, p)| (e.clone(), json!(p.as_str())))
            .collect();
        let preparation: Vec<Value> = if episode.active() {
            ctx.document
                .zones
                .keys()
                .map(|zone| row(ctx, zone, episode).json(zone))
                .collect()
        } else {
            Vec::new()
        };
        let today = ctx.now.to_zoned_datetime(ctx.tz.clone()).date();
        json!({
            "status": self.status(ctx),
            "error": self.error,
            "settings": settings,
            "episode": episode,
            "presence": {"aggregate": aggregate(&values).as_str(), "sources": sources},
            "confirm_at": iso(self.confirm_at),
            "weekly_return_today": iso(weekly_return(settings, ctx.tz, today)),
            "preparation": preparation,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presence_values() {
        assert_eq!(presence_of("person.a", Some("home")), Presence::Present);
        assert_eq!(presence_of("person.a", Some("not_home")), Presence::Absent);
        assert_eq!(presence_of("person.a", Some("Travail")), Presence::Absent);
        assert_eq!(
            presence_of("person.a", Some("unavailable")),
            Presence::Unknown
        );
        assert_eq!(
            presence_of("binary_sensor.p", Some("on")),
            Presence::Present
        );
        assert_eq!(
            presence_of("input_boolean.p", Some("bizarre")),
            Presence::Unknown
        );
        assert_eq!(presence_of("zone.home", Some("2")), Presence::Present);
        assert_eq!(presence_of("zone.home", Some("0")), Presence::Absent);
        assert_eq!(presence_of("person.a", None), Presence::Unknown);
    }

    #[test]
    fn one_present_is_enough_all_absent_is_absent() {
        use Presence::{Absent, Present, Unknown};
        assert_eq!(aggregate(&[Absent, Present, Unknown]), Present);
        assert_eq!(aggregate(&[Absent, Absent]), Absent);
        assert_eq!(aggregate(&[Absent, Unknown]), Unknown);
        assert_eq!(aggregate(&[]), Unknown);
    }

    #[test]
    fn settings_are_checked() {
        let mut settings = Settings::default();
        assert!(settings.validate().is_ok());
        settings.enabled = true;
        assert!(settings.validate().is_err());
        settings.occupancy_entity_ids = vec!["person.a".into()];
        assert!(settings.validate().is_ok());
        settings.occupancy_entity_ids = vec!["sensor.x".into()];
        assert!(settings.validate().is_err());
        settings.occupancy_entity_ids = vec!["zone.home".into()];
        settings.weekly.insert("lundi".into(), None);
        assert!(settings.validate().is_err());
    }

    #[test]
    fn an_episode_round_trips() {
        let episode = Episode {
            state: Some(EpisodeState::Away),
            origin: Some(EpisodeOrigin::Manual),
            started_at: Some(Timestamp::UNIX_EPOCH),
            return_at: Some(Timestamp::UNIX_EPOCH),
            preparing_entities: vec!["climate.salon".into()],
            ..Episode::default()
        };
        let text = serde_json::to_string(&episode).unwrap();
        let back: Episode = serde_json::from_str(&text).unwrap();
        assert_eq!(back, episode);
        assert!(back.validate().is_ok());
    }
}
