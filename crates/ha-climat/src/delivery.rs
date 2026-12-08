//! Envoi fiable des ordres (spécification §4).
//!
//! Ce module dit **quoi** envoyer et **si c'est arrivé** ; le moteur
//! ([`crate::engine`]) l'enchaîne :
//!
//! 1. [`plan_zone`] traduit l'intention en appels `climate.*`, dans l'ordre
//!    de Velair : le mode, puis les options (`fan_mode`, `preset_mode`,
//!    `swing_mode`, `swing_horizontal_mode`, `humidity`), puis la consigne en
//!    dernier (pour qu'un préréglage ne l'écrase pas). Ce que l'appareil a
//!    déjà n'est pas renvoyé.
//! 2. Le moteur publie les appels un par un ([`ha_core::Core::call_service_tracked`]).
//!    Avant chaque appel, il revérifie que l'ordre est toujours le bon (la
//!    « garde ») : un ordre remplacé est abandonné (`cancelled`).
//! 3. Contrôle : [`matches_zone`] compare l'état de l'appareil à
//!    l'intention. Pour un appareil qui ne répond pas à ses ordres
//!    (thermostat, MQTT), contrôles à 2 s puis 10 s (avec renvoi), puis 5 s
//!    ([`QUICK`]). Pour une intégration qui répond (Somfy, Hue), « accepté »
//!    vaut réussite, puis un seul contrôle de l'écho après 60 s, et au plus
//!    un renvoi ([`ANSWERING`]) : le serveur Somfy met du temps à remonter
//!    l'état, il ne faut jamais boucler.
//! 4. Un appareil indisponible ne consomme pas d'essai : l'envoi reprend à
//!    son retour, avec l'intention du moment.

use std::time::Duration;

use ha_core::{Attributes, State};
use jiff::Timestamp;
use serde_json::{Value, json};

use crate::capabilities::{Capabilities, is_unavailable};
use crate::model::{Action, DEVICE_SCHEDULE_PRESETS, Intent};

/// Les délais d'un envoi : contrôles successifs (un renvoi après chacun
/// sauf le dernier).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timing {
    /// Attente avant chaque contrôle ; il y a un renvoi entre deux.
    pub checks: &'static [Duration],
}

/// Appareils qui ne répondent pas : 2 s, renvoi, 10 s, renvoi, 5 s.
pub const QUICK: Timing = Timing {
    checks: &[
        Duration::from_secs(2),
        Duration::from_secs(10),
        Duration::from_secs(5),
    ],
};
/// Intégrations qui répondent (Somfy, Hue) : 60 s, un renvoi, 60 s.
pub const ANSWERING: Timing = Timing {
    checks: &[Duration::from_mins(1), Duration::from_mins(1)],
};
/// Attente de la réponse d'une intégration, au plus.
pub const REPLY_TIMEOUT: Duration = Duration::from_secs(15);

/// Un appel `climate.<service>` sur un appareil.
#[derive(Debug, Clone, PartialEq)]
pub struct Call {
    pub entity_id: String,
    pub service: &'static str,
    pub data: Attributes,
}

impl Call {
    fn new(entity_id: &str, service: &'static str, data: Value) -> Self {
        Self {
            entity_id: entity_id.to_owned(),
            service,
            data: match data {
                Value::Object(map) => map,
                _ => Attributes::new(),
            },
        }
    }
}

fn attribute<'a>(state: &'a State, name: &str) -> Option<&'a Value> {
    state.attributes().get(name)
}

fn same_text(state: &State, name: &str, wanted: &str) -> bool {
    attribute(state, name).and_then(Value::as_str) == Some(wanted)
}

fn tolerance(caps: &Capabilities) -> f64 {
    caps.step.unwrap_or(0.1).max(0.001) / 2.0 + 1e-6
}

fn same_number(state: &State, name: &str, wanted: f64, caps: &Capabilities) -> bool {
    attribute(state, name)
        .and_then(Value::as_f64)
        .is_some_and(|v| (v - wanted).abs() <= tolerance(caps))
}

/// Le premier mode « allumé » compatible : `heat_cool` pour une plage,
/// sinon `heat`, sinon le premier qui n'est pas `off`.
fn first_on_mode(caps: &Capabilities, range: bool) -> Option<String> {
    let modes = &caps.hvac_modes;
    let has = |m: &str| modes.iter().any(|x| x == m);
    if range && has("heat_cool") {
        return Some("heat_cool".into());
    }
    if has("heat") {
        return Some("heat".into());
    }
    modes.iter().find(|m| *m != "off").cloned()
}

/// Les appels qui amènent un appareil à l'intention (vide s'il y est
/// déjà). `state` : son état actuel ; `None` est traité comme inconnu (tout
/// est envoyé).
pub fn plan_entity(
    entity_id: &str,
    intent: &Intent,
    caps: &Capabilities,
    state: Option<&State>,
) -> Result<Vec<Call>, String> {
    // Même pour un appareil inconnu ou indisponible, dont on ne sait pas
    // les préréglages.
    if let Some(preset) = &intent.preset_mode
        && DEVICE_SCHEDULE_PRESETS.contains(&preset.as_str())
    {
        return Err(format!(
            "le préréglage « {preset} » n'est jamais envoyé par le planning"
        ));
    }
    caps.check(intent)?;
    let mut calls = Vec::new();
    let off = state.is_some_and(|s| s.state() == "off");
    if intent.action == Action::TurnOff {
        if !off {
            if caps.hvac_modes.iter().any(|m| m == "off") || caps.hvac_modes.is_empty() {
                calls.push(Call::new(
                    entity_id,
                    "set_hvac_mode",
                    json!({"hvac_mode": "off"}),
                ));
            } else {
                calls.push(Call::new(entity_id, "turn_off", json!({})));
            }
        }
        return Ok(calls);
    }
    if intent.temperature_only && off {
        // « Consigne seule » ne rallume jamais l'appareil.
        return Ok(calls);
    }
    // 1. Le mode.
    if let Some(mode) = &intent.hvac_mode {
        if state.is_none_or(|s| s.state() != mode) {
            calls.push(Call::new(
                entity_id,
                "set_hvac_mode",
                json!({"hvac_mode": mode}),
            ));
        }
    } else if intent.action == Action::SetTemperature && !intent.temperature_only && off {
        // « Garder le mode actuel », mais rallumer un appareil arrêté.
        match first_on_mode(caps, intent.target_temp_low.is_some()) {
            Some(mode) => calls.push(Call::new(
                entity_id,
                "set_hvac_mode",
                json!({"hvac_mode": mode}),
            )),
            None => calls.push(Call::new(entity_id, "turn_on", json!({}))),
        }
    }
    // 2. Les options, dans l'ordre de Velair.
    for (service, name, value) in [
        ("set_fan_mode", "fan_mode", &intent.fan_mode),
        ("set_preset_mode", "preset_mode", &intent.preset_mode),
        ("set_swing_mode", "swing_mode", &intent.swing_mode),
        (
            "set_swing_horizontal_mode",
            "swing_horizontal_mode",
            &intent.swing_horizontal_mode,
        ),
    ] {
        if let Some(value) = value
            && state.is_none_or(|s| !same_text(s, name, value))
        {
            calls.push(Call::new(entity_id, service, json!({ name: value })));
        }
    }
    if let Some(humidity) = intent.humidity
        && state.is_none_or(|s| !same_number(s, "humidity", humidity, caps))
    {
        calls.push(Call::new(
            entity_id,
            "set_humidity",
            json!({"humidity": humidity}),
        ));
    }
    // 3. La consigne, en dernier.
    if intent.action == Action::SetTemperature {
        let target = match (
            intent.temperature,
            intent.target_temp_low,
            intent.target_temp_high,
        ) {
            (Some(t), _, _) => {
                let t = caps.normalize(t)?;
                state
                    .is_none_or(|s| !same_number(s, "temperature", t, caps))
                    .then(|| json!({"temperature": t}))
            }
            (None, Some(low), Some(high)) => {
                let (low, high) = (caps.normalize(low)?, caps.normalize(high)?);
                if low > high {
                    return Err("la plage ramenée sur la grille de l'appareil est inversée".into());
                }
                state
                    .is_none_or(|s| {
                        !same_number(s, "target_temp_low", low, caps)
                            || !same_number(s, "target_temp_high", high, caps)
                    })
                    .then(|| json!({"target_temp_low": low, "target_temp_high": high}))
            }
            _ => return Err("consigne manquante".into()),
        };
        if let Some(target) = target {
            calls.push(Call::new(entity_id, "set_temperature", target));
        }
    }
    Ok(calls)
}

/// L'appareil est-il dans l'état voulu ?
#[must_use]
pub fn matches_entity(intent: &Intent, caps: &Capabilities, state: Option<&State>) -> bool {
    let Some(state) = state.filter(|s| !is_unavailable(Some(s))) else {
        return false;
    };
    let off = state.state() == "off";
    if intent.action == Action::TurnOff {
        return off;
    }
    if intent.temperature_only && off {
        return true;
    }
    if let Some(mode) = &intent.hvac_mode {
        if state.state() != mode {
            return false;
        }
    } else if intent.action == Action::SetTemperature && !intent.temperature_only && off {
        return false;
    }
    let options = [
        ("fan_mode", &intent.fan_mode),
        ("preset_mode", &intent.preset_mode),
        ("swing_mode", &intent.swing_mode),
        ("swing_horizontal_mode", &intent.swing_horizontal_mode),
    ];
    if options
        .iter()
        .any(|(name, value)| value.as_ref().is_some_and(|v| !same_text(state, name, v)))
    {
        return false;
    }
    if intent
        .humidity
        .is_some_and(|h| !same_number(state, "humidity", h, caps))
    {
        return false;
    }
    if intent.action == Action::SetTemperature {
        let ok = match (
            intent.temperature,
            intent.target_temp_low,
            intent.target_temp_high,
        ) {
            (Some(t), _, _) => {
                same_number(state, "temperature", caps.normalize(t).unwrap_or(t), caps)
            }
            (None, Some(low), Some(high)) => {
                same_number(
                    state,
                    "target_temp_low",
                    caps.normalize(low).unwrap_or(low),
                    caps,
                ) && same_number(
                    state,
                    "target_temp_high",
                    caps.normalize(high).unwrap_or(high),
                    caps,
                )
            }
            _ => false,
        };
        if !ok {
            return false;
        }
    }
    true
}

/// L'intention vue d'un appareil : ce qu'il faut renvoyer pour le remettre
/// dans cet état (instantané avant un coup de chaud).
#[must_use]
pub fn snapshot(state: &State) -> Option<Intent> {
    if is_unavailable(Some(state)) {
        return None;
    }
    if state.state() == "off" {
        return Some(Intent::off());
    }
    let text = |name: &str| {
        attribute(state, name)
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    let number = |name: &str| attribute(state, name).and_then(Value::as_f64);
    let preset = text("preset_mode").filter(|p| p != "none");
    // Un appareil sur son propre programme : rien à remettre, le planning
    // ne renvoie jamais ce préréglage.
    if preset
        .as_deref()
        .is_some_and(|p| DEVICE_SCHEDULE_PRESETS.contains(&p))
    {
        return None;
    }
    let mut intent = Intent::off();
    intent.hvac_mode = Some(state.state().to_owned());
    intent.preset_mode = preset;
    intent.fan_mode = text("fan_mode");
    intent.swing_mode = text("swing_mode");
    intent.swing_horizontal_mode = text("swing_horizontal_mode");
    match (
        number("temperature"),
        number("target_temp_low"),
        number("target_temp_high"),
    ) {
        (Some(t), _, _) => {
            intent.action = Action::SetTemperature;
            intent.temperature = Some(t);
        }
        (None, Some(low), Some(high)) => {
            intent.action = Action::SetTemperature;
            intent.target_temp_low = Some(low);
            intent.target_temp_high = Some(high);
        }
        _ => {
            intent.action = Action::SetHvacMode;
            intent.preset_mode = None;
            intent.fan_mode = None;
            intent.swing_mode = None;
            intent.swing_horizontal_mode = None;
        }
    }
    // Les modes de Velair seulement (les blocs refusent les autres).
    if !crate::model::HVAC_MODES.contains(&state.state()) {
        intent.hvac_mode = None;
        if intent.action == Action::SetHvacMode {
            return None;
        }
    }
    Some(intent)
}

/// Un appareil d'une zone : son identifiant, ses capacités, son état.
pub type Target = (String, Capabilities, Option<std::sync::Arc<State>>);

/// Les appels de tous les appareils d'une zone, membre par membre.
pub fn plan_zone(targets: &[Target], intent: &Intent) -> Result<Vec<Call>, String> {
    let mut calls = Vec::new();
    for (entity, caps, state) in targets {
        calls.extend(
            plan_entity(entity, intent, caps, state.as_deref())
                .map_err(|e| format!("{entity} : {e}"))?,
        );
    }
    Ok(calls)
}

/// Tous les appareils de la zone sont-ils dans l'état voulu ?
#[must_use]
pub fn matches_zone(targets: &[Target], intent: &Intent) -> bool {
    targets
        .iter()
        .all(|(_, caps, state)| matches_entity(intent, caps, state.as_deref()))
}

/// Un appareil de la zone est-il indisponible ?
#[must_use]
pub fn any_unavailable(targets: &[Target]) -> bool {
    targets
        .iter()
        .any(|(_, _, state)| is_unavailable(state.as_deref()))
}

/// Où en est l'envoi d'une zone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    /// Rien d'envoyé encore.
    Idle,
    /// Zone en observation : l'ordre aurait été envoyé.
    Observing,
    /// Appels en cours.
    Sending,
    /// Accepté et confirmé.
    Success,
    /// Renvoi en cours (numéro dans `retry_count`).
    Retrying,
    /// Confirmé après au moins un renvoi.
    Recovered,
    /// L'appareil n'a jamais montré la valeur voulue.
    Unconfirmed,
    /// Les appels ont échoué jusqu'au bout.
    Exhausted,
    /// Un appel a échoué (un renvoi suivra).
    Failed,
    /// Appareil indisponible : l'envoi reprendra à son retour.
    Unavailable,
    /// Remplacé par un ordre plus récent.
    Cancelled,
    /// L'appareil ne comprend pas l'intention.
    InvalidIntent,
}

impl Status {
    /// Le code (API, événements).
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Observing => "observing",
            Self::Sending => "sending",
            Self::Success => "success",
            Self::Retrying => "retrying",
            Self::Recovered => "recovered",
            Self::Unconfirmed => "unconfirmed",
            Self::Exhausted => "exhausted",
            Self::Failed => "failed",
            Self::Unavailable => "unavailable",
            Self::Cancelled => "cancelled",
            Self::InvalidIntent => "invalid_intent",
        }
    }

    /// L'état de `sensor.climat_<zone>_envoi`.
    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Self::Idle => "inactif",
            Self::Observing => "observation",
            Self::Sending => "envoi",
            Self::Success => "réussi",
            Self::Retrying => "nouvel essai",
            Self::Recovered => "rétabli",
            Self::Unconfirmed => "non confirmé",
            Self::Exhausted => "épuisé",
            Self::Failed => "échec",
            Self::Unavailable => "indisponible",
            Self::Cancelled => "annulé",
            Self::InvalidIntent => "intention invalide",
        }
    }
}

/// Ce que l'envoi d'une zone retient (publié par `_envoi` et l'API).
#[derive(Debug, Clone, PartialEq)]
pub struct Report {
    pub status: Status,
    pub source: Option<String>,
    pub updated_at: Option<Timestamp>,
    pub retry_count: u8,
    pub last_error: Option<(Timestamp, String)>,
    pub last_accepted: Option<(Timestamp, Intent)>,
    /// En observation : ce qui serait parti.
    pub would_send: Option<Vec<Call>>,
}

impl Default for Report {
    fn default() -> Self {
        Self {
            status: Status::Idle,
            source: None,
            updated_at: None,
            retry_count: 0,
            last_error: None,
            last_accepted: None,
            would_send: None,
        }
    }
}

impl Report {
    /// La forme JSON (API et attributs).
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "status": self.status.as_str(),
            "source": self.source,
            "updated_at": self.updated_at.map(|t| t.to_string()),
            "retry_count": self.retry_count,
            "last_error_at": self.last_error.as_ref().map(|(t, _)| t.to_string()),
            "last_error": self.last_error.as_ref().map(|(_, e)| e),
            "last_accepted_at": self.last_accepted.as_ref().map(|(t, _)| t.to_string()),
            "last_accepted": self.last_accepted.as_ref().map(|(_, i)| i),
            "would_send": self.would_send.as_ref().map(|calls| calls
                .iter()
                .map(|c| json!({"entity_id": c.entity_id, "service": format!("climate.{}", c.service), "data": c.data}))
                .collect::<Vec<_>>()),
        })
    }
}

#[cfg(test)]
mod tests {
    use ha_core::{Core, EntityId};
    use serde_json::json;

    use super::*;

    fn state(value: &str, attributes: Value) -> std::sync::Arc<State> {
        let core = Core::new();
        let id = EntityId::new("climate.rdc").unwrap();
        let Value::Object(map) = attributes else {
            unreachable!()
        };
        core.states.set(id.clone(), value, map).unwrap();
        core.states.get(&id).unwrap()
    }

    fn somfy(value: &str, preset: &str) -> std::sync::Arc<State> {
        state(
            value,
            json!({
                "temperature": 19.5, "preset_mode": preset,
                "hvac_modes": ["off", "heat"], "preset_modes": ["confort", "eco", "programme"],
                "min_temp": 7, "max_temp": 30, "target_temp_step": 0.5
            }),
        )
    }

    fn services(calls: &[Call]) -> Vec<&str> {
        calls.iter().map(|c| c.service).collect()
    }

    #[test]
    fn a_preset_is_sent_only_when_it_differs() {
        let s = somfy("heat", "confort");
        let caps = Capabilities::of(Some(&s));
        let calls = plan_entity("climate.rdc", &Intent::preset("eco"), &caps, Some(&s)).unwrap();
        assert_eq!(services(&calls), ["set_preset_mode"]);
        assert_eq!(calls[0].data["preset_mode"], json!("eco"));
        assert_eq!(
            plan_entity("climate.rdc", &Intent::preset("confort"), &caps, Some(&s)).unwrap(),
            []
        );
        assert!(matches_entity(&Intent::preset("confort"), &caps, Some(&s)));
        assert!(!matches_entity(&Intent::preset("eco"), &caps, Some(&s)));
        assert!(plan_entity("climate.rdc", &Intent::preset("nuit"), &caps, Some(&s)).is_err());
    }

    #[test]
    fn mode_then_options_then_temperature() {
        let s = somfy("off", "eco");
        let caps = Capabilities::of(Some(&s));
        let mut intent = Intent::temperature(20.2);
        intent.preset_mode = Some("confort".into());
        let calls = plan_entity("climate.rdc", &intent, &caps, Some(&s)).unwrap();
        assert_eq!(
            services(&calls),
            ["set_hvac_mode", "set_preset_mode", "set_temperature"]
        );
        assert_eq!(calls[0].data["hvac_mode"], json!("heat"));
        assert_eq!(calls[2].data["temperature"], json!(20.0));
        // Consigne seule : rien sur un appareil arrêté.
        intent.preset_mode = None;
        intent.temperature_only = true;
        assert_eq!(
            plan_entity("climate.rdc", &intent, &caps, Some(&s)).unwrap(),
            []
        );
        // Arrêt.
        let on = somfy("heat", "eco");
        let calls = plan_entity("climate.rdc", &Intent::off(), &caps, Some(&on)).unwrap();
        assert_eq!(services(&calls), ["set_hvac_mode"]);
        assert_eq!(calls[0].data["hvac_mode"], json!("off"));
    }

    #[test]
    fn a_snapshot_brings_the_device_back() {
        let s = somfy("heat", "eco");
        let intent = snapshot(&s).unwrap();
        assert_eq!(intent.hvac_mode.as_deref(), Some("heat"));
        assert_eq!(intent.preset_mode.as_deref(), Some("eco"));
        let caps = Capabilities::of(Some(&s));
        assert!(matches_entity(&intent, &caps, Some(&s)));
        assert_eq!(snapshot(&somfy("off", "eco")), Some(Intent::off()));
    }
}
