//! Préchauffage adaptatif (spécification §5) : **ébauche du lot 1**.
//!
//! Le lot 2 remplit ce module sans toucher au moteur : les réglages par
//! zone ([`ZoneSettings`], dans `Zone::preheat`), ce qui est appris
//! ([`Learning`], à la racine du document) et l'extension [`Preheat`]
//! (couche 5 de la résolution, par [`Extension::preheated`]).

use serde::{Deserialize, Serialize};

use crate::extension::Extension;

/// Réglages du préchauffage d'une zone (vide pour l'instant).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ZoneSettings {}

impl ZoneSettings {
    pub fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}

/// Ce que le préchauffage a appris, par zone (vide pour l'instant).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Learning {}

impl Learning {
    pub fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}

/// L'extension : ne fait rien tant que le lot 2 ne l'a pas écrite.
#[derive(Debug, Default)]
pub struct Preheat;

impl Extension for Preheat {
    fn name(&self) -> &'static str {
        "preheat"
    }
}
