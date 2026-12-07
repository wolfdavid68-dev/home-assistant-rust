//! Réglages du confort d'une zone (spécification §8.1), enregistrés dans
//! `Zone::comfort`.
//!
//! Écart avec Velair : la validation est **stricte** (une valeur hors
//! bornes est refusée avec un message, comme le reste du document) au lieu
//! de revenir aux valeurs par défaut sans rien dire.

use ha_core::EntityId;
use serde::{Deserialize, Serialize};

/// Une plage `[min, max]`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Range {
    pub min: f64,
    pub max: f64,
}

impl Range {
    fn check(self, label: &str, low: f64, high: f64) -> Result<(), String> {
        if !(self.min.is_finite() && self.max.is_finite()) {
            return Err(format!("confort : {label} doit être un nombre"));
        }
        if self.min < low || self.max > high {
            return Err(format!(
                "confort : {label} doit rester entre {low} et {high}"
            ));
        }
        if self.min >= self.max {
            return Err(format!(
                "confort : {label} : le minimum doit être inférieur au maximum"
            ));
        }
        Ok(())
    }
}

/// Le modèle de zone de confort (§8.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComfortModel {
    /// Plage d'humidité fixe.
    #[default]
    Simple,
    /// Pression de vapeur constante depuis la température de référence.
    Guided,
    /// Interpolation entre deux plages données aux bornes de température.
    TemperatureAware,
}

impl ComfortModel {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Simple => "simple",
            Self::Guided => "guided",
            Self::TemperatureAware => "temperature_aware",
        }
    }
}

/// Les deux plages du modèle `temperature_aware`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct TemperatureAware {
    pub at_temperature_min: Range,
    pub at_temperature_max: Range,
}

impl Default for TemperatureAware {
    fn default() -> Self {
        Self {
            at_temperature_min: Range {
                min: 45.0,
                max: 65.0,
            },
            at_temperature_max: Range {
                min: 35.0,
                max: 55.0,
            },
        }
    }
}

/// Le chiffre à publier pour une mesure dérivée : calculé ou lu sur une entité.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DerivedSource {
    /// Calculé par le hub depuis la température et l'humidité de la pièce.
    #[default]
    Computed,
    /// Lu sur une entité existante.
    Entity,
}

/// Une mesure dérivée (point de rosée, humidité absolue, Humidex).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Derived {
    pub enabled: bool,
    pub source: DerivedSource,
    pub entity_id: Option<String>,
}

/// Les trois mesures dérivées.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DerivedMetrics {
    pub dew_point: Derived,
    pub absolute_humidity: Derived,
    pub humidex: Derived,
}

/// L'air extérieur (comparaison et occasion d'aérer).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Outdoor {
    pub enabled: bool,
    pub temperature_entity: Option<String>,
    pub humidity_entity: Option<String>,
}

/// Seuils de l'occasion d'aérer.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Ventilation {
    /// Écart de température (°C) à partir duquel l'extérieur est « plus
    /// frais » ou « plus chaud ».
    pub temperature_threshold: f64,
    /// Écart d'humidité relative projetée (points).
    pub humidity_threshold: f64,
    /// Écart d'humidité absolue (g/m³).
    pub absolute_humidity_threshold: f64,
}

impl Default for Ventilation {
    fn default() -> Self {
        Self {
            temperature_threshold: 1.0,
            humidity_threshold: 5.0,
            absolute_humidity_threshold: 1.0,
        }
    }
}

/// Réglages du confort d'une zone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ZoneSettings {
    /// Désactivé par défaut : rien n'est calculé.
    pub enabled: bool,
    /// Sonde de température de la pièce (sinon `current_temperature` de la
    /// zone).
    pub temperature_entity: Option<String>,
    /// Sonde d'humidité (sinon `current_humidity` de la zone).
    pub humidity_entity: Option<String>,
    /// Sonde de CO2 (ppm) : sans elle, l'air n'est pas surveillé.
    pub co2_entity: Option<String>,
    pub temperature_range: Range,
    pub humidity_range: Range,
    pub comfort_model: ComfortModel,
    pub temperature_aware: TemperatureAware,
    /// CO2 « à surveiller » (ppm).
    pub co2_attention: f64,
    /// CO2 « mauvais » (ppm).
    pub co2_poor: f64,
    /// Une mesure plus vieille que cela est « périmée » (minutes).
    pub stale_after_minutes: u32,
    pub outdoor: Outdoor,
    pub ventilation: Ventilation,
    pub derived: DerivedMetrics,
}

impl Default for ZoneSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            temperature_entity: None,
            humidity_entity: None,
            co2_entity: None,
            temperature_range: Range {
                min: 20.0,
                max: 24.0,
            },
            humidity_range: Range {
                min: 40.0,
                max: 60.0,
            },
            comfort_model: ComfortModel::Simple,
            temperature_aware: TemperatureAware::default(),
            co2_attention: 1000.0,
            co2_poor: 1500.0,
            stale_after_minutes: 120,
            outdoor: Outdoor::default(),
            ventilation: Ventilation::default(),
            derived: DerivedMetrics::default(),
        }
    }
}

fn entity(label: &str, value: Option<&String>) -> Result<(), String> {
    match value {
        Some(id) if EntityId::new(id).is_err() => {
            Err(format!("confort : {label} « {id} » n'est pas une entité"))
        }
        _ => Ok(()),
    }
}

impl ZoneSettings {
    /// Les entités que ces réglages suivent (hors la zone elle-même).
    #[must_use]
    pub fn entities(&self) -> Vec<String> {
        let mut list: Vec<String> = [
            &self.temperature_entity,
            &self.humidity_entity,
            &self.co2_entity,
            &self.outdoor.temperature_entity,
            &self.outdoor.humidity_entity,
            &self.derived.dew_point.entity_id,
            &self.derived.absolute_humidity.entity_id,
            &self.derived.humidex.entity_id,
        ]
        .into_iter()
        .flatten()
        .cloned()
        .collect();
        list.sort();
        list.dedup();
        list
    }

    pub fn validate(&self) -> Result<(), String> {
        self.temperature_range
            .check("plage de température", 0.0, 50.0)?;
        self.humidity_range.check("plage d'humidité", 0.0, 100.0)?;
        self.temperature_aware.at_temperature_min.check(
            "humidité à la température minimale",
            0.0,
            100.0,
        )?;
        self.temperature_aware.at_temperature_max.check(
            "humidité à la température maximale",
            0.0,
            100.0,
        )?;
        if !(400.0..=10_000.0).contains(&self.co2_attention)
            || !(400.0..=10_000.0).contains(&self.co2_poor)
        {
            return Err("confort : les seuils de CO2 doivent rester entre 400 et 10000 ppm".into());
        }
        if self.co2_attention >= self.co2_poor {
            return Err(
                "confort : le seuil de CO2 « à surveiller » doit être inférieur au seuil « mauvais »"
                    .into(),
            );
        }
        if !(5..=1440).contains(&self.stale_after_minutes) {
            return Err("confort : une mesure est périmée après 5 à 1440 minutes".into());
        }
        let v = &self.ventilation;
        if !(0.1..=18.0).contains(&v.temperature_threshold) {
            return Err("confort : le seuil d'aération en température va de 0,1 à 18 °C".into());
        }
        if !(0.5..=50.0).contains(&v.humidity_threshold) {
            return Err("confort : le seuil d'aération en humidité va de 0,5 à 50 points".into());
        }
        if !(0.1..=10.0).contains(&v.absolute_humidity_threshold) {
            return Err(
                "confort : le seuil d'aération en humidité absolue va de 0,1 à 10 g/m³".into(),
            );
        }
        entity("sonde de température", self.temperature_entity.as_ref())?;
        entity("sonde d'humidité", self.humidity_entity.as_ref())?;
        entity("sonde de CO2", self.co2_entity.as_ref())?;
        entity(
            "température extérieure",
            self.outdoor.temperature_entity.as_ref(),
        )?;
        entity("humidité extérieure", self.outdoor.humidity_entity.as_ref())?;
        for (label, derived) in [
            ("point de rosée", &self.derived.dew_point),
            ("humidité absolue", &self.derived.absolute_humidity),
            ("humidex", &self.derived.humidex),
        ] {
            entity(label, derived.entity_id.as_ref())?;
            if derived.enabled
                && derived.source == DerivedSource::Entity
                && derived.entity_id.is_none()
            {
                return Err(format!(
                    "confort : {label} lu sur une entité demande son entity_id"
                ));
            }
        }
        if self.enabled && self.outdoor.enabled && self.outdoor.temperature_entity.is_none() {
            return Err(
                "confort : la comparaison avec l'extérieur demande une température extérieure"
                    .into(),
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_defaults_are_valid_and_match_velair() {
        let s = ZoneSettings::default();
        s.validate().unwrap();
        assert!(!s.enabled);
        assert_eq!(
            (s.temperature_range.min, s.temperature_range.max),
            (20.0, 24.0)
        );
        assert_eq!((s.humidity_range.min, s.humidity_range.max), (40.0, 60.0));
        assert_eq!((s.co2_attention, s.co2_poor), (1000.0, 1500.0));
        assert_eq!(s.stale_after_minutes, 120);
    }

    #[test]
    fn out_of_bounds_values_are_refused() {
        let broken = [
            ZoneSettings {
                temperature_range: Range {
                    min: 24.0,
                    max: 20.0,
                },
                ..ZoneSettings::default()
            },
            ZoneSettings {
                co2_attention: 1600.0,
                ..ZoneSettings::default()
            },
            ZoneSettings {
                stale_after_minutes: 2,
                ..ZoneSettings::default()
            },
            ZoneSettings {
                humidity_entity: Some("pas une entité".into()),
                ..ZoneSettings::default()
            },
            ZoneSettings {
                ventilation: Ventilation {
                    temperature_threshold: 30.0,
                    ..Ventilation::default()
                },
                ..ZoneSettings::default()
            },
        ];
        for settings in broken {
            assert!(settings.validate().is_err(), "{settings:?}");
        }
    }

    #[test]
    fn unknown_fields_are_refused() {
        let error = serde_json::from_str::<ZoneSettings>(r#"{"enabled": true, "oups": 1}"#);
        assert!(error.is_err());
    }
}
