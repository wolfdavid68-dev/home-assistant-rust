//! Le document enregistré : zones, plannings, modèles de journée,
//! préréglages de bloc, profils, modes de la maison, forçages et réglages.
//!
//! Tout passe par [`Document::validate`] avant d'être enregistré : un champ
//! inconnu, une heure en double, une température hors bornes ou une référence
//! vers un profil disparu sont refusés avec un message en français qui dit
//! où est l'erreur.
//!
//! La forme JSON suit celle de Velair (spécification §1), en plus simple là
//! où Velair garde des champs de compatibilité :
//!
//! ```json
//! {
//!   "zones": {
//!     "climate.rdc": {
//!       "observe_only": true,
//!       "schedule": {
//!         "monday": {"blocks": [
//!           {"start": "06:15", "action": "set_climate_options", "preset_mode": "confort"},
//!           {"start": "21:30", "action": "set_climate_options", "preset_mode": "eco"}
//!         ]}
//!       }
//!     }
//!   },
//!   "global": {"mode": "auto", "base_profile_ids": []}
//! }
//! ```

use std::collections::{BTreeMap, BTreeSet};

use ha_core::EntityId;
use jiff::Timestamp;
use jiff::civil::Weekday;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

use crate::time::{Hm, WEEKDAYS, ts, weekday_index, weekday_key};
use crate::{comfort, planned_return, preheat, room};

/// Version du schéma du document.
pub const SCHEMA_VERSION: u32 = 1;
/// La raison de pause réservée au réglage manuel.
pub const MANUAL_PAUSE_ID: &str = "climat.manual_adjustment";
/// Durées (coup de chaud, pause, réglage manuel) : une semaine au plus.
pub const MAX_DURATION_MINUTES: u32 = 10_080;
/// Les modes de chauffage qu'un bloc peut demander (`off` passe par
/// `turn_off`).
pub const HVAC_MODES: [&str; 6] = ["heat", "cool", "heat_cool", "auto", "dry", "fan_only"];

/// Les préréglages qui rendent la main au programme interne de l'appareil
/// (« programme » sur les thermostats Somfy). Le planning ne s'en sert
/// jamais : il est refusé dans un bloc comme dans un service, et n'est pas
/// proposé parmi les capacités d'une zone.
pub const DEVICE_SCHEDULE_PRESETS: [&str; 1] = ["programme"];
/// Noms réservés aux choix du sélecteur de mode.
pub const RESERVED_MODE_NAMES: [&str; 8] = [
    "default",
    "manual",
    "défaut",
    "defaut",
    "manuel",
    "predeterminado",
    "unknown",
    "unavailable",
];

#[expect(
    clippy::trivially_copy_pass_by_ref,
    reason = "signature imposée par `skip_serializing_if`"
)]
fn is_false(value: &bool) -> bool {
    !*value
}

fn yes() -> bool {
    true
}

// ---------------------------------------------------------------------------
// Blocs
// ---------------------------------------------------------------------------

/// Ce que fait un bloc.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    /// Une consigne (ou une plage), avec éventuellement un mode et des options.
    SetTemperature,
    /// Un mode seul (`heat`, `cool`…).
    SetHvacMode,
    /// Des options seules : préréglage (`preset_mode`), ventilation…
    SetClimateOptions,
    /// Arrêt.
    TurnOff,
}

impl Action {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SetTemperature => "set_temperature",
            Self::SetHvacMode => "set_hvac_mode",
            Self::SetClimateOptions => "set_climate_options",
            Self::TurnOff => "turn_off",
        }
    }
}

/// Les réglages d'un bloc, sans son heure : ce que portent aussi les
/// préréglages de bloc et les affectations d'un jour lié à un modèle.
///
/// Soit une **référence** (`preset_key` seul), soit des réglages complets
/// (spécification §1.3). Les champs sont à plat, comme dans Velair.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BlockConfig {
    /// `set_temperature` si absent (sauf référence).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<Action>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_temp_low: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_temp_high: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hvac_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fan_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub swing_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub swing_horizontal_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub humidity: Option<f64>,
    /// N'envoie que la consigne, sans jamais toucher au mode.
    #[serde(skip_serializing_if = "is_false")]
    pub temperature_only: bool,
    /// Référence vers un préréglage de bloc ; aucun autre champ alors.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_key: Option<String>,
}

impl BlockConfig {
    /// Un bloc « préréglage du thermostat » : `set_climate_options` avec
    /// `preset_mode` (les zones Somfy se pilotent ainsi).
    #[must_use]
    pub fn preset(preset_mode: &str) -> Self {
        Self {
            action: Some(Action::SetClimateOptions),
            preset_mode: Some(preset_mode.to_owned()),
            ..Self::default()
        }
    }

    /// Un bloc « consigne ».
    #[must_use]
    pub fn temperature(temperature: f64) -> Self {
        Self {
            temperature: Some(temperature),
            ..Self::default()
        }
    }

    /// Un bloc « arrêt ».
    #[must_use]
    pub fn off() -> Self {
        Self {
            action: Some(Action::TurnOff),
            ..Self::default()
        }
    }

    /// Une référence vers un préréglage de bloc.
    #[must_use]
    pub fn reference(key: &str) -> Self {
        Self {
            preset_key: Some(key.to_owned()),
            ..Self::default()
        }
    }

    fn has_options(&self) -> bool {
        self.fan_mode.is_some()
            || self.preset_mode.is_some()
            || self.swing_mode.is_some()
            || self.swing_horizontal_mode.is_some()
            || self.humidity.is_some()
    }

    fn has_target(&self) -> bool {
        self.temperature.is_some()
            || self.target_temp_low.is_some()
            || self.target_temp_high.is_some()
    }

    /// L'action effective.
    #[must_use]
    pub fn action(&self) -> Action {
        self.action.unwrap_or(Action::SetTemperature)
    }

    /// Les règles du §1.3, sans les bornes de température (voir
    /// [`Document::validate`]) ni les capacités de l'appareil.
    pub fn validate(&self, allow_reference: bool) -> Result<(), String> {
        if let Some(key) = &self.preset_key {
            if !allow_reference {
                return Err("une référence de préréglage n'est pas permise ici".into());
            }
            if *self != Self::reference(key) {
                return Err("une référence de préréglage ne porte aucun autre réglage".into());
            }
            return Ok(());
        }
        for (name, value) in [
            ("temperature", self.temperature),
            ("target_temp_low", self.target_temp_low),
            ("target_temp_high", self.target_temp_high),
            ("humidity", self.humidity),
        ] {
            if value.is_some_and(|v| !v.is_finite()) {
                return Err(format!("« {name} » doit être un nombre"));
            }
        }
        for (name, value) in [
            ("hvac_mode", &self.hvac_mode),
            ("fan_mode", &self.fan_mode),
            ("preset_mode", &self.preset_mode),
            ("swing_mode", &self.swing_mode),
            ("swing_horizontal_mode", &self.swing_horizontal_mode),
        ] {
            if let Some(value) = value
                && (value.trim().is_empty()
                    || value.len() > 64
                    || value.chars().any(char::is_control))
            {
                return Err(format!("« {name} » invalide"));
            }
        }
        if let Some(preset) = &self.preset_mode
            && DEVICE_SCHEDULE_PRESETS.contains(&preset.as_str())
        {
            return Err(format!(
                "le préréglage « {preset} » rend la main au programme de l'appareil : le planning ne s'en sert pas"
            ));
        }
        if let Some(mode) = &self.hvac_mode
            && !HVAC_MODES.contains(&mode.as_str())
        {
            return Err(format!(
                "mode « {mode} » inconnu (permis : {})",
                HVAC_MODES.join(", ")
            ));
        }
        if self.humidity.is_some_and(|h| !(0.0..=100.0).contains(&h)) {
            return Err("l'humidité doit être entre 0 et 100".into());
        }
        if self.temperature_only && self.action() != Action::SetTemperature {
            return Err("« temperature_only » ne va qu'avec une consigne".into());
        }
        match self.action() {
            Action::SetTemperature => {
                let range = (self.target_temp_low, self.target_temp_high);
                match (self.temperature, range) {
                    (Some(_), (None, None)) => {}
                    (None, (Some(low), Some(high))) => {
                        if low > high {
                            return Err("la borne basse dépasse la borne haute".into());
                        }
                    }
                    (None, (None, None)) => {
                        return Err(
                            "une consigne (« temperature » ou une plage) est attendue".into()
                        );
                    }
                    (Some(_), _) => {
                        return Err("soit « temperature », soit une plage, pas les deux".into());
                    }
                    (None, _) => {
                        return Err("une plage demande ses deux bornes".into());
                    }
                }
                if self.temperature_only && (self.hvac_mode.is_some() || self.has_options()) {
                    return Err("« temperature_only » exclut le mode et les options".into());
                }
            }
            Action::SetHvacMode => {
                if self.hvac_mode.is_none() {
                    return Err("« hvac_mode » est attendu".into());
                }
                if self.has_target() || self.has_options() {
                    return Err("un bloc « mode » ne porte ni consigne ni option".into());
                }
            }
            Action::SetClimateOptions => {
                if !self.has_options() {
                    return Err(
                        "au moins une option est attendue (préréglage, ventilation…)".into(),
                    );
                }
                if self.has_target() || self.hvac_mode.is_some() {
                    return Err("un bloc « options » ne porte ni consigne ni mode".into());
                }
            }
            Action::TurnOff => {
                if *self != Self::off() {
                    return Err("un bloc « arrêt » ne porte aucun autre réglage".into());
                }
            }
        }
        Ok(())
    }

    /// Les températures citées (consigne, bornes).
    pub fn temperatures(&self) -> impl Iterator<Item = f64> {
        [
            self.temperature,
            self.target_temp_low,
            self.target_temp_high,
        ]
        .into_iter()
        .flatten()
    }

    /// L'intention complète, pour des réglages valides et sans référence.
    #[must_use]
    pub fn intent(&self) -> Option<Intent> {
        if self.preset_key.is_some() {
            return None;
        }
        Some(Intent {
            action: self.action(),
            temperature: self.temperature,
            target_temp_low: self.target_temp_low,
            target_temp_high: self.target_temp_high,
            hvac_mode: self.hvac_mode.clone(),
            fan_mode: self.fan_mode.clone(),
            preset_mode: self.preset_mode.clone(),
            swing_mode: self.swing_mode.clone(),
            swing_horizontal_mode: self.swing_horizontal_mode.clone(),
            humidity: self.humidity,
            temperature_only: self.temperature_only,
        })
    }
}

/// Ce qu'une zone doit recevoir : un bloc résolu (références remplacées),
/// un coup de chaud, un arrêt imposé…
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Intent {
    pub action: Action,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_temp_low: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_temp_high: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hvac_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fan_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swing_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swing_horizontal_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub humidity: Option<f64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub temperature_only: bool,
}

impl Intent {
    /// Arrêt imposé.
    #[must_use]
    pub fn off() -> Self {
        Self {
            action: Action::TurnOff,
            temperature: None,
            target_temp_low: None,
            target_temp_high: None,
            hvac_mode: None,
            fan_mode: None,
            preset_mode: None,
            swing_mode: None,
            swing_horizontal_mode: None,
            humidity: None,
            temperature_only: false,
        }
    }

    /// Un préréglage seul.
    #[must_use]
    pub fn preset(preset_mode: &str) -> Self {
        Self {
            action: Action::SetClimateOptions,
            preset_mode: Some(preset_mode.to_owned()),
            ..Self::off()
        }
    }

    /// Une consigne seule (le mode actuel est gardé, l'appareil rallumé s'il
    /// est arrêté).
    #[must_use]
    pub fn temperature(temperature: f64) -> Self {
        Self {
            action: Action::SetTemperature,
            temperature: Some(temperature),
            ..Self::off()
        }
    }

    /// Des options seules : rien à dire sur le mode ni la consigne.
    #[must_use]
    pub fn options_only(&self) -> bool {
        self.action == Action::SetClimateOptions
    }

    /// Une cible « explicite » (§2.3) : arrêt, consigne seule, ou mode
    /// renseigné.
    #[must_use]
    pub fn explicit_target(&self) -> bool {
        self.action == Action::TurnOff || self.temperature_only || self.hvac_mode.is_some()
    }

    /// Les réglages équivalents (pour un instantané ou un coup de chaud).
    #[must_use]
    pub fn config(&self) -> BlockConfig {
        BlockConfig {
            action: Some(self.action),
            temperature: self.temperature,
            target_temp_low: self.target_temp_low,
            target_temp_high: self.target_temp_high,
            hvac_mode: self.hvac_mode.clone(),
            fan_mode: self.fan_mode.clone(),
            preset_mode: self.preset_mode.clone(),
            swing_mode: self.swing_mode.clone(),
            swing_horizontal_mode: self.swing_horizontal_mode.clone(),
            humidity: self.humidity,
            temperature_only: self.temperature_only,
            preset_key: None,
        }
    }

    /// Une description courte, pour les états et les journaux : « confort »,
    /// « 19 °C », « arrêt ».
    #[must_use]
    pub fn label(&self) -> String {
        match self.action {
            Action::TurnOff => "arrêt".into(),
            Action::SetHvacMode => self.hvac_mode.clone().unwrap_or_default(),
            Action::SetClimateOptions => self
                .preset_mode
                .clone()
                .or_else(|| self.fan_mode.clone())
                .or_else(|| self.swing_mode.clone())
                .or_else(|| self.humidity.map(|h| format!("{h} %")))
                .unwrap_or_else(|| "options".into()),
            Action::SetTemperature => match (
                self.temperature,
                self.target_temp_low,
                self.target_temp_high,
            ) {
                (Some(t), _, _) => format!("{t} °C"),
                (None, Some(low), Some(high)) => format!("{low}–{high} °C"),
                _ => "consigne".into(),
            },
        }
    }
}

/// Un bloc du planning : une heure de début et ses réglages. Il dure
/// jusqu'au bloc suivant, en passant minuit et les jours vides.
#[derive(Debug, Clone, PartialEq)]
pub struct Block {
    pub start: Hm,
    /// Identifiant du créneau, pour les blocs d'un modèle seulement.
    pub slot_id: Option<String>,
    pub config: BlockConfig,
}

impl Block {
    #[must_use]
    pub fn new(start: Hm, config: BlockConfig) -> Self {
        Self {
            start,
            slot_id: None,
            config,
        }
    }
}

impl Serialize for Block {
    /// À plat : `{"start": "06:15", "action": …, "preset_mode": …}`.
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = match serde_json::to_value(&self.config) {
            Ok(Value::Object(map)) => map,
            Ok(_) => Map::new(),
            Err(error) => return Err(serde::ser::Error::custom(error)),
        };
        map.insert("start".into(), Value::String(self.start.to_string()));
        if let Some(slot) = &self.slot_id {
            map.insert("slot_id".into(), Value::String(slot.clone()));
        }
        map.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Block {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use serde::de::Error;
        let mut map = Map::<String, Value>::deserialize(deserializer)?;
        let start = match map.remove("start") {
            Some(Value::String(text)) => text.parse::<Hm>().map_err(D::Error::custom)?,
            _ => return Err(D::Error::custom("« start » (HH:MM) est attendu")),
        };
        let slot_id = match map.remove("slot_id") {
            None | Some(Value::Null) => None,
            Some(Value::String(slot)) => Some(slot),
            Some(_) => return Err(D::Error::custom("« slot_id » doit être un texte")),
        };
        let config = serde_json::from_value(Value::Object(map)).map_err(D::Error::custom)?;
        Ok(Self {
            start,
            slot_id,
            config,
        })
    }
}

// ---------------------------------------------------------------------------
// Jours, semaines, modèles
// ---------------------------------------------------------------------------

/// Comment un jour lié reçoit les réglages de son modèle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkMode {
    /// « Horaires et réglages » : tout vient du modèle.
    Full,
    /// « Horaires uniquement » : les heures viennent du modèle, les réglages
    /// des `bindings` (un par créneau).
    #[default]
    Hours,
}

/// Le lien d'un jour vers un modèle de journée.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TemplateLink {
    pub template: String,
    #[serde(default)]
    pub mode: LinkMode,
    /// Créneau du modèle → réglages (mode `hours`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub bindings: BTreeMap<String, BlockConfig>,
}

/// Une journée : ses blocs, ou un lien vers un modèle (jamais les deux).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Day {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub blocks: Vec<Block>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<TemplateLink>,
}

/// Une semaine : sept journées, toujours présentes.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Week {
    pub monday: Day,
    pub tuesday: Day,
    pub wednesday: Day,
    pub thursday: Day,
    pub friday: Day,
    pub saturday: Day,
    pub sunday: Day,
}

impl Week {
    /// La même journée les sept jours.
    #[must_use]
    pub fn every_day(day: &Day) -> Self {
        let mut week = Self::default();
        for weekday in WEEKDAYS {
            *week.day_mut(weekday) = day.clone();
        }
        week
    }

    #[must_use]
    pub fn day(&self, weekday: Weekday) -> &Day {
        match weekday {
            Weekday::Monday => &self.monday,
            Weekday::Tuesday => &self.tuesday,
            Weekday::Wednesday => &self.wednesday,
            Weekday::Thursday => &self.thursday,
            Weekday::Friday => &self.friday,
            Weekday::Saturday => &self.saturday,
            Weekday::Sunday => &self.sunday,
        }
    }

    pub fn day_mut(&mut self, weekday: Weekday) -> &mut Day {
        match weekday {
            Weekday::Monday => &mut self.monday,
            Weekday::Tuesday => &mut self.tuesday,
            Weekday::Wednesday => &mut self.wednesday,
            Weekday::Thursday => &mut self.thursday,
            Weekday::Friday => &mut self.friday,
            Weekday::Saturday => &mut self.saturday,
            Weekday::Sunday => &mut self.sunday,
        }
    }

    /// Les jours et leur journée, du lundi au dimanche.
    pub fn days(&self) -> impl Iterator<Item = (Weekday, &Day)> {
        WEEKDAYS
            .into_iter()
            .map(|weekday| (weekday, self.day(weekday)))
    }

    /// Aucun bloc ni lien de toute la semaine.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.days()
            .all(|(_, day)| day.blocks.is_empty() && day.link.is_none())
    }
}

/// La disposition des jours dans l'éditeur (présentation seulement).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DayLayout {
    /// Sept jours séparés.
    #[default]
    Individual,
    /// Lundi–vendredi, puis samedi–dimanche.
    WeekdaysWeekend,
    /// Les sept jours ensemble.
    All,
}

impl DayLayout {
    /// Les groupes de jours édités ensemble.
    #[must_use]
    pub fn groups(self) -> Vec<Vec<Weekday>> {
        match self {
            Self::Individual => WEEKDAYS.iter().map(|day| vec![*day]).collect(),
            Self::WeekdaysWeekend => vec![WEEKDAYS[..5].to_vec(), WEEKDAYS[5..].to_vec()],
            Self::All => vec![WEEKDAYS.to_vec()],
        }
    }
}

/// Un modèle de journée (« Journée à la maison », « Télétravail »…).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Template {
    pub key: String,
    pub name: String,
    /// Chaque bloc porte un `slot_id` unique.
    #[serde(default)]
    pub blocks: Vec<Block>,
}

/// Un préréglage de bloc (« Confort », « Nuit ») : des réglages nommés,
/// réutilisés par référence (`preset_key`) dans les plannings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlockPreset {
    pub key: String,
    pub name: String,
    pub config: BlockConfig,
}

// ---------------------------------------------------------------------------
// Forçages
// ---------------------------------------------------------------------------

/// Ce que fait une pause à l'appareil.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum PauseAction {
    /// L'appareil reste tel quel.
    #[default]
    #[serde(rename = "none")]
    Keep,
    /// L'appareil est arrêté pendant la pause.
    #[serde(rename = "turn_off")]
    TurnOff,
}

/// Jusqu'à quand dure un réglage manuel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ManualPolicy {
    /// Jusqu'à l'heure du prochain bloc.
    #[default]
    UntilNextBlock,
    /// Pendant une durée, relancée à chaque nouveau geste.
    ForDuration,
    /// Jusqu'à la reprise.
    UntilResumed,
}

/// D'où vient un réglage manuel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ManualSource {
    /// Un geste sur l'appareil, dans l'appli du fabricant, ou un ordre qui
    /// ne vient pas du planning.
    ExternalChange,
    /// Le service `climat.enter_manual_adjustment`.
    Explicit,
}

/// Le détail d'un réglage manuel (raison de pause réservée).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManualInfo {
    pub policy: ManualPolicy,
    pub source: ManualSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changed_fields: Vec<String>,
}

/// Une raison de pause d'une zone. Plusieurs peuvent coexister : la zone
/// reprend quand il n'en reste plus.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PauseReason {
    /// Sans identifiant : la pause « simple » de la zone (une seule).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_id: Option<String>,
    #[serde(with = "ts")]
    pub started_at: Timestamp,
    #[serde(default, with = "ts::option", skip_serializing_if = "Option::is_none")]
    pub until: Option<Timestamp>,
    #[serde(default)]
    pub action: PauseAction,
    /// Présent pour la raison réservée [`MANUAL_PAUSE_ID`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual: Option<ManualInfo>,
}

impl PauseReason {
    #[must_use]
    pub fn is_manual(&self) -> bool {
        self.pause_id.as_deref() == Some(MANUAL_PAUSE_ID)
    }
}

/// Un coup de chaud : des réglages imposés jusqu'à `until`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Boost {
    #[serde(with = "ts")]
    pub started_at: Timestamp,
    #[serde(with = "ts")]
    pub until: Timestamp,
    pub intent: Intent,
    /// L'état de chaque appareil avant le coup de chaud (restauré à la fin
    /// s'il n'y a aucun bloc).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub previous_state: BTreeMap<String, Intent>,
}

/// Ce que fait le moteur quand quelqu'un change le thermostat.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalAction {
    /// Le planning est réaffirmé.
    #[default]
    KeepAutomatic,
    /// Réglage manuel jusqu'au prochain bloc.
    UntilNextBlock,
    /// Réglage manuel pendant `duration_minutes`.
    ForDuration,
    /// Réglage manuel jusqu'à la reprise.
    UntilResumed,
}

impl ExternalAction {
    /// La politique du réglage manuel qui en découle (`None` pour
    /// `keep_automatic`).
    #[must_use]
    pub fn manual_policy(self) -> Option<ManualPolicy> {
        match self {
            Self::KeepAutomatic => None,
            Self::UntilNextBlock => Some(ManualPolicy::UntilNextBlock),
            Self::ForDuration => Some(ManualPolicy::ForDuration),
            Self::UntilResumed => Some(ManualPolicy::UntilResumed),
        }
    }
}

/// La politique d'une zone face aux changements manuels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ExternalChangePolicy {
    pub action: ExternalAction,
    pub duration_minutes: u32,
}

impl Default for ExternalChangePolicy {
    fn default() -> Self {
        Self {
            action: ExternalAction::KeepAutomatic,
            duration_minutes: 120,
        }
    }
}

// ---------------------------------------------------------------------------
// Zones et groupes
// ---------------------------------------------------------------------------

/// Une zone pilotée : un `climate.*`, ou un groupe de pièce (`group.*`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Zone {
    /// Désactivée : aucun bloc du planning n'est appliqué.
    pub enabled: bool,
    /// Observation : tout est calculé et publié, aucun ordre ne part et les
    /// changements manuels ne sont pas suivis. Vrai à l'ajout d'une zone ;
    /// passer en pilotage réel est un geste explicite.
    pub observe_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Le planning par défaut.
    pub schedule: Week,
    pub day_layout: DayLayout,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub boost: Option<Boost>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pauses: Vec<PauseReason>,
    pub external_change_policy: ExternalChangePolicy,
    /// Préchauffage (lot 2).
    pub preheat: preheat::ZoneSettings,
    /// Sonde de pièce (lot 2).
    pub room: room::ZoneSettings,
    /// Confort et qualité d'air (lot 4).
    pub comfort: comfort::ZoneSettings,
}

impl Default for Zone {
    fn default() -> Self {
        Self {
            enabled: yes(),
            observe_only: yes(),
            name: None,
            schedule: Week::default(),
            day_layout: DayLayout::default(),
            boost: None,
            pauses: Vec::new(),
            external_change_policy: ExternalChangePolicy::default(),
            preheat: preheat::ZoneSettings::default(),
            room: room::ZoneSettings::default(),
            comfort: comfort::ZoneSettings::default(),
        }
    }
}

impl Zone {
    /// La raison « réglage manuel », si elle est posée.
    #[must_use]
    pub fn manual(&self) -> Option<&PauseReason> {
        self.pauses.iter().find(|p| p.is_manual())
    }

    /// L'action des pauses réunies : `turn_off` si au moins une l'est.
    #[must_use]
    pub fn pause_action(&self) -> Option<PauseAction> {
        if self.pauses.is_empty() {
            return None;
        }
        Some(
            if self.pauses.iter().any(|p| p.action == PauseAction::TurnOff) {
                PauseAction::TurnOff
            } else {
                PauseAction::Keep
            },
        )
    }

    /// L'échéance des pauses réunies : la plus tardive, et seulement si
    /// toutes en ont une.
    #[must_use]
    pub fn pause_until(&self) -> Option<Timestamp> {
        let untils: Option<Vec<Timestamp>> = self.pauses.iter().map(|p| p.until).collect();
        untils.and_then(|u| u.into_iter().max())
    }
}

/// À qui un groupe de pièce envoie ses ordres.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryMode {
    /// À chaque membre.
    #[default]
    All,
    /// Au seul `delivery_entity_id`.
    Selected,
}

/// Un groupe de pièce : plusieurs `climate.*` pilotés comme une seule zone
/// (clé `group.<nom>`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoomGroup {
    pub name: String,
    pub members: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature_entity_id: Option<String>,
    #[serde(default)]
    pub delivery_mode: DeliveryMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_entity_id: Option<String>,
}

impl RoomGroup {
    /// Les appareils qui reçoivent les ordres.
    #[must_use]
    pub fn targets(&self) -> Vec<String> {
        match (self.delivery_mode, &self.delivery_entity_id) {
            (DeliveryMode::Selected, Some(one)) => vec![one.clone()],
            _ => self.members.clone(),
        }
    }
}

// ---------------------------------------------------------------------------
// Profils, modes, sélection
// ---------------------------------------------------------------------------

/// Ce qu'un profil fait d'une zone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "behavior", rename_all = "snake_case")]
#[expect(
    clippy::large_enum_variant,
    reason = "quelques profils seulement : la place perdue ne compte pas"
)]
pub enum ProfileZone {
    /// Le planning par défaut de la zone.
    Normal,
    /// Un planning propre au profil.
    Schedule {
        schedule: Week,
        #[serde(default)]
        day_layout: DayLayout,
    },
    /// Une pause tant que le profil est actif.
    Pause {
        #[serde(default)]
        action: PauseAction,
    },
}

/// Un profil (« Jour de travail », « Vacances ») : un comportement par zone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub key: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Les zones absentes suivent leur planning par défaut.
    #[serde(default)]
    pub zones: BTreeMap<String, ProfileZone>,
}

impl Profile {
    /// Le profil dit quelque chose de cette zone (autre que « normal »).
    #[must_use]
    pub fn covers(&self, zone: &str) -> bool {
        self.zones
            .get(zone)
            .is_some_and(|behavior| *behavior != ProfileZone::Normal)
    }
}

/// Un mode de la maison (« Jour », « Absence ») : une liste de profils qui
/// ne se recouvrent pas.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Mode {
    pub key: String,
    pub name: String,
    pub profile_ids: Vec<String>,
}

/// Le planificateur tourne, ou est en pause globale.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GlobalMode {
    #[default]
    Auto,
    Paused,
}

/// La sélection globale : pause, profils de base, exceptions par zone.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Global {
    pub mode: GlobalMode,
    /// Fin de la pause globale (`null` : sans fin).
    #[serde(with = "ts::option", skip_serializing_if = "Option::is_none")]
    pub paused_until: Option<Timestamp>,
    #[serde(with = "ts::option", skip_serializing_if = "Option::is_none")]
    pub paused_started_at: Option<Timestamp>,
    /// Les profils de base, dans l'ordre.
    pub base_profile_ids: Vec<String>,
    /// Le mode dont la base est issue.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_mode_id: Option<String>,
    /// Exceptions : zone → profil (`null` = planning par défaut).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub zone_profile_overrides: BTreeMap<String, Option<String>>,
}

/// Les réglages généraux.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Settings {
    /// Premier jour de la semaine dans l'éditeur.
    pub first_weekday: String,
    pub min_temperature: f64,
    pub max_temperature: f64,
    /// Au démarrage, renvoyer le bloc courant (faux par défaut, comme Velair).
    pub apply_on_startup: bool,
    /// L'ordre des zones à l'écran.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub zone_order: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            first_weekday: "monday".into(),
            min_temperature: 5.0,
            max_temperature: 35.0,
            apply_on_startup: false,
            zone_order: Vec::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// Le document
// ---------------------------------------------------------------------------

/// Le document du planning, enregistré d'un bloc (une ligne SQLite).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Document {
    pub schema: u32,
    /// Zone (`climate.*` ou `group.*`) → réglages et planning.
    pub zones: BTreeMap<String, Zone>,
    /// `group.<nom>` → groupe.
    pub room_groups: BTreeMap<String, RoomGroup>,
    pub global: Global,
    pub settings: Settings,
    pub templates: Vec<Template>,
    pub block_presets: Vec<BlockPreset>,
    pub profiles: Vec<Profile>,
    pub modes: Vec<Mode>,
    /// Ce que le préchauffage a appris (lot 2).
    pub preheat_learning: preheat::Learning,
    /// Absence et retour prévu : réglages (lot 2).
    pub planned_return: planned_return::Settings,
    /// Absence et retour prévu : épisode en cours (lot 2).
    pub planned_return_episode: planned_return::Episode,
}

impl Default for Document {
    /// Un document neuf : aucune zone, les modèles de journée de départ.
    fn default() -> Self {
        Self {
            schema: SCHEMA_VERSION,
            zones: BTreeMap::new(),
            room_groups: BTreeMap::new(),
            global: Global::default(),
            settings: Settings::default(),
            templates: default_templates(),
            block_presets: Vec::new(),
            profiles: Vec::new(),
            modes: Vec::new(),
            preheat_learning: preheat::Learning::default(),
            planned_return: planned_return::Settings::default(),
            planned_return_episode: planned_return::Episode::default(),
        }
    }
}

/// Les modèles de journée de départ (§1.6), en °C.
fn default_templates() -> Vec<Template> {
    fn template(key: &str, name: &str, blocks: &[(u8, u8, Option<f64>)]) -> Template {
        Template {
            key: key.into(),
            name: name.into(),
            blocks: blocks
                .iter()
                .enumerate()
                .filter_map(|(index, (hour, minute, temperature))| {
                    Some(Block {
                        start: Hm::new(*hour, *minute)?,
                        slot_id: Some(format!("{key}_{index}")),
                        config: temperature.map_or_else(BlockConfig::off, BlockConfig::temperature),
                    })
                })
                .collect(),
        }
    }
    vec![
        template(
            "home_day",
            "Journée à la maison",
            &[(7, 0, Some(21.0)), (23, 0, Some(17.0))],
        ),
        template(
            "away_workday",
            "Journée de travail",
            &[
                (6, 30, Some(21.0)),
                (8, 30, Some(18.0)),
                (17, 30, Some(21.0)),
                (23, 0, Some(17.0)),
            ],
        ),
        template(
            "all_day_comfort",
            "Confort toute la journée",
            &[(0, 0, Some(21.0))],
        ),
        template(
            "night_setback",
            "Réduit la nuit",
            &[(0, 0, Some(17.0)), (6, 30, Some(21.0)), (23, 0, Some(17.0))],
        ),
        template("off_day", "Journée arrêtée", &[(0, 0, None)]),
        template("clear_day", "Journée vide", &[]),
    ]
}

/// Ajoute le contexte devant un message d'erreur.
fn at(context: impl std::fmt::Display) -> impl Fn(String) -> String {
    move |message| format!("{context} : {message}")
}

/// Une clé simple : 1 à 64 caractères parmi `a-z`, `0-9` et `_`.
fn check_key(kind: &str, key: &str) -> Result<(), String> {
    if ha_core::is_valid_name(key) {
        Ok(())
    } else {
        Err(format!(
            "{kind} « {key} » : la clé doit faire 1 à 64 caractères parmi a-z, 0-9 et _"
        ))
    }
}

/// Un nom affiché : non vide, sans caractère de contrôle, `max` caractères au plus.
fn check_name(kind: &str, name: &str, max: usize) -> Result<(), String> {
    if name.trim().is_empty() || name.chars().count() > max || name.chars().any(char::is_control) {
        return Err(format!(
            "{kind} : nom vide, trop long ({max} caractères au plus) ou invalide"
        ));
    }
    Ok(())
}

/// Un identifiant de pause : 1 à 128 caractères `[A-Za-z0-9][A-Za-z0-9_.:-]*`.
pub fn check_pause_id(id: &str) -> Result<(), String> {
    let mut chars = id.chars();
    let first_ok = chars.next().is_some_and(|c| c.is_ascii_alphanumeric());
    let rest_ok = chars.all(|c| c.is_ascii_alphanumeric() || "_.:-".contains(c));
    if first_ok && rest_ok && id.len() <= 128 {
        Ok(())
    } else {
        Err(format!("identifiant de pause invalide « {id} »"))
    }
}

/// L'identifiant d'objet d'une zone, pour nommer ses entités :
/// `climate.rdc` → `rdc`, `group.salon` → `groupe_salon`.
#[must_use]
pub fn zone_slug(zone: &str) -> String {
    match zone.split_once('.') {
        Some(("group", name)) => format!("groupe_{name}"),
        Some((_, name)) => name.to_owned(),
        None => zone.to_owned(),
    }
}

impl Document {
    /// Lit un document enregistré (validation stricte comprise).
    pub fn from_json(text: &str) -> Result<Self, String> {
        let mut document: Self =
            serde_json::from_str(text).map_err(|error| format!("document illisible : {error}"))?;
        document.normalize();
        document.validate()?;
        Ok(document)
    }

    /// Remet les blocs dans l'ordre des heures.
    pub fn normalize(&mut self) {
        fn sort_week(week: &mut Week) {
            for weekday in WEEKDAYS {
                week.day_mut(weekday).blocks.sort_by_key(|b| b.start);
            }
        }
        for zone in self.zones.values_mut() {
            sort_week(&mut zone.schedule);
        }
        for profile in &mut self.profiles {
            for behavior in profile.zones.values_mut() {
                if let ProfileZone::Schedule { schedule, .. } = behavior {
                    sort_week(schedule);
                }
            }
        }
        for template in &mut self.templates {
            template.blocks.sort_by_key(|b| b.start);
        }
    }

    #[must_use]
    pub fn template(&self, key: &str) -> Option<&Template> {
        self.templates.iter().find(|t| t.key == key)
    }

    #[must_use]
    pub fn block_preset(&self, key: &str) -> Option<&BlockPreset> {
        self.block_presets.iter().find(|p| p.key == key)
    }

    #[must_use]
    pub fn profile(&self, key: &str) -> Option<&Profile> {
        self.profiles.iter().find(|p| p.key == key)
    }

    #[must_use]
    pub fn mode(&self, key: &str) -> Option<&Mode> {
        self.modes.iter().find(|m| m.key == key)
    }

    /// Le mode actif : `None` pour « Défaut » (aucun profil) ou « Manuel »
    /// (une exception existe, ou la base ne vient d'aucun mode).
    #[must_use]
    pub fn active_mode(&self) -> Option<&Mode> {
        if !self.global.zone_profile_overrides.is_empty() {
            return None;
        }
        let mode = self.mode(self.global.base_mode_id.as_deref()?)?;
        (mode.profile_ids == self.global.base_profile_ids).then_some(mode)
    }

    /// Les appareils (`climate.*`) d'une zone : elle-même, ou les membres de
    /// son groupe.
    #[must_use]
    pub fn members(&self, zone: &str) -> Vec<String> {
        self.room_groups
            .get(zone)
            .map_or_else(|| vec![zone.to_owned()], |group| group.members.clone())
    }

    /// Les appareils qui reçoivent les ordres d'une zone.
    #[must_use]
    pub fn targets(&self, zone: &str) -> Vec<String> {
        self.room_groups
            .get(zone)
            .map_or_else(|| vec![zone.to_owned()], RoomGroup::targets)
    }

    /// La zone qui pilote cet appareil.
    #[must_use]
    pub fn zone_of(&self, entity: &str) -> Option<&str> {
        if self.zones.contains_key(entity) {
            return self.zones.get_key_value(entity).map(|(k, _)| k.as_str());
        }
        self.room_groups
            .iter()
            .find(|(key, group)| {
                group.members.iter().any(|m| m == entity) && self.zones.contains_key(*key)
            })
            .map(|(key, _)| key.as_str())
    }

    /// Les zones qu'un profil dit couvrir, mais que d'autres profils de la
    /// liste couvrent aussi.
    fn overlap(&self, profile_ids: &[String]) -> Option<String> {
        let mut seen = BTreeSet::new();
        for id in profile_ids {
            let profile = self.profile(id)?;
            for zone in profile.zones.keys().filter(|z| profile.covers(z)) {
                if !seen.insert(zone.clone()) {
                    return Some(zone.clone());
                }
            }
        }
        None
    }

    /// Toutes les règles du document (§1) : clés, noms, références,
    /// heures, températures, recouvrements.
    pub fn validate(&self) -> Result<(), String> {
        let settings = &self.settings;
        if !(settings.min_temperature.is_finite()
            && settings.max_temperature.is_finite()
            && settings.min_temperature < settings.max_temperature)
        {
            return Err(
                "réglages : la température minimale doit être inférieure à la maximale".into(),
            );
        }
        if crate::time::parse_weekday(&settings.first_weekday).is_none() {
            return Err("réglages : premier jour de la semaine inconnu".into());
        }
        self.validate_resources()?;
        self.validate_groups()?;
        for (key, zone) in &self.zones {
            self.validate_zone(key, zone)
                .map_err(at(format!("zone {key}")))?;
        }
        for key in &settings.zone_order {
            if !self.zones.contains_key(key) {
                return Err(format!(
                    "réglages : zone inconnue « {key} » dans l'ordre des zones"
                ));
            }
        }
        self.validate_profiles()?;
        self.validate_selection()?;
        self.preheat_learning
            .validate()
            .map_err(at("préchauffage"))?;
        self.planned_return.validate().map_err(at("retour prévu"))?;
        self.planned_return_episode
            .validate()
            .map_err(at("retour prévu"))?;
        Ok(())
    }

    fn check_temperatures(&self, config: &BlockConfig) -> Result<(), String> {
        let (min, max) = (self.settings.min_temperature, self.settings.max_temperature);
        for value in config.temperatures() {
            if !(min..=max).contains(&value) {
                return Err(format!("{value} °C est hors des bornes ({min} à {max} °C)"));
            }
        }
        Ok(())
    }

    fn check_config(&self, config: &BlockConfig, allow_reference: bool) -> Result<(), String> {
        config.validate(allow_reference)?;
        if let Some(key) = &config.preset_key
            && self.block_preset(key).is_none()
        {
            return Err(format!("préréglage de bloc inconnu « {key} »"));
        }
        self.check_temperatures(config)
    }

    fn validate_resources(&self) -> Result<(), String> {
        let mut keys = BTreeSet::new();
        for preset in &self.block_presets {
            check_key("préréglage", &preset.key)?;
            check_name("préréglage", &preset.name, 100)?;
            if !keys.insert(preset.key.as_str()) {
                return Err(format!("préréglage « {} » en double", preset.key));
            }
            self.check_config(&preset.config, false)
                .map_err(at(format!("préréglage {}", preset.key)))?;
        }
        let mut keys = BTreeSet::new();
        for template in &self.templates {
            let context = format!("modèle {}", template.key);
            check_key("modèle", &template.key)?;
            check_name("modèle", &template.name, 100)?;
            if !keys.insert(template.key.as_str()) {
                return Err(format!("modèle « {} » en double", template.key));
            }
            let mut slots = BTreeSet::new();
            self.check_blocks(&template.blocks).map_err(at(&context))?;
            for block in &template.blocks {
                let slot = block.slot_id.as_deref().unwrap_or("");
                if slot.is_empty() || slot.len() > 64 || !slots.insert(slot) {
                    return Err(format!(
                        "{context} : chaque bloc doit avoir un « slot_id » unique"
                    ));
                }
            }
        }
        Ok(())
    }

    fn check_blocks(&self, blocks: &[Block]) -> Result<(), String> {
        let mut starts = BTreeSet::new();
        for block in blocks {
            if !starts.insert(block.start) {
                return Err(format!("deux blocs commencent à {}", block.start));
            }
            self.check_config(&block.config, true)
                .map_err(at(format!("bloc {}", block.start)))?;
        }
        Ok(())
    }

    fn check_week(&self, week: &Week, in_template: bool) -> Result<(), String> {
        for (weekday, day) in week.days() {
            let context = weekday_key(weekday);
            if let Some(link) = &day.link {
                if !day.blocks.is_empty() {
                    return Err(format!(
                        "{context} : un jour lié à un modèle ne contient pas de blocs propres"
                    ));
                }
                let template = self
                    .template(&link.template)
                    .ok_or_else(|| format!("{context} : modèle inconnu « {} »", link.template))?;
                match link.mode {
                    LinkMode::Full => {
                        if !link.bindings.is_empty() {
                            return Err(format!(
                                "{context} : un lien « horaires et réglages » n'a pas d'affectations"
                            ));
                        }
                    }
                    LinkMode::Hours => {
                        let slots: BTreeSet<&str> = template
                            .blocks
                            .iter()
                            .filter_map(|b| b.slot_id.as_deref())
                            .collect();
                        let bound: BTreeSet<&str> =
                            link.bindings.keys().map(String::as_str).collect();
                        if slots != bound {
                            return Err(format!(
                                "{context} : affectations incomplètes pour le modèle « {} » (une par créneau)",
                                link.template
                            ));
                        }
                        for (slot, config) in &link.bindings {
                            self.check_config(config, true)
                                .map_err(at(format!("{context}, créneau {slot}")))?;
                        }
                    }
                }
            } else {
                if in_template {
                    return Err(format!("{context} : bloc de modèle hors d'un modèle"));
                }
                self.check_blocks(&day.blocks).map_err(at(context))?;
            }
        }
        Ok(())
    }

    fn validate_groups(&self) -> Result<(), String> {
        let mut names = BTreeSet::new();
        let mut members = BTreeSet::new();
        for (key, group) in &self.room_groups {
            let context = format!("groupe {key}");
            let slug = key.strip_prefix("group.").unwrap_or("");
            if !ha_core::is_valid_name(slug) {
                return Err(format!(
                    "{context} : la clé doit être « group.<nom> » (a-z, 0-9, _)"
                ));
            }
            check_name(&context, &group.name, 100)?;
            if !names.insert(group.name.to_lowercase()) {
                return Err(format!("{context} : nom déjà pris"));
            }
            if group.members.is_empty() {
                return Err(format!("{context} : au moins un membre"));
            }
            for member in &group.members {
                check_climate(member).map_err(at(&context))?;
                if !members.insert(member.as_str()) {
                    return Err(format!("{context} : {member} est déjà dans un groupe"));
                }
                if self.zones.contains_key(member) {
                    return Err(format!(
                        "{context} : {member} est aussi une zone ; retire la zone d'abord"
                    ));
                }
            }
            if let Some(sensor) = &group.temperature_entity_id {
                let ok = sensor.starts_with("sensor.") || group.members.contains(sensor);
                if !ok || EntityId::new(sensor).is_err() {
                    return Err(format!(
                        "{context} : la sonde doit être un sensor.* ou un membre"
                    ));
                }
            }
            match (group.delivery_mode, &group.delivery_entity_id) {
                (DeliveryMode::Selected, Some(one)) if group.members.contains(one) => {}
                (DeliveryMode::Selected, _) => {
                    return Err(format!(
                        "{context} : « delivery_entity_id » doit être un membre"
                    ));
                }
                (DeliveryMode::All, None) => {}
                (DeliveryMode::All, Some(_)) => {
                    return Err(format!(
                        "{context} : « delivery_entity_id » ne sert qu'en mode « selected »"
                    ));
                }
            }
        }
        Ok(())
    }

    fn validate_zone(&self, key: &str, zone: &Zone) -> Result<(), String> {
        if key.starts_with("group.") {
            if !self.room_groups.contains_key(key) {
                return Err("groupe de pièce inconnu".into());
            }
        } else {
            check_climate(key)?;
        }
        if let Some(name) = &zone.name {
            check_name("nom", name, 100)?;
        }
        self.check_week(&zone.schedule, false)?;
        if let Some(boost) = &zone.boost {
            boost
                .intent
                .config()
                .validate(false)
                .map_err(at("coup de chaud"))?;
            if boost.until <= boost.started_at {
                return Err("coup de chaud : la fin précède le début".into());
            }
        }
        let mut ids = BTreeSet::new();
        let mut anonymous = 0;
        for pause in &zone.pauses {
            match &pause.pause_id {
                Some(id) => {
                    check_pause_id(id)?;
                    if !ids.insert(id.as_str()) {
                        return Err(format!("pause « {id} » en double"));
                    }
                }
                None => anonymous += 1,
            }
            if pause.is_manual() != pause.manual.is_some() {
                return Err("le détail « manual » ne va qu'avec la pause du réglage manuel".into());
            }
            if let Some(info) = &pause.manual
                && info
                    .duration_minutes
                    .is_some_and(|d| d == 0 || d > MAX_DURATION_MINUTES)
            {
                return Err("réglage manuel : durée hors bornes (1 à 10080 minutes)".into());
            }
        }
        if anonymous > 1 {
            return Err("une seule pause sans identifiant".into());
        }
        let policy = zone.external_change_policy;
        if policy.duration_minutes == 0 || policy.duration_minutes > MAX_DURATION_MINUTES {
            return Err("politique de changement : durée hors bornes (1 à 10080 minutes)".into());
        }
        zone.preheat.validate().map_err(at("préchauffage"))?;
        zone.room.validate().map_err(at("sonde de pièce"))?;
        zone.comfort.validate().map_err(at("confort"))?;
        Ok(())
    }

    fn validate_profiles(&self) -> Result<(), String> {
        let mut keys = BTreeSet::new();
        for profile in &self.profiles {
            let context = format!("profil {}", profile.key);
            check_key("profil", &profile.key)?;
            check_name(&context, &profile.name, 100)?;
            if !keys.insert(profile.key.as_str()) {
                return Err(format!("profil « {} » en double", profile.key));
            }
            if let Some(color) = &profile.color {
                let ok = color.len() == 7
                    && color.starts_with('#')
                    && color[1..].chars().all(|c| c.is_ascii_hexdigit());
                if !ok {
                    return Err(format!("{context} : couleur attendue au format #RRGGBB"));
                }
            }
            if let Some(icon) = &profile.icon {
                check_name(&context, icon, 64)?;
            }
            if profile
                .description
                .as_ref()
                .is_some_and(|d| d.chars().count() > 500)
            {
                return Err(format!("{context} : description de 500 caractères au plus"));
            }
            for (zone, behavior) in &profile.zones {
                if !self.zones.contains_key(zone) {
                    return Err(format!("{context} : zone inconnue « {zone} »"));
                }
                if let ProfileZone::Schedule { schedule, .. } = behavior {
                    self.check_week(schedule, false)
                        .map_err(at(format!("{context}, zone {zone}")))?;
                }
            }
        }
        let mut keys = BTreeSet::new();
        let mut names = BTreeSet::new();
        for mode in &self.modes {
            let context = format!("mode {}", mode.key);
            check_key("mode", &mode.key)?;
            check_name(&context, &mode.name, 255)?;
            if !keys.insert(mode.key.as_str()) {
                return Err(format!("mode « {} » en double", mode.key));
            }
            let lower = mode.name.trim().to_lowercase();
            if RESERVED_MODE_NAMES.contains(&lower.as_str()) {
                return Err(format!("{context} : le nom « {} » est réservé", mode.name));
            }
            if !names.insert(lower) {
                return Err(format!("{context} : nom déjà pris"));
            }
            if mode.profile_ids.is_empty() {
                return Err(format!("{context} : au moins un profil"));
            }
            let mut ids = BTreeSet::new();
            for id in &mode.profile_ids {
                if self.profile(id).is_none() {
                    return Err(format!("{context} : profil inconnu « {id} »"));
                }
                if !ids.insert(id) {
                    return Err(format!("{context} : profil « {id} » en double"));
                }
            }
            if let Some(zone) = self.overlap(&mode.profile_ids) {
                return Err(format!(
                    "{context} : deux profils couvrent la même zone ({zone})"
                ));
            }
        }
        Ok(())
    }

    fn validate_selection(&self) -> Result<(), String> {
        let global = &self.global;
        let mut ids = BTreeSet::new();
        for id in &global.base_profile_ids {
            if self.profile(id).is_none() {
                return Err(format!("sélection : profil inconnu « {id} »"));
            }
            if !ids.insert(id) {
                return Err(format!("sélection : profil « {id} » en double"));
            }
        }
        if let Some(zone) = self.overlap(&global.base_profile_ids) {
            return Err(format!(
                "sélection : deux profils de base couvrent la même zone ({zone})"
            ));
        }
        if let Some(mode) = &global.base_mode_id
            && self.mode(mode).is_none()
        {
            return Err(format!("sélection : mode inconnu « {mode} »"));
        }
        for (zone, profile) in &global.zone_profile_overrides {
            if !self.zones.contains_key(zone) {
                return Err(format!("sélection : zone inconnue « {zone} »"));
            }
            if let Some(id) = profile
                && self.profile(id).is_none()
            {
                return Err(format!("sélection : profil inconnu « {id} »"));
            }
        }
        if global.mode == GlobalMode::Auto && global.paused_until.is_some() {
            return Err("sélection : une fin de pause sans pause".into());
        }
        Ok(())
    }

    /// Toutes les intentions qu'une zone peut recevoir de ses plannings
    /// (défaut et profils), pour les vérifier contre l'appareil.
    #[must_use]
    pub fn zone_configs(&self, zone: &str) -> Vec<BlockConfig> {
        let mut weeks: Vec<&Week> = Vec::new();
        if let Some(z) = self.zones.get(zone) {
            weeks.push(&z.schedule);
        }
        for profile in &self.profiles {
            if let Some(ProfileZone::Schedule { schedule, .. }) = profile.zones.get(zone) {
                weeks.push(schedule);
            }
        }
        let mut configs = Vec::new();
        for week in weeks {
            for (_, day) in week.days() {
                match &day.link {
                    Some(link) => match link.mode {
                        LinkMode::Hours => configs.extend(link.bindings.values().cloned()),
                        LinkMode::Full => {
                            if let Some(template) = self.template(&link.template) {
                                configs.extend(template.blocks.iter().map(|b| b.config.clone()));
                            }
                        }
                    },
                    None => configs.extend(day.blocks.iter().map(|b| b.config.clone())),
                }
            }
        }
        configs
            .into_iter()
            .filter_map(|config| match &config.preset_key {
                Some(key) => self.block_preset(key).map(|p| p.config.clone()),
                None => Some(config),
            })
            .collect()
    }
}

fn check_climate(entity: &str) -> Result<(), String> {
    match EntityId::new(entity) {
        Ok(id) if id.domain() == "climate" => Ok(()),
        _ => Err(format!("« {entity} » n'est pas un climate.*")),
    }
}

/// Copie une journée sur un groupe de jours (disposition de l'éditeur).
pub fn write_days(week: &mut Week, days: &[Weekday], day: &Day) {
    for weekday in days {
        *week.day_mut(*weekday) = day.clone();
    }
}

/// La place d'un jour (pour les tableaux de 7).
#[must_use]
pub fn index(weekday: Weekday) -> usize {
    weekday_index(weekday)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn hm(text: &str) -> Hm {
        text.parse().unwrap()
    }

    fn with_zone(schedule: &Value) -> Result<Document, String> {
        let text = json!({"zones": {"climate.salon": {"schedule": schedule}}}).to_string();
        Document::from_json(&text)
    }

    #[test]
    fn a_block_never_hands_over_to_the_device_schedule() {
        assert!(BlockConfig::preset("confort").validate(false).is_ok());
        let error = BlockConfig::preset("programme")
            .validate(false)
            .unwrap_err();
        assert!(error.contains("programme"), "{error}");
    }

    #[test]
    fn a_new_document_is_valid_and_seeded() {
        let document = Document::default();
        document.validate().unwrap();
        assert_eq!(document.templates.len(), 6);
        let text = serde_json::to_string(&document).unwrap();
        assert_eq!(Document::from_json(&text).unwrap(), document);
    }

    #[test]
    fn blocks_are_flat_and_sorted() {
        let document = with_zone(&json!({"monday": {"blocks": [
            {"start": "21:30", "action": "set_climate_options", "preset_mode": "eco"},
            {"start": "6:15", "action": "set_climate_options", "preset_mode": "confort"}
        ]}}))
        .unwrap();
        let day = &document.zones["climate.salon"].schedule.monday;
        assert_eq!(day.blocks[0].start, hm("06:15"));
        let written = serde_json::to_value(&day.blocks[0]).unwrap();
        assert_eq!(
            written,
            json!({"start": "06:15", "action": "set_climate_options", "preset_mode": "confort"})
        );
    }

    #[test]
    fn block_rules_are_enforced() {
        let bad = [
            json!({"start": "06:00"}),
            json!({"start": "06:00", "temperature": 20, "target_temp_low": 18, "target_temp_high": 22}),
            json!({"start": "06:00", "target_temp_low": 23, "target_temp_high": 22}),
            json!({"start": "06:00", "target_temp_low": 18}),
            json!({"start": "06:00", "temperature": true}),
            json!({"start": "06:00", "temperature": 20, "inconnu": 1}),
            json!({"start": "06:00", "action": "set_hvac_mode"}),
            json!({"start": "06:00", "action": "set_hvac_mode", "hvac_mode": "off"}),
            json!({"start": "06:00", "action": "set_hvac_mode", "hvac_mode": "heat", "temperature": 20}),
            json!({"start": "06:00", "action": "set_climate_options"}),
            json!({"start": "06:00", "action": "set_climate_options", "preset_mode": "eco", "hvac_mode": "heat"}),
            json!({"start": "06:00", "action": "turn_off", "temperature": 20}),
            json!({"start": "06:00", "temperature": 20, "temperature_only": true, "hvac_mode": "heat"}),
            json!({"start": "06:00", "action": "set_climate_options", "humidity": 120}),
            json!({"start": "06:00", "temperature": 50}),
            json!({"start": "06:00", "preset_key": "nuit"}),
            json!({"start": "25:00", "temperature": 20}),
        ];
        for block in bad {
            assert!(
                with_zone(&json!({"monday": {"blocks": [block.clone()]}})).is_err(),
                "{block}"
            );
        }
        let good = [
            json!({"start": "06:00", "temperature": 20}),
            json!({"start": "06:00", "temperature": 20, "hvac_mode": "heat", "preset_mode": "eco"}),
            json!({"start": "06:00", "target_temp_low": 18, "target_temp_high": 22}),
            json!({"start": "06:00", "temperature": 20, "temperature_only": true}),
            json!({"start": "06:00", "action": "set_hvac_mode", "hvac_mode": "heat"}),
            json!({"start": "06:00", "action": "set_climate_options", "preset_mode": "eco"}),
            json!({"start": "06:00", "action": "turn_off"}),
        ];
        for block in good {
            with_zone(&json!({"monday": {"blocks": [block.clone()]}}))
                .unwrap_or_else(|e| panic!("{block} : {e}"));
        }
        let duplicate = json!({"monday": {"blocks": [
            {"start": "06:00", "temperature": 20}, {"start": "06:00", "temperature": 19}
        ]}});
        assert!(with_zone(&duplicate).is_err());
    }

    #[test]
    fn references_and_links_are_checked() {
        let mut document = Document::default();
        document.block_presets.push(BlockPreset {
            key: "nuit".into(),
            name: "Nuit".into(),
            config: BlockConfig::temperature(17.0),
        });
        let mut zone = Zone::default();
        zone.schedule.monday.blocks = vec![Block::new(hm("22:00"), BlockConfig::reference("nuit"))];
        zone.schedule.tuesday.link = Some(TemplateLink {
            template: "home_day".into(),
            mode: LinkMode::Full,
            bindings: BTreeMap::new(),
        });
        document.zones.insert("climate.salon".into(), zone);
        document.validate().unwrap();

        // Lien « horaires » : une affectation par créneau.
        let mut broken = document.clone();
        broken
            .zones
            .get_mut("climate.salon")
            .unwrap()
            .schedule
            .tuesday
            .link = Some(TemplateLink {
            template: "home_day".into(),
            mode: LinkMode::Hours,
            bindings: BTreeMap::from([("home_day_0".into(), BlockConfig::temperature(20.0))]),
        });
        assert!(broken.validate().unwrap_err().contains("incomplètes"));

        // Un préréglage utilisé ne peut disparaître.
        let mut broken = document.clone();
        broken.block_presets.clear();
        assert!(broken.validate().is_err());
    }

    #[test]
    fn modes_cannot_overlap_and_names_are_reserved() {
        let mut document = Document::default();
        document
            .zones
            .insert("climate.salon".into(), Zone::default());
        for key in ["a", "b"] {
            document.profiles.push(Profile {
                key: key.into(),
                name: key.into(),
                icon: None,
                color: None,
                description: None,
                zones: BTreeMap::from([(
                    "climate.salon".into(),
                    ProfileZone::Pause {
                        action: PauseAction::Keep,
                    },
                )]),
            });
        }
        document.modes.push(Mode {
            key: "m".into(),
            name: "Vacances".into(),
            profile_ids: vec!["a".into(), "b".into()],
        });
        assert!(document.validate().unwrap_err().contains("même zone"));
        document.modes[0].profile_ids = vec!["a".into()];
        document.validate().unwrap();
        document.modes[0].name = "Manuel".into();
        assert!(document.validate().unwrap_err().contains("réservé"));
    }

    #[test]
    fn groups_own_their_members() {
        let mut document = Document::default();
        document.room_groups.insert(
            "group.bas".into(),
            RoomGroup {
                name: "Bas".into(),
                members: vec!["climate.salon".into(), "climate.cuisine".into()],
                temperature_entity_id: None,
                delivery_mode: DeliveryMode::Selected,
                delivery_entity_id: Some("climate.salon".into()),
            },
        );
        document.zones.insert("group.bas".into(), Zone::default());
        document.validate().unwrap();
        assert_eq!(document.targets("group.bas"), vec!["climate.salon"]);
        assert_eq!(document.zone_of("climate.cuisine"), Some("group.bas"));
        document
            .zones
            .insert("climate.salon".into(), Zone::default());
        assert!(document.validate().is_err());
    }

    #[test]
    fn pause_ids_follow_the_pattern() {
        assert!(check_pause_id("fenetre.salon:1").is_ok());
        assert!(check_pause_id(MANUAL_PAUSE_ID).is_ok());
        for bad in ["", "_x", "a b", &"a".repeat(129)] {
            assert!(check_pause_id(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn slugs_name_the_entities() {
        assert_eq!(zone_slug("climate.rdc"), "rdc");
        assert_eq!(zone_slug("group.bas"), "groupe_bas");
    }
}
