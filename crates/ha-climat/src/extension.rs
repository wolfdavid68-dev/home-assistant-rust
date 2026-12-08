//! Les **points d'extension** du moteur : ce que les lots 2 (préchauffage,
//! sonde de pièce, retour prévu) et 4 (confort, diagnostic) écrivent sans
//! toucher au reste du crate.
//!
//! # Principe
//!
//! Le moteur tient une liste ordonnée d'[`Extension`] (voir
//! [`defaults`]). Chacune :
//!
//! 1. range ses **réglages** et sa **mémoire persistée** dans des
//!    structures serde de son propre module, que [`crate::model`] embarque
//!    déjà : par zone `Zone::preheat` ([`crate::preheat::ZoneSettings`]),
//!    `Zone::room` ([`crate::room::ZoneSettings`]), `Zone::comfort`
//!    ([`crate::comfort::ZoneSettings`]) ; à la racine
//!    `Document::preheat_learning` ([`crate::preheat::Learning`]),
//!    `Document::planned_return` ([`crate::planned_return::Settings`]) et
//!    `Document::planned_return_episode` ([`crate::planned_return::Episode`]).
//!    Toutes ont `Default`, `#[serde(default)]` et une méthode
//!    `validate(&self) -> Result<(), String>` appelée par
//!    [`crate::model::Document::validate`] ;
//! 2. intervient dans la **résolution** (fonction pure
//!    [`crate::resolve::resolve_zone`]) aux rangs du §2.2 :
//!
//!    | Rang | Méthode | Effet |
//!    |---|---|---|
//!    | 0 | [`Extension::suppress_delivery`] | `true` : rien n'est envoyé à la zone |
//!    | 3 | [`Extension::return_target`] | l'intention de préparation / d'arrivée du retour prévu |
//!    | 5 | [`Extension::preheated`] | l'instant où appliquer **en avance** la prochaine occurrence |
//!    | 6 | [`Extension::adjust`] | corrige l'intention du bloc courant (sonde de pièce) |
//!
//!    Pour chaque rang, la première extension qui répond l'emporte ;
//! 3. vit avec le moteur : [`Extension::observe`] reçoit les
//!    [`Observation`] (démarrage, tic, changement d'état d'une entité
//!    suivie, ordre accepté, résultat d'un envoi) avec un [`ObserveCtx`] qui
//!    donne le document **en écriture**, l'heure, les états du noyau, et de
//!    quoi émettre des événements `climat_event` ou demander un renvoi ;
//!    [`Extension::next_wake`] dit quand la réveiller ;
//!    [`Extension::watched`] quelles entités suivre ;
//! 4. peut réclamer des **services** `climat.*` ([`Extension::services`],
//!    [`Extension::service`]), publier des **entités**
//!    ([`Extension::entities`]) et ajouter sa **vue** à `GET /api/climat`
//!    ([`Extension::view`], placée sous `extensions.<nom>`).
//!
//! Les ébauches du lot 1 ne surchargent aucune méthode : toutes les valeurs
//! par défaut ci-dessous veulent dire « rien ».

use std::sync::Arc;

use ha_core::{Attributes, EntityId, State, StateMachine};
use jiff::Timestamp;
use jiff::tz::TimeZone;
use serde_json::Value;

use crate::delivery::Status;
use crate::model::{Document, Intent};
use crate::resolve::Occurrence;

/// Lecture des états du noyau. Le moteur passe la [`StateMachine`] ; les
/// tests une simple table.
pub trait States: Send + Sync {
    /// L'état d'une entité, s'il existe.
    fn state(&self, entity_id: &str) -> Option<Arc<State>>;
}

impl States for StateMachine {
    fn state(&self, entity_id: &str) -> Option<Arc<State>> {
        self.get(&EntityId::new(entity_id).ok()?)
    }
}

/// Aucun état : pour un calcul sans appareil (aperçu, tests).
#[derive(Debug, Default, Clone, Copy)]
pub struct NoStates;

impl States for NoStates {
    fn state(&self, _entity_id: &str) -> Option<Arc<State>> {
        None
    }
}

/// Ce qu'une extension lit pendant la résolution : tout en lecture seule.
#[derive(Clone, Copy)]
pub struct Ctx<'a> {
    pub document: &'a Document,
    /// L'instant du calcul.
    pub now: Timestamp,
    /// Le fuseau de la maison.
    pub tz: &'a TimeZone,
    pub states: &'a dyn States,
}

/// Ce qu'une extension reçoit pendant [`Extension::observe`] et
/// [`Extension::service`] : le document en écriture, et de quoi agir.
pub struct ObserveCtx<'a> {
    /// Le document : toute modification est enregistrée si
    /// [`ObserveCtx::changed`] est appelé (et validée avant).
    pub document: &'a mut Document,
    pub now: Timestamp,
    pub tz: &'a TimeZone,
    pub states: &'a dyn States,
    events: Vec<(String, Attributes)>,
    deliveries: Vec<String>,
    changed: bool,
}

impl<'a> ObserveCtx<'a> {
    #[must_use]
    pub fn new(
        document: &'a mut Document,
        now: Timestamp,
        tz: &'a TimeZone,
        states: &'a dyn States,
    ) -> Self {
        Self {
            document,
            now,
            tz,
            states,
            events: Vec::new(),
            deliveries: Vec::new(),
            changed: false,
        }
    }

    /// Le même contexte en lecture seule.
    #[must_use]
    pub fn read(&self) -> Ctx<'_> {
        Ctx {
            document: self.document,
            now: self.now,
            tz: self.tz,
            states: self.states,
        }
    }

    /// Émet `climat_event` avec `{event: name, …data}` (spécification §7.3).
    pub fn fire(&mut self, name: &str, data: Attributes) {
        self.events.push((name.to_owned(), data));
    }

    /// Le document a changé : le moteur le valide et l'enregistre (sans
    /// changer la révision de la configuration).
    pub fn changed(&mut self) {
        self.changed = true;
    }

    /// Recalcule la zone et lui renvoie son intention, même inchangée.
    pub fn deliver(&mut self, zone: &str) {
        self.deliveries.push(zone.to_owned());
    }

    /// Ce que l'extension a demandé : (événements, zones à renvoyer,
    /// document modifié).
    #[must_use]
    pub fn finish(self) -> (Vec<(String, Attributes)>, Vec<String>, bool) {
        (self.events, self.deliveries, self.changed)
    }
}

/// Ce qui arrive au moteur.
#[derive(Debug, Clone, Copy)]
pub enum Observation<'a> {
    /// Le moteur démarre (document chargé, entités pas encore publiées).
    Started,
    /// Le moteur se réveille (heure d'un bloc, échéance, [`Extension::next_wake`],
    /// ou au plus une minute après le précédent tic).
    Tick,
    /// Une entité suivie (zone, membre de groupe, ou [`Extension::watched`])
    /// a changé.
    StateChanged {
        entity_id: &'a str,
        old: Option<&'a State>,
        new: Option<&'a State>,
    },
    /// Un ordre a été accepté par l'intégration de l'appareil.
    Applied {
        zone: &'a str,
        intent: &'a Intent,
        /// Pourquoi il est parti (`scheduled_event`, `boost`…).
        source: &'a str,
    },
    /// L'état d'envoi d'une zone a changé.
    Delivery { zone: &'a str, status: Status },
    /// La liste des problèmes signalés par les extensions
    /// ([`Extension::problems`]) a changé : la voici en entier. Le
    /// diagnostic s'en sert ; les autres l'ignorent.
    Problems(&'a [Problem]),
}

/// Un problème qu'une extension signale au diagnostic (sonde de pièce
/// muette, retour prévu illisible…). Le même (code, zone, entité) ne
/// s'annonce qu'une fois.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    /// Code stable, en `snake_case` (`room_sensor_unavailable`…).
    pub code: String,
    /// `true` : une erreur ; `false` : un avertissement.
    pub error: bool,
    /// Catégorie de l'historique (`availability`, `control`…).
    pub category: &'static str,
    pub zone: Option<String>,
    pub entity_id: Option<String>,
    /// Phrase pour l'écran.
    pub message: String,
}

/// Un service `climat.*` réclamé par une extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServiceSpec {
    pub name: &'static str,
    pub kind: ServiceKind,
}

/// Qui peut appeler un service par l'API.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceKind {
    /// Geste du quotidien (coup de chaud, pause, mode) : comme commander un
    /// appareil.
    Daily,
    /// Édition (plannings, zones, réglages) : comme modifier une
    /// automatisation.
    Edit,
}

/// Une entité publiée par une extension (propriétaire `climat`).
#[derive(Debug, Clone, PartialEq)]
pub struct EntityState {
    pub entity_id: EntityId,
    pub state: String,
    pub attributes: Attributes,
}

/// Une extension du moteur. Toutes les méthodes ont une valeur par défaut
/// qui ne fait rien.
pub trait Extension: Send {
    /// Le nom de l'extension : clé de sa vue dans `GET /api/climat`
    /// (`preheat`, `room`, `planned_return`, `comfort`, `diagnostics`).
    fn name(&self) -> &'static str;

    /// Rang 0 : `true` empêche tout envoi à la zone (l'appareil garde son
    /// état), par exemple pendant la bascule d'un départ.
    fn suppress_delivery(&self, _ctx: &Ctx<'_>, _zone: &str) -> bool {
        false
    }

    /// Rang 3 : l'intention imposée par le retour prévu (préparation ou
    /// arrivée).
    fn return_target(&self, _ctx: &Ctx<'_>, _zone: &str) -> Option<Intent> {
        None
    }

    /// Rang 5 : si la prochaine occurrence `next` doit être appliquée en
    /// avance, l'instant de départ (avant `next.when`). Le moteur
    /// l'applique dès que `now` atteint cet instant, avec
    /// `Occurrence::target_when = Some(next.when)`.
    fn preheated(&self, _ctx: &Ctx<'_>, _zone: &str, _next: &Occurrence) -> Option<Timestamp> {
        None
    }

    /// Rang 6 : corrige l'intention du bloc courant (sonde de pièce). `None`
    /// la laisse telle quelle.
    fn adjust(&self, _ctx: &Ctx<'_>, _zone: &str, _intent: &Intent) -> Option<Intent> {
        None
    }

    /// Les entités à suivre en plus des zones et de leurs membres (sondes,
    /// présence…).
    fn watched(&self, _document: &Document) -> Vec<String> {
        Vec::new()
    }

    /// Un événement du moteur (voir [`Observation`]).
    fn observe(&mut self, _ctx: &mut ObserveCtx<'_>, _observation: &Observation<'_>) {}

    /// Quand réveiller le moteur pour cette extension.
    fn next_wake(&self, _ctx: &Ctx<'_>) -> Option<Timestamp> {
        None
    }

    /// Les problèmes que l'extension voit en ce moment. Le moteur les
    /// relit après chaque [`Extension::observe`] et prévient le diagnostic
    /// quand la liste change ([`Observation::Problems`]).
    fn problems(&self, _ctx: &Ctx<'_>) -> Vec<Problem> {
        Vec::new()
    }

    /// Les services `climat.*` que l'extension traite.
    fn services(&self) -> &'static [ServiceSpec] {
        &[]
    }

    /// Traite un de ses services. `zone` : la zone visée, s'il y en a une
    /// (sinon le service vise `select.climat_mode`).
    fn service(
        &mut self,
        _ctx: &mut ObserveCtx<'_>,
        name: &str,
        _zone: Option<&str>,
        _data: &Attributes,
    ) -> Result<(), String> {
        Err(format!("service climat.{name} inconnu"))
    }

    /// Les entités publiées par l'extension (republiées après chaque
    /// calcul ; le noyau ne publie que ce qui change).
    fn entities(&self, _ctx: &Ctx<'_>) -> Vec<EntityState> {
        Vec::new()
    }

    /// Sa vue dans `GET /api/climat` (sous `extensions.<nom>`).
    fn view(&self, _ctx: &Ctx<'_>) -> Value {
        Value::Null
    }
}

/// La liste des extensions, dans l'ordre où elles sont consultées.
pub type Extensions = Vec<Box<dyn Extension>>;

/// Les extensions du hub : retour prévu, préchauffage, sonde de pièce,
/// confort, diagnostic.
#[must_use]
#[allow(
    clippy::default_constructed_unit_structs,
    reason = "les ébauches sont des structures vides tant que leur lot n'est pas intégré"
)]
pub fn defaults() -> Extensions {
    vec![
        Box::new(crate::planned_return::PlannedReturn::default()),
        Box::new(crate::preheat::Preheat::default()),
        Box::new(crate::room::Room::default()),
        Box::new(crate::comfort::Comfort::default()),
        Box::new(crate::diagnostics::Diagnostics::default()),
    ]
}
