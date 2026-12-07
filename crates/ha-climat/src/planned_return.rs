//! Absence et retour prévu (spécification §6) : **ébauche du lot 1**.
//!
//! Le lot 2 remplit ce module : réglages ([`Settings`], à la racine du
//! document), épisode en cours ([`Episode`]) et l'extension
//! [`PlannedReturn`] (couche 3 par [`Extension::return_target`], couche 0
//! par [`Extension::suppress_delivery`]).

use serde::{Deserialize, Serialize};

use crate::extension::Extension;

/// Réglages de l'absence et du retour prévu (vide pour l'instant).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {}

impl Settings {
    pub fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}

/// L'épisode d'absence en cours (vide pour l'instant).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Episode {}

impl Episode {
    pub fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}

/// L'extension : ne fait rien tant que le lot 2 ne l'a pas écrite.
#[derive(Debug, Default)]
pub struct PlannedReturn;

impl Extension for PlannedReturn {
    fn name(&self) -> &'static str {
        "planned_return"
    }
}
