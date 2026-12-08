//! Ce que sait faire un `climate.*`, d'après ses attributs : modes,
//! préréglages, options, bornes et pas de consigne, consigne simple ou
//! plage (spécification §1.12, §4.5, §4.6).
//!
//! Sert à refuser un bloc que l'appareil ne comprendrait pas (un préréglage
//! inconnu d'une zone Somfy, une plage sur un radiateur…) et à aligner une
//! consigne sur la grille de l'appareil avant l'envoi.

use ha_core::State;
use serde_json::{Value, json};

use crate::model::{Action, DEVICE_SCHEDULE_PRESETS, Intent};

/// Bornes par défaut quand l'appareil n'en publie pas (ou des bornes
/// incohérentes).
pub const DEFAULT_MIN: f64 = 5.0;
pub const DEFAULT_MAX: f64 = 35.0;
/// `supported_features` : consigne simple.
const FEATURE_TARGET: u64 = 1;
/// `supported_features` : plage de consigne.
const FEATURE_RANGE: u64 = 2;

/// Le format de consigne accepté.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetFormat {
    /// `temperature` seule.
    Single,
    /// `target_temp_low` + `target_temp_high` seulement.
    Range,
    /// Les deux.
    Mixed,
    /// Aucune consigne (préréglages seuls), ou appareil indisponible.
    Unknown,
}

impl TargetFormat {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Single => "single",
            Self::Range => "range",
            Self::Mixed => "mixed",
            Self::Unknown => "unknown",
        }
    }
}

/// Les capacités d'un appareil (ou d'un groupe : leur intersection).
#[derive(Debug, Clone, PartialEq)]
pub struct Capabilities {
    pub available: bool,
    pub hvac_modes: Vec<String>,
    pub preset_modes: Vec<String>,
    pub fan_modes: Vec<String>,
    pub swing_modes: Vec<String>,
    pub swing_horizontal_modes: Vec<String>,
    pub min_temp: f64,
    pub max_temp: f64,
    /// Le pas de consigne publié.
    pub step: Option<f64>,
    pub format: TargetFormat,
}

fn strings(state: &State, name: &str) -> Vec<String> {
    state
        .attributes()
        .get(name)
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn number(state: &State, name: &str) -> Option<f64> {
    state
        .attributes()
        .get(name)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
}

/// Un état « indisponible » ou « inconnu ».
#[must_use]
pub fn is_unavailable(state: Option<&State>) -> bool {
    state.is_none_or(|s| matches!(s.state(), "unavailable" | "unknown" | ""))
}

impl Capabilities {
    /// Rien n'est connu de l'appareil.
    #[must_use]
    pub fn unknown() -> Self {
        Self {
            available: false,
            hvac_modes: Vec::new(),
            preset_modes: Vec::new(),
            fan_modes: Vec::new(),
            swing_modes: Vec::new(),
            swing_horizontal_modes: Vec::new(),
            min_temp: DEFAULT_MIN,
            max_temp: DEFAULT_MAX,
            step: None,
            format: TargetFormat::Unknown,
        }
    }

    /// Les capacités publiées par un `climate.*`.
    #[must_use]
    pub fn of(state: Option<&State>) -> Self {
        let Some(state) = state else {
            return Self::unknown();
        };
        let (mut min, mut max) = (
            number(state, "min_temp").unwrap_or(DEFAULT_MIN),
            number(state, "max_temp").unwrap_or(DEFAULT_MAX),
        );
        if min >= max {
            (min, max) = (DEFAULT_MIN, DEFAULT_MAX);
        }
        let attributes = state.attributes();
        let format =
            if let Some(mask) = attributes.get("supported_features").and_then(Value::as_u64) {
                match (mask & FEATURE_TARGET != 0, mask & FEATURE_RANGE != 0) {
                    (true, true) => TargetFormat::Mixed,
                    (true, false) => TargetFormat::Single,
                    (false, true) => TargetFormat::Range,
                    (false, false) => TargetFormat::Unknown,
                }
            } else {
                let single = attributes.contains_key("temperature");
                let range = attributes.contains_key("target_temp_low")
                    || attributes.contains_key("target_temp_high");
                match (single, range) {
                    (true, true) => TargetFormat::Mixed,
                    (true, false) => TargetFormat::Single,
                    (false, true) => TargetFormat::Range,
                    (false, false) => TargetFormat::Unknown,
                }
            };
        Self {
            available: !is_unavailable(Some(state)),
            hvac_modes: strings(state, "hvac_modes"),
            // Sans le préréglage qui rend la main au programme de l'appareil :
            // le planning ne le propose pas et le refuse.
            preset_modes: strings(state, "preset_modes")
                .into_iter()
                .filter(|preset| !DEVICE_SCHEDULE_PRESETS.contains(&preset.as_str()))
                .collect(),
            fan_modes: strings(state, "fan_modes"),
            swing_modes: strings(state, "swing_modes"),
            swing_horizontal_modes: strings(state, "swing_horizontal_modes"),
            min_temp: min,
            max_temp: max,
            step: number(state, "target_temp_step").filter(|s| *s > 0.0),
            format,
        }
    }

    /// L'intersection de plusieurs appareils (groupe de pièce, §4.4).
    #[must_use]
    pub fn group(members: &[Self]) -> Self {
        let Some((first, rest)) = members.split_first() else {
            return Self::unknown();
        };
        let mut result = first.clone();
        for other in rest {
            result.available &= other.available;
            for (mine, theirs) in [
                (&mut result.hvac_modes, &other.hvac_modes),
                (&mut result.preset_modes, &other.preset_modes),
                (&mut result.fan_modes, &other.fan_modes),
                (&mut result.swing_modes, &other.swing_modes),
                (
                    &mut result.swing_horizontal_modes,
                    &other.swing_horizontal_modes,
                ),
            ] {
                mine.retain(|m| theirs.contains(m));
            }
            result.min_temp = result.min_temp.max(other.min_temp);
            result.max_temp = result.max_temp.min(other.max_temp);
            result.step = match (result.step, other.step) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            };
            result.format = match (result.format, other.format) {
                (a, b) if a == b => a,
                (TargetFormat::Mixed, other) | (other, TargetFormat::Mixed) => other,
                _ => TargetFormat::Unknown,
            };
        }
        result
    }

    fn accepts_single(&self) -> bool {
        matches!(self.format, TargetFormat::Single | TargetFormat::Mixed)
    }

    fn accepts_range(&self) -> bool {
        matches!(self.format, TargetFormat::Range | TargetFormat::Mixed)
    }

    /// L'appareil comprend-il cette intention ? Les listes vides (appareil
    /// inconnu) ne refusent rien, sauf une liste de préréglages vide pour
    /// un appareil connu.
    pub fn check(&self, intent: &Intent) -> Result<(), String> {
        let known = self.available || !self.hvac_modes.is_empty();
        if !known {
            return Ok(());
        }
        let one_of = |label: &str, value: &Option<String>, list: &[String]| -> Result<(), String> {
            match value {
                Some(value) if !list.iter().any(|m| m == value) => Err(if list.is_empty() {
                    format!("l'appareil n'a pas de {label}")
                } else {
                    format!(
                        "{label} « {value} » inconnu de l'appareil (permis : {})",
                        list.join(", ")
                    )
                }),
                _ => Ok(()),
            }
        };
        one_of("mode", &intent.hvac_mode, &self.hvac_modes)?;
        one_of("préréglage", &intent.preset_mode, &self.preset_modes)?;
        one_of("ventilation", &intent.fan_mode, &self.fan_modes)?;
        one_of("oscillation", &intent.swing_mode, &self.swing_modes)?;
        one_of(
            "oscillation horizontale",
            &intent.swing_horizontal_mode,
            &self.swing_horizontal_modes,
        )?;
        if intent.action == Action::SetTemperature {
            if intent.temperature.is_some() && !self.accepts_single() {
                return Err("l'appareil n'accepte pas de consigne simple".into());
            }
            if intent.target_temp_low.is_some() && !self.accepts_range() {
                return Err("l'appareil n'accepte pas de plage de consigne".into());
            }
            for value in [
                intent.temperature,
                intent.target_temp_low,
                intent.target_temp_high,
            ]
            .into_iter()
            .flatten()
            {
                self.normalize(value)?;
            }
        }
        Ok(())
    }

    /// Aligne une consigne sur la grille de l'appareil (ancrée à `min`),
    /// ou la refuse hors de `[min − pas/2, max + pas/2]`.
    pub fn normalize(&self, value: f64) -> Result<f64, String> {
        let (min, max) = (self.min_temp, self.max_temp);
        let Some(step) = self.step else {
            if value < min || value > max {
                return Err(format!(
                    "{value} °C hors des bornes de l'appareil ({min} à {max} °C)"
                ));
            }
            return Ok(round6(value));
        };
        if value < min - step / 2.0 || value > max + step / 2.0 {
            return Err(format!(
                "{value} °C hors des bornes de l'appareil ({min} à {max} °C)"
            ));
        }
        let n = ((value - min) / step + 0.5 + 1e-9).floor();
        let last = ((max - min) / step + 1e-9).floor();
        Ok(round6(min + n.min(last).max(0.0) * step))
    }

    /// La forme JSON (`GET /api/climat`).
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "available": self.available,
            "hvac_modes": self.hvac_modes,
            "preset_modes": self.preset_modes,
            "fan_modes": self.fan_modes,
            "swing_modes": self.swing_modes,
            "swing_horizontal_modes": self.swing_horizontal_modes,
            "min_temp": self.min_temp,
            "max_temp": self.max_temp,
            "target_temp_step": self.step,
            "target_format": self.format.as_str(),
        })
    }
}

fn round6(value: f64) -> f64 {
    (value * 1e6).round() / 1e6
}

#[cfg(test)]
mod tests {
    use ha_core::{Core, EntityId};
    use serde_json::json;

    use super::*;

    fn state(attributes: Value) -> std::sync::Arc<State> {
        let core = Core::new();
        let id = EntityId::new("climate.rdc").unwrap();
        let Value::Object(map) = attributes else {
            unreachable!()
        };
        core.states.set(id.clone(), "heat", map).unwrap();
        core.states.get(&id).unwrap()
    }

    fn somfy() -> Capabilities {
        Capabilities::of(Some(&state(json!({
            "temperature": 19.5,
            "hvac_modes": ["off", "heat"],
            "preset_modes": ["confort", "eco", "programme"],
            "min_temp": 7, "max_temp": 30, "target_temp_step": 0.5
        }))))
    }

    #[test]
    fn a_somfy_zone_accepts_its_presets_only() {
        let caps = somfy();
        assert_eq!(caps.format, TargetFormat::Single);
        caps.check(&Intent::preset("eco")).unwrap();
        // « programme » rend la main au thermostat : ni proposé, ni accepté.
        assert_eq!(caps.preset_modes, vec!["confort", "eco"]);
        assert!(caps.check(&Intent::preset("programme")).is_err());
        assert!(
            caps.check(&Intent::preset("nuit"))
                .unwrap_err()
                .contains("inconnu")
        );
        caps.check(&Intent::temperature(20.0)).unwrap();
        assert!(caps.check(&Intent::temperature(40.0)).is_err());
        let mut range = Intent::temperature(20.0);
        range.temperature = None;
        range.target_temp_low = Some(18.0);
        range.target_temp_high = Some(22.0);
        assert!(caps.check(&range).is_err());
        let mut cool = Intent::temperature(20.0);
        cool.hvac_mode = Some("cool".into());
        assert!(caps.check(&cool).is_err());
    }

    #[test]
    fn temperatures_snap_to_the_grid() {
        let caps = somfy();
        assert!((caps.normalize(19.3).unwrap() - 19.5).abs() < 1e-9);
        assert!((caps.normalize(19.2).unwrap() - 19.0).abs() < 1e-9);
        assert!((caps.normalize(30.2).unwrap() - 30.0).abs() < 1e-9);
        assert!(caps.normalize(30.3).is_err());
        assert!(caps.normalize(6.7).is_err());
    }

    #[test]
    fn groups_keep_what_every_member_knows() {
        let mut other = somfy();
        other.preset_modes = vec!["eco".into(), "confort".into()];
        other.min_temp = 10.0;
        let group = Capabilities::group(&[somfy(), other]);
        assert_eq!(group.preset_modes, vec!["confort", "eco"]);
        assert!((group.min_temp - 10.0).abs() < 1e-9);
    }

    #[test]
    fn an_unknown_device_refuses_nothing() {
        Capabilities::of(None)
            .check(&Intent::preset("nuit"))
            .unwrap();
    }
}
