//! Les changements faits **hors du planning** (spécification §3, décision 4
//! de l'architecture).
//!
//! Deux cas :
//!
//! - un **ordre sur le bus** (`climate.*` d'une zone gérée) qui ne vient pas
//!   du moteur : tableau de bord, automatisation, Assist… Le moteur
//!   reconnaît les siens à leur numéro d'ordre ; pour les autres,
//!   [`Tracker::foreign_order`] ouvre une fenêtre de 120 s pendant laquelle
//!   les changements d'état de l'appareil sont « externes » ;
//! - un **changement d'état sans ordre** : geste sur l'appareil, ou dans
//!   l'appli du fabricant. Les fenêtres de Velair servent ici :
//!   [`Tracker::sent`] note ce que le moteur attend, valable 120 s après la
//!   fin de la séquence, et 45 s de « stabilisation » pendant lesquelles
//!   tout écho sur un champ commandé est à lui.
//!
//! Champs comparés : le mode (l'état), `temperature`, `target_temp_low`,
//! `target_temp_high`, et (écart voulu par rapport à Velair) `preset_mode`,
//! puisque les zones Somfy se pilotent par préréglage. Un changement de
//! consigne qui suit un changement de mode ou de préréglage commandé par le
//! moteur lui est attribué (Somfy change la consigne affichée avec le
//! préréglage).

use std::time::Duration;

use ha_core::State;
use serde_json::Value;
use tokio::time::Instant;

use crate::capabilities::is_unavailable;
use crate::delivery::Call;

/// Durée de vie de ce que le moteur attend.
pub const EXPECTED_TIMEOUT: Duration = Duration::from_mins(2);
/// Stabilisation : tout écho sur un champ commandé est au moteur.
pub const SETTLING: Duration = Duration::from_secs(45);
/// Après un ordre étranger, les changements de l'appareil sont externes.
pub const FOREIGN_WINDOW: Duration = Duration::from_mins(2);
/// Attentes gardées par appareil, au plus.
const MAX_EXPECTED: usize = 32;

/// Les champs suivis.
pub const FIELDS: [&str; 5] = [
    "hvac_mode",
    "temperature",
    "target_temp_low",
    "target_temp_high",
    "preset_mode",
];

const TEMPERATURES: [&str; 3] = ["temperature", "target_temp_low", "target_temp_high"];

#[derive(Debug, Clone, PartialEq)]
enum Wanted {
    Text(String),
    Number(f64),
    /// `turn_on` : tout sauf `off`.
    NotOff,
}

#[derive(Debug, Clone)]
struct Expected {
    field: &'static str,
    wanted: Wanted,
    /// Fin de validité (120 s après la fin de la séquence).
    until: Instant,
    /// Fin de la stabilisation (45 s après la fin de la séquence).
    settle_until: Instant,
}

/// Un champ changé hors du planning.
#[derive(Debug, Clone, PartialEq)]
pub struct Change {
    pub field: &'static str,
    pub previous: Value,
    pub current: Value,
}

/// Ce que le moteur sait d'un appareil.
#[derive(Debug, Clone, Default)]
pub struct Tracker {
    expected: Vec<Expected>,
    /// Une séquence est en cours : tous ses échos sont au moteur.
    sending: bool,
    foreign_until: Option<Instant>,
}

/// La valeur d'un champ dans un état.
fn field(state: &State, name: &str) -> Value {
    if name == "hvac_mode" {
        return Value::String(state.state().to_owned());
    }
    state.attributes().get(name).cloned().unwrap_or(Value::Null)
}

fn same(a: &Value, b: &Value, tolerance: f64) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(x), Some(y)) => (x - y).abs() <= tolerance,
        _ => a == b,
    }
}

impl Tracker {
    /// Le moteur publie cet appel : on note ce qu'il attend.
    pub fn sent(&mut self, call: &Call, now: Instant) {
        self.sending = true;
        // L'ordre du moteur prend la suite d'un ordre étranger : son écho est
        // de nouveau reconnu (sinon une reprise du planning, juste après un
        // geste à la main, repasserait pour un geste).
        self.foreign_until = None;
        let far = now + EXPECTED_TIMEOUT;
        let mut expect = |field: &'static str, wanted: Wanted| {
            self.expected.retain(|e| e.field != field);
            self.expected.push(Expected {
                field,
                wanted,
                until: far,
                settle_until: far,
            });
        };
        let text = |name: &str| {
            call.data
                .get(name)
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        match call.service {
            "turn_off" => expect("hvac_mode", Wanted::Text("off".into())),
            "turn_on" => expect("hvac_mode", Wanted::NotOff),
            "set_hvac_mode" => {
                if let Some(mode) = text("hvac_mode") {
                    expect("hvac_mode", Wanted::Text(mode));
                }
            }
            "set_preset_mode" => {
                if let Some(preset) = text("preset_mode") {
                    expect("preset_mode", Wanted::Text(preset));
                }
            }
            "set_temperature" => {
                for name in TEMPERATURES {
                    if let Some(value) = call.data.get(name).and_then(Value::as_f64) {
                        expect(name, Wanted::Number(value));
                    }
                }
            }
            _ => {}
        }
        if self.expected.len() > MAX_EXPECTED {
            let extra = self.expected.len() - MAX_EXPECTED;
            self.expected.drain(..extra);
        }
    }

    /// La séquence est finie : les fenêtres partent de maintenant.
    pub fn sequence_done(&mut self, now: Instant) {
        self.sending = false;
        for expected in &mut self.expected {
            expected.until = expected.until.min(now + EXPECTED_TIMEOUT);
            expected.settle_until = expected.settle_until.min(now + SETTLING);
        }
    }

    /// Un ordre qui ne vient pas du moteur vise cet appareil.
    pub fn foreign_order(&mut self, now: Instant) {
        self.foreign_until = Some(now + FOREIGN_WINDOW);
    }

    /// Oublie ce qui a expiré.
    fn expire(&mut self, now: Instant) {
        self.expected.retain(|e| e.until > now);
        if self.foreign_until.is_some_and(|t| t <= now) {
            self.foreign_until = None;
        }
    }

    /// Le changement `old` → `new` : les champs changés **hors du
    /// planning** (vide si tout est au moteur, ou si rien de suivi ne
    /// change). `step` : le pas de consigne de l'appareil.
    pub fn classify(
        &mut self,
        old: &State,
        new: &State,
        now: Instant,
        step: Option<f64>,
    ) -> Vec<Change> {
        self.expire(now);
        if is_unavailable(Some(old)) || is_unavailable(Some(new)) {
            return Vec::new();
        }
        let tolerance = step.unwrap_or(0.1).max(0.001) / 2.0 + 1e-6;
        let changes: Vec<Change> = FIELDS
            .iter()
            .filter_map(|name| {
                let (previous, current) = (field(old, name), field(new, name));
                (!same(&previous, &current, tolerance)).then_some(Change {
                    field: name,
                    previous,
                    current,
                })
            })
            .collect();
        if changes.is_empty() {
            return changes;
        }
        if self.foreign_until.is_some() {
            return changes;
        }
        let mode_or_preset_commanded = self
            .expected
            .iter()
            .any(|e| e.field == "hvac_mode" || e.field == "preset_mode");
        changes
            .into_iter()
            .filter(|change| !self.ours(change, now, tolerance, mode_or_preset_commanded))
            .collect()
    }

    fn ours(
        &self,
        change: &Change,
        now: Instant,
        tolerance: f64,
        mode_or_preset_commanded: bool,
    ) -> bool {
        let expected: Vec<&Expected> = self
            .expected
            .iter()
            .filter(|e| e.field == change.field)
            .collect();
        // 1. Une attente vivante correspond.
        let matching = expected.iter().any(|e| match &e.wanted {
            Wanted::Text(text) => change.current.as_str() == Some(text.as_str()),
            Wanted::Number(value) => change
                .current
                .as_f64()
                .is_some_and(|v| (v - value).abs() <= tolerance),
            Wanted::NotOff => change.current.as_str().is_some_and(|s| s != "off"),
        });
        // 2. Envoi en cours, ou stabilisation sur ce champ.
        let settling =
            !expected.is_empty() && (self.sending || expected.iter().any(|e| e.settle_until > now));
        // 3. Une consigne qui suit un mode ou un préréglage commandé.
        let side_effect =
            TEMPERATURES.contains(&change.field) && expected.is_empty() && mode_or_preset_commanded;
        matching || settling || side_effect
    }
}

#[cfg(test)]
mod tests {
    use ha_core::{Attributes, Core, EntityId};
    use serde_json::json;

    use super::*;

    fn state(value: &str, preset: &str, temperature: f64) -> std::sync::Arc<State> {
        let core = Core::new();
        let id = EntityId::new("climate.rdc").unwrap();
        let Value::Object(map) = json!({"preset_mode": preset, "temperature": temperature}) else {
            unreachable!()
        };
        core.states.set(id.clone(), value, map).unwrap();
        core.states.get(&id).unwrap()
    }

    fn call(service: &'static str, data: Value) -> Call {
        let Value::Object(data) = data else {
            unreachable!()
        };
        Call {
            entity_id: "climate.rdc".into(),
            service,
            data: Attributes::from_iter(data),
        }
    }

    fn fields(changes: &[Change]) -> Vec<&str> {
        changes.iter().map(|c| c.field).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn our_own_echo_is_not_a_manual_change() {
        let mut tracker = Tracker::default();
        let now = Instant::now();
        tracker.sent(&call("set_preset_mode", json!({"preset_mode": "eco"})), now);
        tracker.sequence_done(now);
        let before = state("heat", "confort", 19.0);
        // Somfy change le préréglage, et la consigne affichée avec.
        let after = state("heat", "eco", 18.0);
        let later = now + Duration::from_secs(30);
        assert_eq!(tracker.classify(&before, &after, later, Some(0.5)), []);
    }

    #[tokio::test(start_paused = true)]
    async fn our_echo_is_recognised_again_right_after_a_foreign_order() {
        let mut tracker = Tracker::default();
        let now = Instant::now();
        // Quelqu'un passe en confort, puis demande aussitôt la reprise du
        // planning : le moteur renvoie éco.
        tracker.foreign_order(now);
        let eco = state("heat", "eco", 16.0);
        let confort = state("heat", "confort", 19.0);
        let soon = now + Duration::from_secs(1);
        assert_eq!(
            fields(&tracker.classify(&eco, &confort, soon, Some(0.5))),
            ["temperature", "preset_mode"]
        );
        let resumed = now + Duration::from_secs(20);
        tracker.sent(
            &call("set_preset_mode", json!({"preset_mode": "eco"})),
            resumed,
        );
        tracker.sequence_done(resumed);
        let answer_at = resumed + Duration::from_secs(5);
        assert_eq!(tracker.classify(&confort, &eco, answer_at, Some(0.5)), []);
        // Plus tard, un nouveau geste est de nouveau un geste.
        let later = resumed + Duration::from_mins(3);
        assert_eq!(
            fields(&tracker.classify(&eco, &confort, later, Some(0.5))),
            ["temperature", "preset_mode"]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_gesture_on_the_device_is_external() {
        let mut tracker = Tracker::default();
        let now = Instant::now();
        let before = state("heat", "eco", 18.0);
        let after = state("heat", "confort", 19.0);
        let changes = tracker.classify(&before, &after, now, Some(0.5));
        assert_eq!(fields(&changes), ["temperature", "preset_mode"]);
        // Après une fenêtre expirée, même un champ commandé est externe.
        tracker.sent(&call("set_preset_mode", json!({"preset_mode": "eco"})), now);
        tracker.sequence_done(now);
        let later = now + Duration::from_mins(3);
        let changes = tracker.classify(&after, &before, later, Some(0.5));
        assert_eq!(fields(&changes), ["temperature", "preset_mode"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_foreign_order_makes_the_echo_external() {
        let mut tracker = Tracker::default();
        let now = Instant::now();
        tracker.foreign_order(now);
        let before = state("heat", "eco", 18.0);
        let after = state("off", "eco", 18.0);
        let changes = tracker.classify(&before, &after, now + Duration::from_secs(5), Some(0.5));
        assert_eq!(fields(&changes), ["hvac_mode"]);
        // Une valeur différente de l'attendue, après la stabilisation.
        let mut tracker = Tracker::default();
        tracker.sent(&call("set_temperature", json!({"temperature": 20.0})), now);
        tracker.sequence_done(now);
        let a = state("heat", "eco", 18.0);
        let b = state("heat", "eco", 19.0);
        assert_eq!(
            tracker.classify(&a, &b, now + Duration::from_secs(10), Some(0.5)),
            []
        );
        let changes = tracker.classify(&a, &b, now + Duration::from_secs(60), Some(0.5));
        assert_eq!(fields(&changes), ["temperature"]);
    }
}
