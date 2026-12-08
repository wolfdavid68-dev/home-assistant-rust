//! **Planning du chauffage** (`climat`), inspiré de Velair et réécrit en
//! Rust : un planning par semaine pour chaque zone (`climate.*` ou groupe
//! de pièce), des modèles de journée, des préréglages de bloc, des profils
//! et des modes de la maison, des forçages (coup de chaud, pause, réglage
//! manuel), un envoi fiable des ordres et la détection des changements faits
//! sur l'appareil.
//!
//! | Module | Rôle |
//! |---|---|
//! | [`model`] | le document enregistré et sa validation |
//! | [`resolve`] | (document, instant) → ce que reçoit chaque zone |
//! | [`capabilities`] | ce que sait faire un appareil |
//! | [`delivery`] | quoi envoyer, et l'est-ce arrivé |
//! | [`manual`] | les changements faits hors du planning |
//! | [`services`] | les services `climat.*` |
//! | [`engine`] | la tâche de fond : bus, minuteries, entités, événements |
//! | [`extension`] | les points d'extension (préchauffage, sonde, retour prévu, confort, diagnostic) |
//!
//! Une zone ajoutée est **en observation** : tout est calculé et publié,
//! aucun ordre ne part. La passer en pilotage réel est un geste explicite
//! (`climat.set_zone_options` avec `observe_only: false`).

pub mod capabilities;
pub mod comfort;
pub mod delivery;
pub mod diagnostics;
pub mod engine;
pub mod entities;
pub mod error;
pub mod extension;
pub mod manual;
pub mod model;
pub mod planned_return;
pub mod preheat;
pub mod resolve;
pub mod room;
pub mod services;
pub mod time;

pub use engine::{Climat, Config, Handle, Storage};
pub use error::ClimatError;
pub use extension::{Extension, ServiceKind};
pub use model::Document;

/// Le domaine des services et le propriétaire des entités.
pub const DOMAIN: &str = "climat";
/// Le nom des événements émis (`{event: <nom>, …}`).
pub const EVENT_TYPE: &str = "climat_event";
