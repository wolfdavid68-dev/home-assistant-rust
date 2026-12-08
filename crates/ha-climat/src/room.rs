//! Sonde de pièce (« Room Assist », spécification §2.5) : la consigne
//! envoyée au thermostat est corrigée d'après une sonde placée dans la
//! pièce, pour que **la pièce** atteigne la consigne du planning, et non le
//! capteur de l'appareil.
//!
//! # Calcul
//!
//! `correction = clamp(bord_actif − T_pièce, ±max_delta)` puis
//! `consigne envoyée = T_appareil + correction`, avec :
//!
//! - en mode fixe `heat` / `cool` et une bande morte > 0, une **hystérésis**
//!   : les bords sont `consigne ± deadband`, la phase vise un bord et ne
//!   bascule qu'en atteignant le bord opposé ; un nouveau cycle dans la
//!   bande commence, par prudence, vers le bord bas en chauffage (vers le
//!   bord haut en froid) ;
//! - bande morte nulle, ou mode `auto` / `heat_cool` : correction signée
//!   simple, sans mémoire ;
//! - **protection** : en chauffage, si la pièce est au-dessus de la
//!   consigne, la valeur envoyée ne la dépasse jamais (symétrique en froid) ;
//! - arrondi au pas de l'appareil : vers le bas en chauffage, vers le haut
//!   en froid, au plus proche sinon ; bornes `min_temp` / `max_temp` ;
//! - plage `heat_cool` : les deux bornes sont déplacées ensemble (écart
//!   conservé).
//!
//! La correction n'intervient qu'au rang 6 (bloc courant du planning) : un
//! coup de chaud, une pause, un réglage manuel ou la pause globale passent
//! avant, comme dans Velair. Une zone pilotée **par préréglages** (`confort`
//! / `eco`, sans consigne en degrés) n'est jamais corrigée : l'état est
//! `blocked`, raison `preset_only`.
//!
//! Le moteur appelle [`Extension::adjust`] à chaque calcul ; la valeur
//! corrigée n'y change qu'après l'**anti-rebond** (`debounce_seconds`) et
//! si elle bouge d'au moins un pas, pour ne pas renvoyer un ordre à chaque
//! dixième de degré. La phase d'hystérésis et la valeur retenue vivent en
//! mémoire (comme dans Velair : un redémarrage repart d'un cycle prudent).

use std::collections::BTreeMap;

use ha_core::{Attributes, EntityId};
use jiff::{SignedDuration, Timestamp};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::capabilities::{Capabilities, is_unavailable};
use crate::extension::{
    Ctx, EntityState, Extension, Observation, ObserveCtx, Problem, ServiceKind, ServiceSpec, States,
};
use crate::model::{Action, Document, GlobalMode, Intent, zone_slug};
use crate::resolve::{self, Plan};

/// Pas utilisé quand l'appareil n'en publie pas.
const DEFAULT_STEP: f64 = 0.1;

// ---------------------------------------------------------------------------
// Réglages
// ---------------------------------------------------------------------------

/// Réglages de la sonde d'une zone (`Zone::room`).
///
/// ```json
/// {"room_temperature_entity_id": "sensor.salon_temperature", "enabled": true,
///  "deadband": 0.3, "max_delta": 2.0, "debounce_seconds": 20}
/// ```
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ZoneSettings {
    /// La sonde de la pièce (`sensor.*`, état numérique en °C). Elle sert
    /// aussi de référence au préchauffage et au retour prévu, même si la
    /// correction est désactivée.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_temperature_entity_id: Option<String>,
    /// La correction de consigne est active (faux par défaut).
    pub enabled: bool,
    /// Bande morte de l'hystérésis, en °C (0 à 9, pas de 0,1).
    pub deadband: f64,
    /// Correction maximale, en °C (0,1 à 18).
    pub max_delta: f64,
    /// Anti-rebond : une nouvelle correction doit tenir ce temps (0 à 300 s).
    pub debounce_seconds: u32,
}

impl Default for ZoneSettings {
    fn default() -> Self {
        Self {
            room_temperature_entity_id: None,
            enabled: false,
            deadband: 0.3,
            max_delta: 2.0,
            debounce_seconds: 20,
        }
    }
}

impl ZoneSettings {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(sensor) = &self.room_temperature_entity_id {
            EntityId::new(sensor).map_err(|_| format!("sonde invalide « {sensor} »"))?;
            if sensor.starts_with("climate.") {
                return Err("la sonde doit être un capteur, pas un thermostat".into());
            }
        }
        if !(0.0..=9.0).contains(&self.deadband) || !self.deadband.is_finite() {
            return Err("bande morte hors bornes (0 à 9 °C)".into());
        }
        if !(0.1..=18.0).contains(&self.max_delta) || !self.max_delta.is_finite() {
            return Err("correction maximale hors bornes (0,1 à 18 °C)".into());
        }
        if self.debounce_seconds > 300 {
            return Err("anti-rebond hors bornes (0 à 300 s)".into());
        }
        if self.enabled && self.room_temperature_entity_id.is_none() {
            return Err("correction activée sans sonde".into());
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Lectures communes (aussi pour le préchauffage et le retour prévu)
// ---------------------------------------------------------------------------

/// La valeur numérique de l'état d'une entité (`sensor.*`).
#[must_use]
pub fn number_state(states: &dyn States, entity: &str) -> Option<f64> {
    let state = states.state(entity)?;
    if is_unavailable(Some(&state)) {
        return None;
    }
    state
        .state()
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
}

/// Un attribut numérique d'une entité.
fn number_attribute(states: &dyn States, entity: &str, name: &str) -> Option<f64> {
    let state = states.state(entity)?;
    if is_unavailable(Some(&state)) {
        return None;
    }
    state
        .attributes()
        .get(name)
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
}

/// L'appareil de référence d'une zone : elle-même, ou pour un groupe le
/// `temperature_entity_id` s'il s'agit d'un `climate.*`, sinon le premier
/// appareil commandé.
#[must_use]
pub fn reference_climate(document: &Document, zone: &str) -> String {
    if let Some(group) = document.room_groups.get(zone) {
        if let Some(reference) = group
            .temperature_entity_id
            .as_ref()
            .filter(|e| e.starts_with("climate."))
        {
            return reference.clone();
        }
        if let Some(first) = group.targets().into_iter().next() {
            return first;
        }
    }
    zone.to_owned()
}

/// La température mesurée par l'appareil d'une zone (`current_temperature`,
/// ou l'état du capteur de référence d'un groupe).
#[must_use]
pub fn device_temperature(document: &Document, states: &dyn States, zone: &str) -> Option<f64> {
    if let Some(sensor) = document
        .room_groups
        .get(zone)
        .and_then(|g| g.temperature_entity_id.as_ref())
        .filter(|e| !e.starts_with("climate."))
    {
        return number_state(states, sensor);
    }
    number_attribute(
        states,
        &reference_climate(document, zone),
        "current_temperature",
    )
}

/// Le mode de l'appareil de référence (son état : `heat`, `off`…).
#[must_use]
pub fn device_mode(document: &Document, states: &dyn States, zone: &str) -> Option<String> {
    let state = states.state(&reference_climate(document, zone))?;
    if is_unavailable(Some(&state)) {
        return None;
    }
    Some(state.state().to_owned())
}

/// D'où vient la température de référence d'une zone (préchauffage, retour
/// prévu) : la sonde de pièce si elle est configurée (sans repli sur
/// l'appareil si elle est indisponible, comme Velair), sinon l'appareil.
#[derive(Debug, Clone, PartialEq)]
pub struct TemperatureSource {
    /// `room_sensor` ou `climate`.
    pub kind: &'static str,
    pub entity_id: String,
    /// `None` : indisponible.
    pub value: Option<f64>,
}

/// La température de référence d'une zone.
#[must_use]
pub fn reference_temperature(
    document: &Document,
    states: &dyn States,
    zone: &str,
) -> TemperatureSource {
    let sensor = document
        .zones
        .get(zone)
        .and_then(|z| z.room.room_temperature_entity_id.clone());
    match sensor {
        Some(sensor) => TemperatureSource {
            kind: "room_sensor",
            value: number_state(states, &sensor),
            entity_id: sensor,
        },
        None => TemperatureSource {
            kind: "climate",
            value: device_temperature(document, states, zone),
            entity_id: reference_climate(document, zone),
        },
    }
}

/// Les capacités de la zone (intersection pour un groupe).
fn capabilities(document: &Document, states: &dyn States, zone: &str) -> Capabilities {
    let members: Vec<Capabilities> = document
        .targets(zone)
        .iter()
        .map(|e| Capabilities::of(states.state(e).as_deref()))
        .collect();
    if members.len() == 1 {
        members
            .into_iter()
            .next()
            .unwrap_or_else(Capabilities::unknown)
    } else {
        Capabilities::group(&members)
    }
}

// ---------------------------------------------------------------------------
// Calcul pur
// ---------------------------------------------------------------------------

/// La phase de l'hystérésis.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    /// On vise le bord haut (on chauffe en mode `heat`).
    TowardsUpper,
    /// On vise le bord bas (on laisse refroidir en mode `heat`).
    TowardsLower,
}

impl Phase {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TowardsUpper => "towards_upper",
            Self::TowardsLower => "towards_lower",
        }
    }
}

/// L'état de la correction (entité `sensor.climat_<z>_piece`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    /// La sonde ou l'appareil ne donne pas de mesure.
    Unavailable,
    /// Aucune sonde.
    NotConfigured,
    /// Sonde présente, correction désactivée.
    Disabled,
    /// La zone ne peut pas être corrigée maintenant (voir la raison).
    Blocked,
    /// Correction inférieure au pas : le planning part tel quel.
    Idle,
    /// Hystérésis : on laisse la pièce redescendre vers le bord bas
    /// (chauffage) ou remonter vers le bord haut (froid).
    Holding,
    /// La consigne envoyée est corrigée.
    Assisting,
    /// Une nouvelle correction attend la fin de l'anti-rebond.
    Ready,
}

impl Status {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unavailable => "unavailable",
            Self::NotConfigured => "not_configured",
            Self::Disabled => "disabled",
            Self::Blocked => "blocked",
            Self::Idle => "idle",
            Self::Holding => "holding",
            Self::Assisting => "assisting",
            Self::Ready => "ready",
        }
    }

    /// L'état affiché, en français.
    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Self::Unavailable => "indisponible",
            Self::NotConfigured => "non configurée",
            Self::Disabled => "désactivée",
            Self::Blocked => "bloquée",
            Self::Idle => "inactive",
            Self::Holding => "maintien",
            Self::Assisting => "correction",
            Self::Ready => "en attente",
        }
    }
}

/// Les mesures et réglages d'un calcul.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Inputs {
    pub room: f64,
    pub device: f64,
    pub deadband: f64,
    pub max_delta: f64,
    pub step: f64,
    pub min_temp: f64,
    pub max_temp: f64,
}

/// La cible corrigée.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Target {
    Single(f64),
    Range(f64, f64),
}

/// Le résultat d'un calcul.
#[derive(Debug, Clone, PartialEq)]
pub struct Evaluation {
    pub status: Status,
    /// Pourquoi la correction ne s'applique pas (`preset_only`, `climate_off`…).
    pub reason: Option<&'static str>,
    /// Le mode retenu (`heat`, `cool`, `auto`, `heat_cool`).
    pub mode: Option<String>,
    /// La cible du planning.
    pub scheduled: Option<Target>,
    /// La cible corrigée, si elle diffère du planning d'au moins un pas.
    pub corrected: Option<Target>,
    /// La correction brute (avant arrondi), en °C.
    pub offset: Option<f64>,
    pub phase: Option<Phase>,
    /// Le bord visé par l'hystérésis.
    pub edge: Option<f64>,
    pub room_temperature: Option<f64>,
    pub device_temperature: Option<f64>,
    /// La valeur a été ramenée dans les bornes de l'appareil.
    pub clamped: bool,
    /// La protection de la consigne programmée a joué.
    pub guarded: bool,
}

impl Evaluation {
    fn inactive(status: Status, reason: Option<&'static str>) -> Self {
        Self {
            status,
            reason,
            mode: None,
            scheduled: None,
            corrected: None,
            offset: None,
            phase: None,
            edge: None,
            room_temperature: None,
            device_temperature: None,
            clamped: false,
            guarded: false,
        }
    }
}

/// Arrondit au pas : vers le bas (`-1`), le haut (`1`) ou au plus proche (`0`).
#[must_use]
pub fn round_to_step(value: f64, step: f64, direction: i8) -> f64 {
    if step <= 0.0 {
        return value;
    }
    let ratio = value / step;
    // Petite marge : 20.000000001 / 0.5 ne doit pas donner 40.000001 → 41.
    let rounded = match direction {
        d if d < 0 => (ratio + 1e-9).floor(),
        d if d > 0 => (ratio - 1e-9).ceil(),
        _ => ratio.round(),
    };
    let value = rounded * step;
    // Au millième, pour des états lisibles (19.5 et non 19.500000000000004).
    (value * 1000.0).round() / 1000.0
}

/// La phase suivante de l'hystérésis (mode fixe, bande morte > 0).
#[must_use]
pub fn next_phase(previous: Option<Phase>, heat: bool, room: f64, low: f64, high: f64) -> Phase {
    match previous {
        Some(Phase::TowardsUpper) if room >= high => Phase::TowardsLower,
        Some(Phase::TowardsLower) if room <= low => Phase::TowardsUpper,
        Some(phase) => phase,
        None if room < low => Phase::TowardsUpper,
        None if room > high => Phase::TowardsLower,
        // Nouveau cycle dans la bande : vers le bord « prudent ».
        None if heat => Phase::TowardsLower,
        None => Phase::TowardsUpper,
    }
}

/// La correction d'une consigne simple.
#[must_use]
pub fn correct_single(
    target: f64,
    mode: &str,
    inputs: &Inputs,
    phase: Option<Phase>,
) -> (Option<f64>, f64, Option<Phase>, Option<f64>, bool, bool) {
    let fixed = matches!(mode, "heat" | "cool");
    let heat = mode == "heat";
    let (edge, phase) = if fixed && inputs.deadband > 0.0 {
        let low = target - inputs.deadband;
        let high = target + inputs.deadband;
        let phase = next_phase(phase, heat, inputs.room, low, high);
        let edge = if phase == Phase::TowardsUpper {
            high
        } else {
            low
        };
        (edge, Some(phase))
    } else {
        (target, None)
    };
    let offset = (edge - inputs.room).clamp(-inputs.max_delta, inputs.max_delta);
    let mut sent = inputs.device + offset;
    let mut guarded = false;
    if mode == "heat" && inputs.room > target && sent > target {
        sent = target;
        guarded = true;
    }
    if mode == "cool" && inputs.room < target && sent < target {
        sent = target;
        guarded = true;
    }
    let direction = match mode {
        "heat" => -1,
        "cool" => 1,
        _ => 0,
    };
    let mut sent = round_to_step(sent, inputs.step, direction);
    let mut clamped = false;
    if sent < inputs.min_temp {
        sent = inputs.min_temp;
        clamped = true;
    }
    if sent > inputs.max_temp {
        sent = inputs.max_temp;
        clamped = true;
    }
    let corrected = ((sent - target).abs() >= inputs.step - 1e-9).then_some(sent);
    (corrected, offset, phase, Some(edge), clamped, guarded)
}

/// Évalue la correction d'une intention du planning.
///
/// `phase` : la phase retenue au calcul précédent (mémoire de l'extension).
#[must_use]
pub fn evaluate(
    document: &Document,
    states: &dyn States,
    zone: &str,
    intent: &Intent,
    phase: Option<Phase>,
) -> Evaluation {
    let Some(z) = document.zones.get(zone) else {
        return Evaluation::inactive(Status::NotConfigured, None);
    };
    let settings = &z.room;
    let Some(sensor) = settings.room_temperature_entity_id.as_deref() else {
        return Evaluation::inactive(Status::NotConfigured, None);
    };
    if !settings.enabled {
        return Evaluation::inactive(Status::Disabled, None);
    }
    match intent.action {
        Action::SetTemperature => {}
        Action::SetClimateOptions => {
            return Evaluation::inactive(Status::Blocked, Some("preset_only"));
        }
        Action::TurnOff => return Evaluation::inactive(Status::Blocked, Some("off_block")),
        Action::SetHvacMode => {
            return Evaluation::inactive(Status::Blocked, Some("no_temperature_block"));
        }
    }
    let caps = capabilities(document, states, zone);
    let Some(device_mode) = device_mode(document, states, zone) else {
        return Evaluation::inactive(Status::Unavailable, Some("climate_unavailable"));
    };
    let mode = intent.hvac_mode.clone().unwrap_or(device_mode);
    if mode == "off" {
        return Evaluation::inactive(Status::Blocked, Some("climate_off"));
    }
    if !matches!(mode.as_str(), "heat" | "cool" | "auto" | "heat_cool") {
        return Evaluation::inactive(Status::Blocked, Some("unsupported_mode"));
    }
    let (Some(room), Some(device)) = (
        number_state(states, sensor),
        device_temperature(document, states, zone),
    ) else {
        let mut evaluation = Evaluation::inactive(Status::Unavailable, Some("no_measurement"));
        evaluation.mode = Some(mode);
        return evaluation;
    };
    let inputs = Inputs {
        room,
        device,
        deadband: settings.deadband,
        max_delta: settings.max_delta,
        step: caps.step.unwrap_or(DEFAULT_STEP),
        min_temp: caps.min_temp,
        max_temp: caps.max_temp,
    };
    let mut evaluation = Evaluation::inactive(Status::Idle, None);
    evaluation.mode = Some(mode.clone());
    evaluation.room_temperature = Some(room);
    evaluation.device_temperature = Some(device);
    match (
        intent.temperature,
        intent.target_temp_low,
        intent.target_temp_high,
    ) {
        (Some(target), _, _) => {
            let (corrected, offset, phase, edge, clamped, guarded) =
                correct_single(target, &mode, &inputs, phase);
            evaluation.scheduled = Some(Target::Single(target));
            evaluation.corrected = corrected.map(Target::Single);
            evaluation.offset = Some(offset);
            evaluation.phase = phase;
            evaluation.edge = edge;
            evaluation.clamped = clamped;
            evaluation.guarded = guarded;
            evaluation.status = match (corrected, phase) {
                (None, _) => Status::Idle,
                (Some(_), Some(Phase::TowardsLower)) if mode == "heat" => Status::Holding,
                (Some(_), Some(Phase::TowardsUpper)) if mode == "cool" => Status::Holding,
                (Some(_), _) => Status::Assisting,
            };
        }
        (None, Some(low), Some(high)) => {
            // Plage : les deux bornes bougent ensemble ; on vise la borne
            // dépassée (rien dans la plage).
            let wanted = if room < low {
                low - room
            } else if room > high {
                high - room
            } else {
                0.0
            };
            let offset = (device - room + wanted).clamp(-inputs.max_delta, inputs.max_delta);
            let shift = round_to_step(offset, inputs.step, 0);
            evaluation.scheduled = Some(Target::Range(low, high));
            evaluation.offset = Some(offset);
            if shift.abs() >= inputs.step - 1e-9 {
                let new_low = (low + shift).clamp(inputs.min_temp, inputs.max_temp);
                let new_high = (high + shift).clamp(inputs.min_temp, inputs.max_temp);
                evaluation.clamped = (new_low - (low + shift)).abs() > 1e-9
                    || (new_high - (high + shift)).abs() > 1e-9;
                evaluation.corrected = Some(Target::Range(new_low, new_high));
                evaluation.status = Status::Assisting;
            }
        }
        _ => {
            return Evaluation::inactive(Status::Blocked, Some("no_temperature_block"));
        }
    }
    evaluation
}

/// L'intention corrigée.
#[must_use]
pub fn corrected_intent(intent: &Intent, target: Target) -> Intent {
    let mut corrected = intent.clone();
    match target {
        Target::Single(value) => corrected.temperature = Some(value),
        Target::Range(low, high) => {
            corrected.target_temp_low = Some(low);
            corrected.target_temp_high = Some(high);
        }
    }
    corrected
}

fn target_json(target: Option<Target>) -> Value {
    match target {
        None => Value::Null,
        Some(Target::Single(t)) => json!(t),
        Some(Target::Range(low, high)) => json!([low, high]),
    }
}

// ---------------------------------------------------------------------------
// L'extension
// ---------------------------------------------------------------------------

/// Ce qui est retenu pour une zone.
#[derive(Debug, Clone, Default, PartialEq)]
struct Runtime {
    /// L'intention du planning qu'on corrige.
    base: Option<Intent>,
    /// La cible corrigée retenue (envoyée par [`Extension::adjust`]).
    applied: Option<Target>,
    phase: Option<Phase>,
    /// Une nouvelle cible qui attend l'anti-rebond : (cible, depuis).
    pending: Option<(Option<Target>, Timestamp)>,
    /// Le dernier état publié (pour l'événement de changement d'état).
    status: Option<Status>,
    reason: Option<&'static str>,
    /// Depuis quand la correction est appliquée.
    active_from: Option<Timestamp>,
}

/// L'extension de la sonde de pièce.
#[derive(Debug, Default)]
pub struct Room {
    zones: BTreeMap<String, Runtime>,
}

const SERVICES: &[ServiceSpec] = &[
    ServiceSpec {
        name: "enable_room_sensor_assist",
        kind: ServiceKind::Edit,
    },
    ServiceSpec {
        name: "disable_room_sensor_assist",
        kind: ServiceKind::Edit,
    },
    ServiceSpec {
        name: "set_room_sensor_settings",
        kind: ServiceKind::Edit,
    },
];

/// L'intention du bloc courant d'une zone (rang 6), si c'est lui qui
/// décide : pas de pause globale, de pause de zone, de coup de chaud, de
/// profil en pause ; zone active.
fn scheduled_intent(ctx: &Ctx<'_>, zone: &str) -> Result<Intent, &'static str> {
    let document = ctx.document;
    let Some(z) = document.zones.get(zone) else {
        return Err("unknown_zone");
    };
    if document.global.mode != GlobalMode::Auto {
        return Err("scheduler_not_auto");
    }
    if !z.enabled {
        return Err("zone_disabled");
    }
    if z.pause_action().is_some() {
        return Err(if z.manual().is_some() {
            "manual_adjustment"
        } else {
            "paused"
        });
    }
    if z.boost.is_some() {
        return Err("boost");
    }
    match resolve::plan(document, zone) {
        Ok(Plan::Week(week)) => resolve::project(zone, &week, ctx.tz, ctx.now)
            .current
            .map(|o| o.intent)
            .ok_or("no_block"),
        Ok(Plan::Pause(_)) => Err("profile_paused"),
        Err(_) => Err("invalid_schedule"),
    }
}

impl Room {
    /// L'évaluation affichée d'une zone (vue, entité).
    fn evaluation(&self, ctx: &Ctx<'_>, zone: &str) -> Evaluation {
        let Some(z) = ctx.document.zones.get(zone) else {
            return Evaluation::inactive(Status::NotConfigured, None);
        };
        if z.room.room_temperature_entity_id.is_none() {
            return Evaluation::inactive(Status::NotConfigured, None);
        }
        if !z.room.enabled {
            return Evaluation::inactive(Status::Disabled, None);
        }
        let intent = match scheduled_intent(ctx, zone) {
            Ok(intent) => intent,
            Err(reason) => return Evaluation::inactive(Status::Blocked, Some(reason)),
        };
        let phase = self.zones.get(zone).and_then(|r| r.phase);
        evaluate(ctx.document, ctx.states, zone, &intent, phase)
    }

    /// Recalcule une zone et retient (ou non) la nouvelle correction.
    fn update(&mut self, ctx: &mut ObserveCtx<'_>, zone: &str) {
        let read = ctx.read();
        let debounce = read
            .document
            .zones
            .get(zone)
            .map_or(0, |z| i64::from(z.room.debounce_seconds));
        let base = scheduled_intent(&read, zone).ok();
        let evaluation = self.evaluation(&read, zone);
        let now = read.now;
        let runtime = self.zones.entry(zone.to_owned()).or_default();
        let mut events: Vec<(&str, Value)> = Vec::new();
        let active = matches!(
            evaluation.status,
            Status::Assisting | Status::Holding | Status::Idle
        );
        // La phase suit chaque mesure (elle ne dépend pas de l'anti-rebond).
        runtime.phase = if active { evaluation.phase } else { None };
        let wanted = if active { evaluation.corrected } else { None };
        let base_changed = runtime.base != base;
        let mut status = evaluation.status;
        if base_changed || !active {
            // Nouveau bloc, ou correction impossible : tout de suite.
            if runtime.applied.is_some() && wanted.is_none() {
                events.push((
                    "room_sensor_assist_restored",
                    json!({"zone": zone, "reason": evaluation.reason.unwrap_or("no_correction")}),
                ));
            }
            runtime.base.clone_from(&base);
            runtime.pending = None;
            if runtime.applied != wanted {
                runtime.applied = wanted;
                runtime.active_from = wanted.map(|_| now);
                if wanted.is_some() {
                    events.push(("room_sensor_assist_updated", update_json(zone, &evaluation)));
                }
            }
        } else if runtime.applied != wanted {
            let since = match runtime.pending {
                Some((pending, since)) if pending == wanted => since,
                _ => {
                    runtime.pending = Some((wanted, now));
                    now
                }
            };
            if now.duration_since(since) >= SignedDuration::from_secs(debounce) {
                if wanted.is_none() {
                    events.push((
                        "room_sensor_assist_restored",
                        json!({"zone": zone, "reason": "within_step"}),
                    ));
                } else {
                    events.push(("room_sensor_assist_updated", update_json(zone, &evaluation)));
                }
                if runtime.applied.is_none() {
                    runtime.active_from = Some(now);
                }
                runtime.applied = wanted;
                runtime.pending = None;
            } else {
                status = Status::Ready;
            }
        } else {
            runtime.pending = None;
        }
        if runtime.status != Some(status) || runtime.reason != evaluation.reason {
            let previous = runtime.status.map(Status::as_str);
            runtime.status = Some(status);
            runtime.reason = evaluation.reason;
            if previous.is_some() {
                events.push((
                    "room_sensor_assist_state_changed",
                    json!({"zone": zone, "status": status.as_str(), "previous": previous,
                           "reason": evaluation.reason}),
                ));
            }
        }
        for (name, data) in events {
            ctx.fire(name, to_attributes(data));
        }
    }

    fn next_debounce(&self, ctx: &Ctx<'_>) -> Option<Timestamp> {
        self.zones
            .iter()
            .filter_map(|(zone, runtime)| {
                let (_, since) = runtime.pending?;
                let seconds = ctx.document.zones.get(zone)?.room.debounce_seconds;
                since
                    .checked_add(SignedDuration::from_secs(i64::from(seconds)))
                    .ok()
            })
            .min()
    }
}

fn update_json(zone: &str, evaluation: &Evaluation) -> Value {
    json!({
        "zone": zone,
        "target_temperature": target_json(evaluation.scheduled),
        "applied_temperature": target_json(evaluation.corrected),
        "applied_offset": evaluation.offset.map(|o| (o * 1000.0).round() / 1000.0),
        "room_temperature": evaluation.room_temperature,
        "device_temperature": evaluation.device_temperature,
        "hysteresis_phase": evaluation.phase.map(Phase::as_str),
    })
}

fn to_attributes(value: Value) -> Attributes {
    match value {
        Value::Object(map) => map,
        _ => Attributes::new(),
    }
}

/// La vue d'une zone.
fn zone_json(
    document: &Document,
    zone: &str,
    evaluation: &Evaluation,
    runtime: Option<&Runtime>,
) -> Value {
    let settings = document.zones.get(zone).map(|z| &z.room);
    let status = runtime
        .and_then(|r| r.status)
        .filter(|_| {
            matches!(
                evaluation.status,
                Status::Assisting | Status::Holding | Status::Idle
            )
        })
        .unwrap_or(evaluation.status);
    let deadband = settings.map_or(0.0, |s| s.deadband);
    let (low, high) = match evaluation.scheduled {
        Some(Target::Single(t)) if evaluation.phase.is_some() => {
            (Some(t - deadband), Some(t + deadband))
        }
        _ => (None, None),
    };
    json!({
        "status": status.as_str(),
        "label": status.label(),
        "reason": evaluation.reason,
        "room_temperature_entity_id": settings.and_then(|s| s.room_temperature_entity_id.clone()),
        "enabled": settings.is_some_and(|s| s.enabled),
        "mode": evaluation.mode,
        "target_temperature": target_json(evaluation.scheduled),
        "calculated_temperature": target_json(evaluation.corrected),
        "applied_temperature": target_json(runtime.and_then(|r| r.applied)),
        "applied_offset": evaluation.offset.map(|o| (o * 1000.0).round() / 1000.0),
        "room_temperature": evaluation.room_temperature,
        "device_temperature": evaluation.device_temperature,
        "hysteresis_phase": evaluation.phase.map(Phase::as_str),
        "hysteresis_target": evaluation.edge,
        "deadband_low": low,
        "deadband_high": high,
        "scheduled_target_guard": evaluation.guarded,
        "clamped": evaluation.clamped,
        "active_from": runtime.and_then(|r| r.active_from).map(|t| t.to_string()),
        "pending_since": runtime.and_then(|r| r.pending).map(|(_, t)| t.to_string()),
    })
}

impl Extension for Room {
    fn name(&self) -> &'static str {
        "room"
    }

    fn problems(&self, ctx: &Ctx<'_>) -> Vec<Problem> {
        ctx.document
            .zones
            .iter()
            .filter(|(_, z)| z.enabled && z.room.enabled)
            .filter_map(|(zone, z)| {
                let sensor = z.room.room_temperature_entity_id.as_deref()?;
                number_state(ctx.states, sensor).is_none().then(|| Problem {
                    code: "room_sensor_unavailable".into(),
                    error: false,
                    category: "availability",
                    zone: Some(zone.clone()),
                    entity_id: Some(sensor.to_owned()),
                    message:
                        "La sonde de pièce ne donne pas de mesure : la consigne part sans correction."
                            .into(),
                })
            })
            .collect()
    }

    fn adjust(&self, ctx: &Ctx<'_>, zone: &str, intent: &Intent) -> Option<Intent> {
        let settings = &ctx.document.zones.get(zone)?.room;
        let sensor = settings.room_temperature_entity_id.as_deref()?;
        if !settings.enabled || intent.action != Action::SetTemperature {
            return None;
        }
        // Mesure perdue : on rend le planning tel quel, sans attendre.
        number_state(ctx.states, sensor)?;
        let runtime = self.zones.get(zone);
        if let Some(runtime) = runtime
            && runtime.base.as_ref() == Some(intent)
        {
            return runtime.applied.map(|t| corrected_intent(intent, t));
        }
        // Nouveau bloc pas encore vu par `observe` : calcul direct.
        let evaluation = evaluate(
            ctx.document,
            ctx.states,
            zone,
            intent,
            runtime.and_then(|r| r.phase),
        );
        evaluation
            .corrected
            .filter(|_| {
                matches!(
                    evaluation.status,
                    Status::Assisting | Status::Holding | Status::Idle
                )
            })
            .map(|t| corrected_intent(intent, t))
    }

    fn watched(&self, document: &Document) -> Vec<String> {
        document
            .zones
            .values()
            .filter_map(|z| z.room.room_temperature_entity_id.clone())
            .collect()
    }

    fn observe(&mut self, ctx: &mut ObserveCtx<'_>, observation: &Observation<'_>) {
        if matches!(observation, Observation::Delivery { .. }) {
            return;
        }
        self.zones
            .retain(|zone, _| ctx.document.zones.contains_key(zone));
        let zones: Vec<String> = ctx.document.zones.keys().cloned().collect();
        for zone in zones {
            self.update(ctx, &zone);
        }
    }

    fn next_wake(&self, ctx: &Ctx<'_>) -> Option<Timestamp> {
        self.next_debounce(ctx)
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
            .map(|z| z.room.clone())
            .ok_or_else(|| format!("zone inconnue « {zone} »"))?;
        let settings = match name {
            "enable_room_sensor_assist" | "disable_room_sensor_assist" => {
                let mut settings = current.clone();
                // Une sonde peut être donnée en même temps.
                if let Some(sensor) = data.get("room_temperature_entity_id") {
                    settings.room_temperature_entity_id = sensor.as_str().map(str::to_owned);
                }
                settings.enabled = name == "enable_room_sensor_assist";
                settings
            }
            "set_room_sensor_settings" => crate::preheat::merge(&current, data)?,
            _ => return Err(format!("service climat.{name} inconnu")),
        };
        settings.validate()?;
        let enabled_changed = settings.enabled != current.enabled;
        if let Some(z) = ctx.document.zones.get_mut(zone) {
            z.room = settings;
        }
        ctx.changed();
        // La phase repart d'un cycle prudent.
        self.zones.remove(zone);
        if enabled_changed {
            let enabled = name != "disable_room_sensor_assist";
            ctx.fire(
                "room_sensor_assist_state_changed",
                to_attributes(json!({"zone": zone, "enabled": enabled,
                    "status": if enabled { "enabled" } else { "disabled" }})),
            );
        }
        self.update(ctx, zone);
        ctx.deliver(zone);
        Ok(())
    }

    fn entities(&self, ctx: &Ctx<'_>) -> Vec<EntityState> {
        ctx.document
            .zones
            .keys()
            .filter_map(|zone| {
                let evaluation = self.evaluation(ctx, zone);
                let view = zone_json(ctx.document, zone, &evaluation, self.zones.get(zone));
                let label = view["label"].as_str().unwrap_or("inactive").to_owned();
                let mut attributes = to_attributes(view);
                attributes.retain(|_, v| !v.is_null());
                attributes.insert("zone".into(), json!(zone));
                attributes.insert(
                    "friendly_name".into(),
                    json!(format!("Sonde de pièce {}", zone_slug(zone))),
                );
                Some(EntityState {
                    entity_id: EntityId::new(&format!("sensor.climat_{}_piece", zone_slug(zone)))
                        .ok()?,
                    state: label,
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
            .map(|zone| {
                let evaluation = self.evaluation(ctx, zone);
                (
                    zone.clone(),
                    zone_json(ctx.document, zone, &evaluation, self.zones.get(zone)),
                )
            })
            .collect();
        json!({ "zones": zones })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inputs(room: f64, device: f64, deadband: f64) -> Inputs {
        Inputs {
            room,
            device,
            deadband,
            max_delta: 2.0,
            step: 0.5,
            min_temp: 7.0,
            max_temp: 30.0,
        }
    }

    #[test]
    fn steps_round_down_in_heat_up_in_cool() {
        assert!((round_to_step(20.7, 0.5, -1) - 20.5).abs() < 1e-9);
        assert!((round_to_step(20.2, 0.5, 1) - 20.5).abs() < 1e-9);
        assert!((round_to_step(20.2, 0.5, 0) - 20.0).abs() < 1e-9);
        assert!((round_to_step(20.0, 0.5, -1) - 20.0).abs() < 1e-9);
    }

    #[test]
    fn a_cold_room_raises_the_target_sent_to_the_device() {
        // Pièce 18,5, appareil 20, consigne 20, sans bande morte :
        // correction +1,5 → 21,5.
        let (sent, offset, phase, _, _, _) =
            correct_single(20.0, "heat", &inputs(18.5, 20.0, 0.0), None);
        assert_eq!(sent, Some(21.5));
        assert!((offset - 1.5).abs() < 1e-9);
        assert_eq!(phase, None);
    }

    #[test]
    fn the_correction_is_capped_by_max_delta() {
        let (sent, offset, ..) = correct_single(20.0, "heat", &inputs(15.0, 19.0, 0.0), None);
        assert!((offset - 2.0).abs() < 1e-9);
        assert_eq!(sent, Some(21.0));
    }

    #[test]
    fn a_warm_room_never_sends_more_than_the_schedule() {
        // Pièce 21 (au-dessus de 20), appareil 22 : 22 − 1 = 21 > 20 → 20,
        // donc pas de correction utile.
        let (sent, _, _, _, _, guarded) =
            correct_single(20.0, "heat", &inputs(21.0, 22.0, 0.0), None);
        assert!(guarded);
        assert_eq!(sent, None);
    }

    #[test]
    fn hysteresis_waits_for_the_opposite_edge() {
        // Bande 19,7 – 20,3. Nouveau cycle dans la bande : vers le bas.
        assert_eq!(
            next_phase(None, true, 20.0, 19.7, 20.3),
            Phase::TowardsLower
        );
        assert_eq!(
            next_phase(None, true, 19.0, 19.7, 20.3),
            Phase::TowardsUpper
        );
        // On chauffe vers le haut jusqu'à 20,3, pas avant.
        let up = Some(Phase::TowardsUpper);
        assert_eq!(next_phase(up, true, 20.2, 19.7, 20.3), Phase::TowardsUpper);
        assert_eq!(next_phase(up, true, 20.3, 19.7, 20.3), Phase::TowardsLower);
        // On laisse redescendre jusqu'à 19,7.
        let down = Some(Phase::TowardsLower);
        assert_eq!(
            next_phase(down, true, 19.8, 19.7, 20.3),
            Phase::TowardsLower
        );
        assert_eq!(
            next_phase(down, true, 19.7, 19.7, 20.3),
            Phase::TowardsUpper
        );
    }

    #[test]
    fn heating_towards_the_upper_edge_targets_it() {
        // Pièce 19,5, phase vers le haut : bord 20,3, correction +0,8 sur
        // l'appareil (20) → 20,8 → arrondi bas 20,5.
        let (sent, offset, phase, edge, _, _) = correct_single(
            20.0,
            "heat",
            &inputs(19.5, 20.0, 0.3),
            Some(Phase::TowardsUpper),
        );
        assert_eq!(phase, Some(Phase::TowardsUpper));
        assert_eq!(edge, Some(20.3));
        assert!((offset - 0.8).abs() < 1e-9);
        assert_eq!(sent, Some(20.5));
    }

    #[test]
    fn the_physical_bounds_are_kept() {
        let mut i = inputs(10.0, 29.5, 0.0);
        i.max_delta = 5.0;
        let (sent, _, _, _, clamped, _) = correct_single(28.0, "heat", &i, None);
        assert_eq!(sent, Some(30.0));
        assert!(clamped);
    }

    #[test]
    fn settings_are_checked() {
        let mut settings = ZoneSettings::default();
        assert!(settings.validate().is_ok());
        settings.enabled = true;
        assert!(settings.validate().is_err());
        settings.room_temperature_entity_id = Some("sensor.salon_temperature".into());
        assert!(settings.validate().is_ok());
        settings.deadband = 10.0;
        assert!(settings.validate().is_err());
    }
}
