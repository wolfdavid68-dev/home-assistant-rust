//! Diagnostic (spécification §9) : **ébauche du lot 1**.
//!
//! Le lot 4 remplit ce module : l'extension [`Diagnostics`] observe les
//! envois ([`crate::extension::Observation::Delivery`]) et publie
//! `sensor.climat_diagnostic` par [`Extension::entities`].

use crate::extension::Extension;

/// L'extension : ne fait rien tant que le lot 4 ne l'a pas écrite.
#[derive(Debug, Default)]
pub struct Diagnostics;

impl Extension for Diagnostics {
    fn name(&self) -> &'static str {
        "diagnostics"
    }
}
