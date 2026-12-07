//! Sonde de pièce / correction de consigne (spécification §2.5) :
//! **ébauche du lot 1**.
//!
//! Le lot 2 remplit ce module : réglages par zone ([`ZoneSettings`], dans
//! `Zone::room`) et l'extension [`Room`] (couche 6, par
//! [`Extension::adjust`]).

use serde::{Deserialize, Serialize};

use crate::extension::Extension;

/// Réglages de la sonde d'une zone (vide pour l'instant).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ZoneSettings {}

impl ZoneSettings {
    pub fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}

/// L'extension : ne fait rien tant que le lot 2 ne l'a pas écrite.
#[derive(Debug, Default)]
pub struct Room;

impl Extension for Room {
    fn name(&self) -> &'static str {
        "room"
    }
}
