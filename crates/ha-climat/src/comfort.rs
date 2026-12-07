//! Confort et qualité d'air (spécification §8) : **ébauche du lot 1**.
//!
//! Le lot 4 remplit ce module : réglages par zone ([`ZoneSettings`], dans
//! `Zone::comfort`) et l'extension [`Comfort`] (entités `_confort`,
//! `_aeration`, `_air`, par [`Extension::entities`]).

use serde::{Deserialize, Serialize};

use crate::extension::Extension;

/// Réglages du confort d'une zone (vide pour l'instant).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ZoneSettings {}

impl ZoneSettings {
    pub fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}

/// L'extension : ne fait rien tant que le lot 4 ne l'a pas écrite.
#[derive(Debug, Default)]
pub struct Comfort;

impl Extension for Comfort {
    fn name(&self) -> &'static str {
        "comfort"
    }
}
