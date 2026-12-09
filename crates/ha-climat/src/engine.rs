//! La tâche de fond du planning : elle tient le document, écoute le bus,
//! se réveille à l'heure des blocs et des échéances, envoie les ordres
//! (voir [`crate::delivery`]), suit les changements manuels (voir
//! [`crate::manual`]), publie les entités et émet les événements
//! `climat_event`.
//!
//! On lui parle par le bus (services `climat.*`, `select.select_option` sur
//! `select.climat_mode`, `switch.turn_on` / `turn_off` sur
//! `switch.climat_planning`) ou par sa [`Handle`] (l'API, qui attend la
//! réponse).
//!
//! Démarrage (décision 6) : le bloc courant n'est pas renvoyé, sauf
//! réglage `apply_on_startup` ; les forçages échus pendant l'arrêt sont
//! clos, avec leurs événements, et la zone reprend son planning.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use ha_core::{Attributes, Background, CancellationToken, Core, EntityId, Event, Origin};
use ha_storage::Store;
use jiff::Timestamp;
use jiff::tz::TimeZone;
use serde_json::{Map, Value, json};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::time::Instant;
use tracing::{debug, info, warn};

use crate::capabilities::{Capabilities, is_unavailable};
use crate::delivery::{self, ANSWERING, Call, QUICK, REPLY_TIMEOUT, Report, Status, Timing};
use crate::error::ClimatError;
use crate::extension::{
    self, Ctx, Extensions, Observation, ObserveCtx, Problem, ServiceKind, States,
};
use crate::manual::{Change, Tracker};
use crate::model::{
    DEVICE_SCHEDULE_PRESETS, Document, ExternalAction, GlobalMode, Intent, PauseAction,
};
use crate::resolve::{self, Occurrence, Resolution, Source};
use crate::services::{self, MODE_ENTITY, OneShot, Outcome, PLANNING_ENTITY, ServiceCtx};
use crate::{DOMAIN, EVENT_TYPE, entities};

/// Le moteur se réveille au moins aussi souvent.
const MAX_SLEEP: Duration = Duration::from_mins(1);
/// Demandes en attente, au plus.
const QUEUE: usize = 32;
/// Numéros d'ordres du moteur retenus (pour reconnaître les siens sur le bus).
const OWN_COMMANDS: usize = 256;
/// Une séquence d'appels sans contrôle (ordre ponctuel).
const ONE_SHOT: Timing = Timing { checks: &[] };

/// L'heure du moteur. Les tests prennent une horloge « virtuelle » qui
/// avance avec le temps de tokio (`tokio::time::pause`).
#[derive(Debug, Clone)]
pub enum Clock {
    System,
    Virtual { start: Timestamp, origin: Instant },
}

impl Clock {
    /// Une horloge qui part de `start` et suit le temps de tokio.
    #[must_use]
    pub fn virtual_at(start: Timestamp) -> Self {
        Self::Virtual {
            start,
            origin: Instant::now(),
        }
    }

    #[must_use]
    pub fn now(&self) -> Timestamp {
        match self {
            Self::System => Timestamp::now(),
            Self::Virtual { start, origin } => {
                let elapsed = jiff::SignedDuration::try_from(origin.elapsed()).unwrap_or_default();
                start.checked_add(elapsed).unwrap_or(*start)
            }
        }
    }
}

/// Où le document est enregistré : la base SQLite du hub, ou la mémoire
/// (tests).
#[derive(Debug, Clone)]
pub enum Storage {
    Sqlite(Store),
    Memory(Arc<std::sync::Mutex<Option<(String, i64)>>>),
}

impl From<Store> for Storage {
    fn from(store: Store) -> Self {
        Self::Sqlite(store)
    }
}

impl Storage {
    /// Un stockage en mémoire, vide.
    #[must_use]
    pub fn memory() -> Self {
        Self::Memory(Arc::default())
    }

    async fn load(&self) -> Result<Option<(String, i64)>, ClimatError> {
        match self {
            Self::Sqlite(store) => store
                .climat()
                .await
                .map(|stored| stored.map(|s| (s.document, s.revision)))
                .map_err(|error| ClimatError::Storage(error.to_string())),
            Self::Memory(cell) => Ok(cell
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone()),
        }
    }

    async fn save(
        &self,
        document: &str,
        expected: i64,
        revision: i64,
        by: &str,
    ) -> Result<bool, ClimatError> {
        match self {
            Self::Sqlite(store) => store
                .save_climat(document, expected, revision, by)
                .await
                .map_err(|error| ClimatError::Storage(error.to_string())),
            Self::Memory(cell) => {
                let mut cell = cell
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let current = cell.as_ref().map_or(0, |(_, r)| *r);
                if current != expected {
                    return Ok(false);
                }
                *cell = Some((document.to_owned(), revision));
                Ok(true)
            }
        }
    }
}

/// Le réglage du moteur.
pub struct Config {
    /// Le fuseau de la maison.
    pub tz: TimeZone,
    pub clock: Clock,
    /// Les extensions, dans l'ordre où elles sont consultées.
    pub extensions: Extensions,
}

impl Config {
    /// Le fuseau donné, l'horloge du système, les extensions du hub.
    #[must_use]
    pub fn new(tz: TimeZone) -> Self {
        Self {
            tz,
            clock: Clock::System,
            extensions: extension::defaults(),
        }
    }
}

enum Request {
    View(oneshot::Sender<Value>),
    Call {
        origin: Origin,
        service: String,
        entity: Option<String>,
        data: Attributes,
        expected_revision: Option<i64>,
        reply: oneshot::Sender<Result<i64, ClimatError>>,
    },
    Preview {
        service: String,
        entity: Option<String>,
        data: Attributes,
        reply: oneshot::Sender<Result<Value, ClimatError>>,
    },
}

/// Ce que l'API garde pour parler au moteur.
#[derive(Debug, Clone)]
pub struct Handle {
    requests: mpsc::Sender<Request>,
    kinds: Arc<BTreeMap<String, ServiceKind>>,
}

impl std::fmt::Debug for Request {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Request")
    }
}

impl Handle {
    /// Le type d'un service (moteur ou extension), s'il existe.
    #[must_use]
    pub fn service_kind(&self, service: &str) -> Option<ServiceKind> {
        self.kinds.get(service).copied()
    }

    /// La vue complète (`GET /api/climat`).
    pub async fn view(&self) -> Result<Value, ClimatError> {
        let (reply, answer) = oneshot::channel();
        self.requests
            .send(Request::View(reply))
            .await
            .map_err(|_| ClimatError::Stopped)?;
        answer.await.map_err(|_| ClimatError::Stopped)
    }

    /// Appelle un service et attend son résultat : la révision de la
    /// configuration après coup.
    pub async fn call(
        &self,
        origin: Origin,
        service: &str,
        entity: Option<String>,
        data: Attributes,
        expected_revision: Option<i64>,
    ) -> Result<i64, ClimatError> {
        let (reply, answer) = oneshot::channel();
        self.requests
            .send(Request::Call {
                origin,
                service: service.to_owned(),
                entity,
                data,
                expected_revision,
                reply,
            })
            .await
            .map_err(|_| ClimatError::Stopped)?;
        answer.await.map_err(|_| ClimatError::Stopped)?
    }

    /// Ce que donnerait un service, sans rien enregistrer ni envoyer.
    pub async fn preview(
        &self,
        service: &str,
        entity: Option<String>,
        data: Attributes,
    ) -> Result<Value, ClimatError> {
        let (reply, answer) = oneshot::channel();
        self.requests
            .send(Request::Preview {
                service: service.to_owned(),
                entity,
                data,
                reply,
            })
            .await
            .map_err(|_| ClimatError::Stopped)?;
        answer.await.map_err(|_| ClimatError::Stopped)?
    }
}

/// Le planning du chauffage, en marche.
#[derive(Debug)]
pub struct Climat {
    task: Background,
    handle: Handle,
}

impl Climat {
    /// Charge le document (ou en crée un vide) et démarre le moteur.
    pub async fn start(
        core: Arc<Core>,
        store: impl Into<Storage>,
        config: Config,
    ) -> Result<Self, ClimatError> {
        let store = store.into();
        let stored = store.load().await?;
        let (document, revision) = if let Some((text, revision)) = stored {
            (
                Document::from_json(&text).map_err(|error| {
                    ClimatError::Invalid(format!("planning enregistré illisible : {error}"))
                })?,
                revision,
            )
        } else {
            let document = Document::default();
            let text = serde_json::to_string(&document)
                .map_err(|e| ClimatError::Storage(e.to_string()))?;
            if !store.save(&text, 0, 1, DOMAIN).await? {
                return Err(ClimatError::Conflict { current: 0 });
            }
            (document, 1)
        };
        let mut kinds: BTreeMap<String, ServiceKind> = services::SERVICES
            .iter()
            .map(|s| (s.name.to_owned(), s.kind))
            .collect();
        for extension in &config.extensions {
            for spec in extension.services() {
                kinds.entry(spec.name.to_owned()).or_insert(spec.kind);
            }
        }
        let (requests, requests_rx) = mpsc::channel(QUEUE);
        let (internal, internal_rx) = mpsc::unbounded_channel();
        let events = core.bus.subscribe();
        // Les entités d'avant le redémarrage : celles d'une zone retirée
        // entre-temps disparaîtront à la première publication.
        let published = core.states.owned_by(DOMAIN).into_iter().collect();
        let engine = Engine {
            core,
            store,
            tz: config.tz,
            clock: config.clock,
            extensions: config.extensions,
            document,
            revision,
            zones: BTreeMap::new(),
            trackers: HashMap::new(),
            own: VecDeque::new(),
            own_set: HashSet::new(),
            internal,
            published,
            forced: BTreeMap::new(),
            problems: Vec::new(),
            resolutions: Vec::new(),
            dirty: false,
            next_tick: Instant::now() + MAX_SLEEP,
        };
        let task = Background::spawn("le planning du chauffage", move |token| {
            engine.run(requests_rx, internal_rx, events, token)
        });
        Ok(Self {
            task,
            handle: Handle {
                requests,
                kinds: Arc::new(kinds),
            },
        })
    }

    #[must_use]
    pub fn handle(&self) -> Handle {
        self.handle.clone()
    }

    pub async fn stop(self) {
        self.task.stop().await;
    }
}

/// Un envoi en cours.
#[derive(Debug)]
struct Job {
    generation: u64,
    /// L'intention à contrôler (`None` : ordre ponctuel).
    intent: Option<Intent>,
    block: Option<Occurrence>,
    source: String,
    calls: VecDeque<Call>,
    /// Le numéro de l'ordre dont on attend la réponse.
    waiting: Option<u64>,
    check_at: Option<Instant>,
    check_index: usize,
    attempt: u8,
    timing: Timing,
    answering: bool,
    failed: Option<String>,
    committed: bool,
}

#[derive(Debug, Default)]
struct ZoneRuntime {
    last_key: Option<(Intent, Option<Timestamp>)>,
    report: Report,
    generation: u64,
    job: Option<Job>,
    /// Un appareil était indisponible : l'envoi reprendra à son retour.
    awaiting: bool,
}

enum Internal {
    Reply {
        zone: String,
        generation: u64,
        command: u64,
        result: Result<(), String>,
    },
}

struct Engine {
    core: Arc<Core>,
    store: Storage,
    tz: TimeZone,
    clock: Clock,
    extensions: Extensions,
    document: Document,
    revision: i64,
    zones: BTreeMap<String, ZoneRuntime>,
    trackers: HashMap<String, Tracker>,
    own: VecDeque<u64>,
    own_set: HashSet<u64>,
    internal: mpsc::UnboundedSender<Internal>,
    published: BTreeSet<EntityId>,
    /// Zones à renvoyer au prochain calcul, et pourquoi.
    forced: BTreeMap<String, String>,
    /// Les problèmes signalés par les extensions, tels qu'annoncés au
    /// diagnostic la dernière fois.
    problems: Vec<Problem>,
    resolutions: Vec<Resolution>,
    /// Le document a changé sans nouvelle révision : à enregistrer.
    dirty: bool,
    /// Le prochain réveil périodique. Une échéance fixe : la recalculer à
    /// chaque tour (« dans une minute ») la repousserait à chaque événement
    /// du hub, et sur un hub où des capteurs changent sans arrêt elle
    /// n'arriverait jamais.
    next_tick: Instant,
}

fn origin_label(origin: &Origin) -> String {
    match origin {
        Origin::System => DOMAIN.to_owned(),
        Origin::User(name) => name.clone(),
        Origin::Automation(name) => format!("automatisation:{name}"),
        Origin::Script(name) => format!("script:{name}"),
        Origin::Scene(name) => format!("scène:{name}"),
        Origin::Voice => "voix".to_owned(),
        Origin::Agent(name) => format!("assistant:{name}"),
    }
}

fn source_of(resolution: &Resolution) -> &'static str {
    match resolution.source {
        Source::Schedule => "scheduled_event",
        Source::Preheat => "preconditioning",
        Source::Boost => "boost",
        Source::ZonePause | Source::Manual => "zone_paused",
        Source::ProfilePause => "profile_paused",
        Source::PlannedReturn => "planned_return",
        other => other.as_str(),
    }
}

fn to_attributes(value: Value) -> Attributes {
    match value {
        Value::Object(map) => map,
        _ => Attributes::new(),
    }
}

impl Engine {
    fn now(&self) -> Timestamp {
        self.clock.now()
    }

    fn states(&self) -> &dyn States {
        &self.core.states
    }

    async fn run(
        mut self,
        mut requests: mpsc::Receiver<Request>,
        mut internal: mpsc::UnboundedReceiver<Internal>,
        mut events: broadcast::Receiver<Arc<Event>>,
        token: CancellationToken,
    ) {
        info!(
            "planning du chauffage : {} zone(s)",
            self.document.zones.len()
        );
        self.startup();
        self.flush().await;
        loop {
            let wake = self.wake_at();
            tokio::select! {
                () = token.cancelled() => break,
                Some(request) = requests.recv() => self.request(request).await,
                Some(message) = internal.recv() => self.internal(message),
                received = events.recv() => match received {
                    Ok(event) => self.event(&event).await,
                    Err(broadcast::error::RecvError::Lagged(missed)) => {
                        warn!("planning du chauffage : {missed} événements manqués, on recalcule");
                        self.refresh();
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                () = tokio::time::sleep_until(wake) => self.tick(),
            }
            self.flush().await;
        }
        info!("planning du chauffage arrêté");
    }

    // ------------------------------------------------------------------
    // Démarrage, réveils
    // ------------------------------------------------------------------

    fn startup(&mut self) {
        self.observe_extensions(&Observation::Started);
        let mut out = Outcome::default();
        let now = self.now();
        let ctx = ServiceCtx {
            now,
            tz: &self.tz,
            states: &self.core.states,
        };
        services::expire(&mut self.document, &ctx, &mut out);
        // L'état des zones d'abord : une restauration due pendant l'arrêt
        // (fin d'un coup de chaud) part dès maintenant.
        for zone in self.document.zones.keys() {
            self.zones.entry(zone.clone()).or_default();
        }
        self.absorb(out);
        let resolutions = self.resolve_all();
        let apply = self.document.settings.apply_on_startup;
        for resolution in &resolutions {
            // Un thermostat resté sur son propre programme est repris tout
            // de suite, sans attendre le bloc suivant.
            let apply = apply || self.on_device_schedule(&resolution.zone);
            let runtime = self.zones.entry(resolution.zone.clone()).or_default();
            if apply {
                self.forced
                    .entry(resolution.zone.clone())
                    .or_insert_with(|| "startup".into());
            } else if !self.forced.contains_key(&resolution.zone) {
                runtime.last_key = resolution.key();
            }
        }
        self.refresh();
    }

    /// Un appareil de la zone est-il sur son propre programme ?
    fn on_device_schedule(&self, zone: &str) -> bool {
        self.document.targets(zone).iter().any(|target| {
            self.states().state(target).is_some_and(|state| {
                state
                    .attributes()
                    .get("preset_mode")
                    .and_then(Value::as_str)
                    .is_some_and(|preset| DEVICE_SCHEDULE_PRESETS.contains(&preset))
            })
        })
    }

    fn tick(&mut self) {
        let now = Instant::now();
        if now >= self.next_tick {
            self.next_tick = now + MAX_SLEEP;
        }
        let due: Vec<String> = self
            .zones
            .iter()
            .filter(|(_, z)| {
                z.job
                    .as_ref()
                    .and_then(|j| j.check_at)
                    .is_some_and(|t| t <= now)
            })
            .map(|(zone, _)| zone.clone())
            .collect();
        for zone in due {
            self.check(&zone);
        }
        self.observe_extensions(&Observation::Tick);
        self.refresh();
    }

    /// Le prochain réveil : contrôle d'un envoi, bloc, échéance, extension,
    /// ou au plus tard dans une minute.
    fn wake_at(&self) -> Instant {
        let now = Instant::now();
        let wall = self.now();
        let mut wake = self.next_tick;
        for runtime in self.zones.values() {
            if let Some(at) = runtime.job.as_ref().and_then(|j| j.check_at) {
                wake = wake.min(at);
            }
        }
        let ctx = Ctx {
            document: &self.document,
            now: wall,
            tz: &self.tz,
            states: self.states(),
        };
        let mut instants: Vec<Timestamp> = self
            .extensions
            .iter()
            .filter_map(|e| e.next_wake(&ctx))
            .collect();
        instants.extend(resolve::next_change(
            &self.document,
            &self.resolutions,
            wall,
        ));
        for instant in instants {
            let delta = instant.duration_since(wall);
            let delta = Duration::try_from(delta).unwrap_or_default();
            wake = wake.min(now + delta + Duration::from_millis(1));
        }
        wake
    }

    // ------------------------------------------------------------------
    // Calcul
    // ------------------------------------------------------------------

    fn resolve_all(&self) -> Vec<Resolution> {
        let ctx = Ctx {
            document: &self.document,
            now: self.now(),
            tz: &self.tz,
            states: self.states(),
        };
        resolve::resolve_all(&ctx, &self.extensions)
    }

    fn resolve_zone(&self, zone: &str) -> Resolution {
        let ctx = Ctx {
            document: &self.document,
            now: self.now(),
            tz: &self.tz,
            states: self.states(),
        };
        resolve::resolve_zone(&ctx, &self.extensions, zone)
    }

    /// Clôt les échéances, recalcule chaque zone, envoie ce qui a changé et
    /// publie les entités.
    fn refresh(&mut self) {
        let mut out = Outcome::default();
        let ctx = ServiceCtx {
            now: self.now(),
            tz: &self.tz,
            states: &self.core.states,
        };
        services::expire(&mut self.document, &ctx, &mut out);
        self.absorb(out);
        self.zones
            .retain(|zone, _| self.document.zones.contains_key(zone));
        let resolutions = self.resolve_all();
        for resolution in &resolutions {
            let key = resolution.key();
            let forced = self.forced.remove(&resolution.zone);
            let runtime = self.zones.entry(resolution.zone.clone()).or_default();
            if forced.is_some() || runtime.last_key != key {
                runtime.last_key = key;
                let source = forced.unwrap_or_else(|| source_of(resolution).to_owned());
                self.start_delivery(resolution, &source);
            } else if self
                .document
                .zones
                .get(&resolution.zone)
                .is_some_and(|z| z.observe_only)
            {
                // En observation : ce qui serait envoyé suit l'état de l'appareil.
                self.observe_only(resolution);
            }
        }
        self.forced.clear();
        self.resolutions = resolutions;
        self.publish();
    }

    /// Les appareils d'une zone, avec leurs capacités et leur état.
    fn targets(&self, zone: &str) -> Vec<delivery::Target> {
        self.document
            .targets(zone)
            .into_iter()
            .map(|entity| {
                let state = self.states().state(&entity);
                let caps = Capabilities::of(state.as_deref());
                (entity, caps, state)
            })
            .collect()
    }

    // ------------------------------------------------------------------
    // Envoi
    // ------------------------------------------------------------------

    fn set_report(&mut self, zone: &str, update: impl FnOnce(&mut Report)) {
        let now = self.now();
        let Some(runtime) = self.zones.get_mut(zone) else {
            return;
        };
        let previous = runtime.report.clone();
        update(&mut runtime.report);
        // La date ne change que si quelque chose a changé : sinon l'entité
        // `_envoi` serait republiée à chaque calcul.
        if runtime.report == previous {
            return;
        }
        runtime.report.updated_at = Some(now);
        let status = runtime.report.status;
        if status != previous.status {
            self.observe_extensions(&Observation::Delivery { zone, status });
        }
    }

    fn observe_only(&mut self, resolution: &Resolution) {
        let would = resolution
            .intent
            .as_ref()
            .map(|intent| delivery::plan_zone(&self.targets(&resolution.zone), intent));
        self.set_report(&resolution.zone, |report| {
            report.status = Status::Observing;
            report.would_send = would.and_then(Result::ok);
        });
    }

    fn start_delivery(&mut self, resolution: &Resolution, source: &str) {
        let zone = resolution.zone.as_str();
        let Some(runtime) = self.zones.get_mut(zone) else {
            return;
        };
        runtime.generation += 1;
        runtime.job = None;
        runtime.awaiting = false;
        let generation = runtime.generation;
        let Some(intent) = resolution.intent.clone() else {
            return;
        };
        let observe = self.document.zones.get(zone).is_none_or(|z| z.observe_only);
        let targets = self.targets(zone);
        let source_owned = source.to_owned();
        if observe {
            let would = delivery::plan_zone(&targets, &intent);
            debug!("{zone} (observation) : {} ({source})", intent.label());
            self.set_report(zone, |report| {
                report.status = Status::Observing;
                report.source = Some(source_owned);
                report.would_send = would.ok();
            });
            return;
        }
        if delivery::any_unavailable(&targets) {
            info!("{zone} : appareil indisponible, l'envoi attendra son retour");
            if let Some(runtime) = self.zones.get_mut(zone) {
                runtime.awaiting = true;
            }
            self.set_report(zone, |report| {
                report.status = Status::Unavailable;
                report.source = Some(source_owned);
            });
            return;
        }
        match delivery::plan_zone(&targets, &intent) {
            Err(error) => {
                warn!("{zone} : intention impossible ({error})");
                let now = self.now();
                self.set_report(zone, |report| {
                    report.status = Status::InvalidIntent;
                    report.source = Some(source_owned);
                    report.last_error = Some((now, error));
                });
            }
            Ok(calls) if calls.is_empty() => {
                self.set_report(zone, |report| {
                    report.status = Status::Success;
                    report.source = Some(source_owned);
                    report.retry_count = 0;
                });
            }
            Ok(calls) => {
                info!("{zone} : {} ({source})", intent.label());
                let answering = targets.iter().any(|(entity, _, _)| {
                    EntityId::new(entity).is_ok_and(|id| self.core.answering_owner(&id).is_some())
                });
                let job = Job {
                    generation,
                    intent: Some(intent),
                    block: resolution.block.clone(),
                    source: source.to_owned(),
                    calls: calls.into(),
                    waiting: None,
                    check_at: None,
                    check_index: 0,
                    attempt: 0,
                    timing: if answering { ANSWERING } else { QUICK },
                    answering,
                    failed: None,
                    committed: false,
                };
                if let Some(runtime) = self.zones.get_mut(zone) {
                    runtime.job = Some(job);
                }
                self.set_report(zone, |report| {
                    report.status = Status::Sending;
                    report.source = Some(source_owned);
                    report.retry_count = 0;
                    report.would_send = None;
                });
                self.pump(zone);
            }
        }
    }

    /// Un ordre ponctuel (une tentative, pas de contrôle).
    fn one_shot(&mut self, shot: &OneShot) {
        let zone = shot.zone.as_str();
        if self.document.zones.get(zone).is_none_or(|z| z.observe_only) {
            debug!("{zone} (observation) : ordre ponctuel non envoyé");
            return;
        }
        let mut calls = Vec::new();
        for (entity, intent) in &shot.intents {
            let state = self.states().state(entity);
            let caps = Capabilities::of(state.as_deref());
            match delivery::plan_entity(entity, intent, &caps, state.as_deref()) {
                Ok(more) => calls.extend(more),
                Err(error) => warn!("{entity} : ordre ponctuel impossible ({error})"),
            }
        }
        let Some(runtime) = self.zones.get_mut(zone) else {
            return;
        };
        runtime.generation += 1;
        runtime.job = Some(Job {
            generation: runtime.generation,
            intent: None,
            block: None,
            source: shot.source.to_owned(),
            calls: calls.into(),
            waiting: None,
            check_at: None,
            check_index: 0,
            attempt: 0,
            timing: ONE_SHOT,
            answering: false,
            failed: None,
            committed: false,
        });
        self.pump(zone);
    }

    /// Publie les appels de l'envoi en cours, un par un.
    fn pump(&mut self, zone: &str) {
        // Une zone passée en observation (ou retirée) pendant un envoi : ce
        // qui restait à partir, renvois compris, ne part pas.
        if self.document.zones.get(zone).is_none_or(|z| z.observe_only) {
            if let Some(runtime) = self.zones.get_mut(zone)
                && runtime.job.take().is_some()
            {
                runtime.generation += 1;
                debug!("{zone} (observation) : envoi en cours abandonné");
                self.set_report(zone, |report| report.status = Status::Cancelled);
            }
            return;
        }
        loop {
            let Some(job) = self.zones.get_mut(zone).and_then(|z| z.job.as_mut()) else {
                return;
            };
            if job.waiting.is_some() {
                return;
            }
            let Some(call) = job.calls.pop_front() else {
                self.attempt_done(zone);
                return;
            };
            let generation = job.generation;
            let Ok(entity) = EntityId::new(&call.entity_id) else {
                continue;
            };
            // La garde : l'appareil doit être là.
            let state = self.core.states.get(&entity);
            if is_unavailable(state.as_deref()) {
                job.failed = Some(format!("{entity} indisponible"));
                job.calls.clear();
                continue;
            }
            match self.core.call_service_tracked(
                Origin::System,
                "climate",
                call.service,
                entity.clone(),
                call.data.clone(),
            ) {
                Err(error) => {
                    job.failed = Some(error.to_string());
                    job.calls.clear();
                }
                Ok((command, reply)) => {
                    let answering = self.core.answering_owner(&entity).is_some();
                    if answering {
                        job.waiting = Some(command);
                        job.answering = true;
                    }
                    self.remember(command);
                    self.trackers
                        .entry(call.entity_id.clone())
                        .or_default()
                        .sent(&call, Instant::now());
                    if answering {
                        let internal = self.internal.clone();
                        let core = Arc::clone(&self.core);
                        let zone = zone.to_owned();
                        tokio::spawn(async move {
                            let result = match tokio::time::timeout(REPLY_TIMEOUT, reply).await {
                                Ok(Ok(result)) => result,
                                Ok(Err(_)) => Err("l'intégration n'a pas répondu".to_owned()),
                                Err(_) => {
                                    core.forget_command(command);
                                    Err("l'intégration n'a pas répondu à temps".to_owned())
                                }
                            };
                            let _ = internal.send(Internal::Reply {
                                zone,
                                generation,
                                command,
                                result,
                            });
                        });
                        return;
                    }
                    self.core.forget_command(command);
                }
            }
        }
    }

    fn remember(&mut self, command: u64) {
        self.own.push_back(command);
        self.own_set.insert(command);
        while self.own.len() > OWN_COMMANDS {
            if let Some(old) = self.own.pop_front() {
                self.own_set.remove(&old);
            }
        }
    }

    fn internal(&mut self, message: Internal) {
        let Internal::Reply {
            zone,
            generation,
            command,
            result,
        } = message;
        let Some(job) = self.zones.get_mut(&zone).and_then(|z| z.job.as_mut()) else {
            return;
        };
        if job.generation != generation || job.waiting != Some(command) {
            return;
        }
        job.waiting = None;
        if let Err(error) = result {
            warn!("{zone} : ordre refusé ({error})");
            job.failed = Some(error);
            job.calls.clear();
        }
        self.pump(&zone);
        self.publish();
    }

    /// Tous les appels de la tentative sont partis (ou l'un a échoué).
    fn attempt_done(&mut self, zone: &str) {
        let now = self.now();
        let targets = self.document.targets(zone);
        for target in &targets {
            if let Some(tracker) = self.trackers.get_mut(target) {
                tracker.sequence_done(Instant::now());
            }
        }
        let Some(job) = self.zones.get_mut(zone).and_then(|z| z.job.as_mut()) else {
            return;
        };
        let mut applied: Option<(Intent, String, Option<Occurrence>)> = None;
        let failed = job.failed.clone();
        if failed.is_none() && !job.committed {
            job.committed = true;
            if let Some(intent) = &job.intent {
                applied = Some((intent.clone(), job.source.clone(), job.block.clone()));
            }
        }
        let attempt = job.attempt;
        let answering = job.answering;
        let next_check = job.timing.checks.get(job.check_index).copied();
        let one_shot = job.intent.is_none();
        match next_check {
            Some(delay) => job.check_at = Some(Instant::now() + delay),
            None => {
                if let Some(runtime) = self.zones.get_mut(zone) {
                    runtime.job = None;
                }
            }
        }
        let status = match (&failed, next_check, attempt) {
            (Some(_), Some(_), _) => Status::Failed,
            (Some(_), None, _) => Status::Exhausted,
            (None, None, _) => Status::Success,
            (None, Some(_), 0) if answering => Status::Success,
            (None, Some(_), 0) => Status::Sending,
            (None, Some(_), _) => Status::Retrying,
        };
        if one_shot && failed.is_none() {
            debug!("{zone} : ordre ponctuel parti");
        }
        let accepted = applied.clone();
        self.set_report(zone, |report| {
            report.status = status;
            if let Some(error) = failed {
                report.last_error = Some((now, error));
            }
            if let Some((intent, _, _)) = accepted {
                report.last_accepted = Some((now, intent));
            }
        });
        if let Some((intent, source, block)) = applied {
            self.fire(
                "climate_target_applied",
                json!({
                    "zone": zone,
                    "entity_ids": targets,
                    "action": intent.action.as_str(),
                    "intent": intent,
                    "source": source,
                    "weekday": block.as_ref().map(|b| crate::time::weekday_key(b.weekday)),
                    "start": block.as_ref().map(|b| b.start.to_string()),
                    "target_when": block.as_ref().and_then(|b| b.target_when).map(|t| t.to_string()),
                }),
            );
            self.observe_extensions(&Observation::Applied {
                zone,
                intent: &intent,
                source: &source,
            });
        }
    }

    /// Contrôle après envoi : confirmé, renvoi, ou abandon.
    fn check(&mut self, zone: &str) {
        let targets = self.targets(zone);
        let Some(job) = self.zones.get_mut(zone).and_then(|z| z.job.as_mut()) else {
            return;
        };
        job.check_at = None;
        let Some(intent) = job.intent.clone() else {
            return;
        };
        let attempt = job.attempt;
        if delivery::matches_zone(&targets, &intent) {
            self.confirmed(zone, attempt);
            return;
        }
        if delivery::any_unavailable(&targets) {
            if let Some(runtime) = self.zones.get_mut(zone) {
                runtime.job = None;
                runtime.awaiting = true;
            }
            self.set_report(zone, |report| report.status = Status::Unavailable);
            return;
        }
        let last = job.check_index + 1 >= job.timing.checks.len();
        if last {
            let failed = job.failed.clone();
            if let Some(runtime) = self.zones.get_mut(zone) {
                runtime.job = None;
            }
            warn!(
                "{zone} : l'appareil n'a pas pris {} malgré les renvois",
                intent.label()
            );
            self.set_report(zone, |report| {
                report.status = if failed.is_some() {
                    Status::Exhausted
                } else {
                    Status::Unconfirmed
                };
            });
            return;
        }
        // Renvoi, avec l'intention du moment : jamais un ordre périmé.
        let resolution = self.resolve_zone(zone);
        if resolution.intent.as_ref() != Some(&intent) {
            if let Some(runtime) = self.zones.get_mut(zone) {
                runtime.job = None;
            }
            self.set_report(zone, |report| report.status = Status::Cancelled);
            return;
        }
        let calls = match delivery::plan_zone(&targets, &intent) {
            Ok(calls) if !calls.is_empty() => calls,
            _ => {
                self.confirmed(zone, attempt);
                return;
            }
        };
        let Some(job) = self.zones.get_mut(zone).and_then(|z| z.job.as_mut()) else {
            return;
        };
        job.attempt += 1;
        job.check_index += 1;
        job.failed = None;
        job.calls = calls.into();
        let attempt = job.attempt;
        info!("{zone} : renvoi n° {attempt} de {}", intent.label());
        self.set_report(zone, |report| {
            report.status = Status::Retrying;
            report.retry_count = attempt;
        });
        self.pump(zone);
    }

    fn confirmed(&mut self, zone: &str, attempt: u8) {
        if let Some(runtime) = self.zones.get_mut(zone) {
            runtime.job = None;
        }
        self.set_report(zone, |report| {
            report.status = if attempt > 0 {
                Status::Recovered
            } else {
                Status::Success
            };
        });
    }

    // ------------------------------------------------------------------
    // Bus
    // ------------------------------------------------------------------

    async fn event(&mut self, event: &Event) {
        match event {
            Event::StateChanged {
                entity_id,
                old_state,
                new_state,
            } => self.state_changed(entity_id, old_state.as_deref(), new_state.as_deref()),
            Event::CallService {
                domain,
                service,
                entity_id,
                data,
                origin,
                command,
                ..
            } => match (domain.as_str(), service.as_str()) {
                (DOMAIN, _) => {
                    let mut data = data.clone();
                    let expected = data.remove("expected_revision").and_then(|v| v.as_i64());
                    let entity = Some(entity_id.to_string());
                    if let Err(error) = self
                        .call(origin.clone(), service, entity, data, expected)
                        .await
                    {
                        warn!("climat.{service} sur {entity_id} refusé : {error}");
                    }
                }
                ("select", "select_option") if entity_id.as_str() == MODE_ENTITY => {
                    let option = data.get("option").cloned().unwrap_or(Value::Null);
                    let data = to_attributes(json!({"mode": option}));
                    if let Err(error) = self
                        .call(origin.clone(), "set_mode", None, data, None)
                        .await
                    {
                        warn!("choix du mode du chauffage refusé : {error}");
                    }
                }
                ("switch", "turn_on" | "turn_off" | "toggle")
                    if entity_id.as_str() == PLANNING_ENTITY =>
                {
                    let on = match service.as_str() {
                        "turn_on" => true,
                        "turn_off" => false,
                        _ => self.document.global.mode != GlobalMode::Auto,
                    };
                    let name = if on { "resume" } else { "pause" };
                    if let Err(error) = self
                        .call(origin.clone(), name, None, Attributes::new(), None)
                        .await
                    {
                        warn!("planning du chauffage : {error}");
                    }
                }
                ("climate", _) => {
                    let ours = command.is_some_and(|c| self.own_set.contains(&c));
                    let managed = self.document.zone_of(entity_id.as_str()).map(str::to_owned);
                    if let Some(zone) = managed
                        && !ours
                        && self
                            .document
                            .zones
                            .get(&zone)
                            .is_some_and(|z| !z.observe_only)
                    {
                        debug!("{entity_id} : ordre {domain}.{service} venu d'ailleurs");
                        self.trackers
                            .entry(entity_id.to_string())
                            .or_default()
                            .foreign_order(Instant::now());
                    }
                }
                _ => {}
            },
            Event::Fired { .. } => {}
        }
    }

    fn state_changed(
        &mut self,
        entity_id: &EntityId,
        old: Option<&ha_core::State>,
        new: Option<&ha_core::State>,
    ) {
        let id = entity_id.as_str();
        let watched = {
            let document = &self.document;
            self.extensions
                .iter()
                .any(|e| e.watched(document).iter().any(|w| w == id))
        };
        let Some(zone) = self.document.zone_of(id).map(str::to_owned) else {
            if watched {
                self.observe_extensions(&Observation::StateChanged {
                    entity_id: id,
                    old,
                    new,
                });
                self.refresh();
            }
            return;
        };
        let observe = self
            .document
            .zones
            .get(&zone)
            .is_none_or(|z| z.observe_only);
        // 1. Contrôle anticipé d'un envoi.
        let checking = self
            .zones
            .get(&zone)
            .and_then(|z| z.job.as_ref())
            .and_then(|j| j.check_at.zip(j.intent.clone()));
        if let Some((_, intent)) = checking
            && delivery::matches_zone(&self.targets(&zone), &intent)
        {
            let attempt = self
                .zones
                .get(&zone)
                .and_then(|z| z.job.as_ref())
                .map_or(0, |j| j.attempt);
            self.confirmed(&zone, attempt);
        }
        // 2. Retour d'un appareil indisponible.
        if self.zones.get(&zone).is_some_and(|z| z.awaiting)
            && !delivery::any_unavailable(&self.targets(&zone))
        {
            if let Some(runtime) = self.zones.get_mut(&zone) {
                runtime.awaiting = false;
            }
            self.forced.insert(zone.clone(), "reconnected".into());
        }
        // 3. Changement manuel.
        if !observe && let (Some(old), Some(new)) = (old, new) {
            let step = Capabilities::of(Some(new)).step;
            let changes = self.trackers.entry(id.to_owned()).or_default().classify(
                old,
                new,
                Instant::now(),
                step,
            );
            if !changes.is_empty() {
                self.external_change(&zone, id, changes);
            }
        }
        self.observe_extensions(&Observation::StateChanged {
            entity_id: id,
            old,
            new,
        });
        self.refresh();
    }

    /// Un changement fait hors du planning (§3.6).
    fn external_change(&mut self, zone: &str, entity: &str, mut changes: Vec<Change>) {
        let resolution = self.resolve_zone(zone);
        let Some(z) = self.document.zones.get(zone).cloned() else {
            return;
        };
        // Un thermostat repassé sur son propre programme n'est jamais un
        // réglage manuel à respecter : quelle que soit la politique, le
        // planning reprend la main avec le bloc courant.
        let device_schedule = changes.iter().any(|c| {
            c.field == "preset_mode"
                && c.current
                    .as_str()
                    .is_some_and(|preset| DEVICE_SCHEDULE_PRESETS.contains(&preset))
        });
        if device_schedule {
            info!("{entity} : repassé sur son propre programme");
            if resolution.intent.is_some() {
                self.fire(
                    "external_change_reasserted",
                    json!({"zone": zone, "entity_id": entity}),
                );
                self.forced
                    .insert(zone.to_owned(), "external_change_reasserted".into());
            }
            return;
        }
        if let Some(intent) = &resolution.intent {
            if intent.options_only() {
                // Un bloc « options » : seul un préréglage qu'il impose compte.
                changes.retain(|c| c.field == "preset_mode" && intent.preset_mode.is_some());
            } else if intent.temperature_only {
                // « Consigne seule » : le mode reste à l'utilisateur.
                changes.retain(|c| {
                    c.field != "hvac_mode" && c.previous.is_number() && c.current.is_number()
                });
            }
        }
        if changes.is_empty() {
            return;
        }
        let policy = z.external_change_policy;
        let fields: Vec<String> = changes.iter().map(|c| c.field.to_owned()).collect();
        info!("{entity} : changement manuel ({})", fields.join(", "));
        let previous: Map<String, Value> = changes
            .iter()
            .map(|c| (c.field.to_owned(), c.previous.clone()))
            .collect();
        let current: Map<String, Value> = changes
            .iter()
            .map(|c| (c.field.to_owned(), c.current.clone()))
            .collect();
        self.fire(
            "external_climate_change_detected",
            json!({"zone": zone, "entity_id": entity, "changed_fields": fields,
                   "previous": previous, "current": current, "policy": policy}),
        );
        let independent_pause = z.pauses.iter().any(|p| !p.is_manual());
        if independent_pause {
            if z.pause_action() == Some(PauseAction::TurnOff) {
                self.forced
                    .insert(zone.to_owned(), "external_change_reasserted".into());
            }
            return;
        }
        let manual_policy = policy.action.manual_policy();
        match manual_policy {
            Some(manual) if z.manual().is_some() => {
                // Déjà en réglage manuel : une durée repart.
                if manual == crate::model::ManualPolicy::ForDuration {
                    self.enter_manual(zone, manual, policy.duration_minutes, fields);
                }
            }
            Some(manual)
                if z.enabled
                    && self.document.global.mode == GlobalMode::Auto
                    && resolution.source != Source::ProfilePause =>
            {
                self.enter_manual(zone, manual, policy.duration_minutes, fields);
            }
            _ if policy.action == ExternalAction::KeepAutomatic && resolution.intent.is_some() => {
                self.fire(
                    "external_change_reasserted",
                    json!({"zone": zone, "entity_id": entity}),
                );
                self.forced
                    .insert(zone.to_owned(), "external_change_reasserted".into());
            }
            _ => {}
        }
    }

    fn enter_manual(
        &mut self,
        zone: &str,
        policy: crate::model::ManualPolicy,
        duration: u32,
        fields: Vec<String>,
    ) {
        let mut out = Outcome::default();
        let ctx = ServiceCtx {
            now: self.now(),
            tz: &self.tz,
            states: &self.core.states,
        };
        match services::enter_manual(
            &mut self.document,
            zone,
            policy,
            Some(duration),
            crate::model::ManualSource::ExternalChange,
            fields,
            &ctx,
            &mut out,
        ) {
            Ok(()) => self.absorb(out),
            Err(error) => warn!("{zone} : réglage manuel impossible ({error})"),
        }
    }

    // ------------------------------------------------------------------
    // Services
    // ------------------------------------------------------------------

    async fn request(&mut self, request: Request) {
        match request {
            Request::View(reply) => {
                let _ = reply.send(self.view());
            }
            Request::Call {
                origin,
                service,
                entity,
                data,
                expected_revision,
                reply,
            } => {
                let result = self
                    .call(origin, &service, entity, data, expected_revision)
                    .await;
                let _ = reply.send(result);
            }
            Request::Preview {
                service,
                entity,
                data,
                reply,
            } => {
                let _ = reply.send(self.preview(&service, entity.as_deref(), &data));
            }
        }
    }

    async fn call(
        &mut self,
        origin: Origin,
        service: &str,
        entity: Option<String>,
        data: Attributes,
        expected: Option<i64>,
    ) -> Result<i64, ClimatError> {
        if let Some(expected) = expected
            && expected != self.revision
        {
            return Err(ClimatError::Conflict {
                current: self.revision,
            });
        }
        let entity = entity.filter(|e| e != MODE_ENTITY);
        if services::kind(service).is_some() {
            let before = self.document.clone();
            let ctx = ServiceCtx {
                now: self.now(),
                tz: &self.tz,
                states: &self.core.states,
            };
            let out = services::apply(&mut self.document, &ctx, service, entity.as_deref(), &data)?;
            for shot in &out.oneshots {
                if shot.source.starts_with("service_")
                    && shot
                        .intents
                        .keys()
                        .any(|e| is_unavailable(self.states().state(e).as_deref()))
                {
                    self.document = before;
                    return Err(ClimatError::Device(format!(
                        "{} est indisponible",
                        shot.zone
                    )));
                }
            }
            if out.edit {
                let by = origin_label(&origin);
                if let Err(error) = self.save(self.revision + 1, &by).await {
                    self.document = before;
                    return Err(error);
                }
                info!(
                    "planning du chauffage : climat.{service} par {by} (révision {})",
                    self.revision
                );
            } else if out.changed {
                self.dirty = true;
            }
            self.absorb(out);
        } else {
            self.extension_service(&origin, service, entity.as_deref(), &data)
                .await?;
        }
        // Les extensions revoient le document tout de suite : un réglage
        // changé (sonde de pièce, préchauffage, planning…) ne laisse pas un
        // plan périmé jusqu'au prochain réveil.
        self.observe_extensions(&Observation::Tick);
        self.refresh();
        Ok(self.revision)
    }

    /// Un service réclamé par une extension. Un service d'édition
    /// (`ServiceKind::Edit`) qui change le document monte la révision, comme
    /// ceux du moteur ; les autres sont enregistrés avec la même révision.
    async fn extension_service(
        &mut self,
        origin: &Origin,
        service: &str,
        zone: Option<&str>,
        data: &Attributes,
    ) -> Result<(), ClimatError> {
        let Some(index) = self
            .extensions
            .iter()
            .position(|e| e.services().iter().any(|s| s.name == service))
        else {
            return Err(ClimatError::UnknownService(service.to_owned()));
        };
        let edit = self.extensions[index]
            .services()
            .iter()
            .any(|s| s.name == service && s.kind == ServiceKind::Edit);
        let zone = zone
            .map(|z| services::zone_key(&self.document, Some(z)))
            .transpose()?;
        let before = self.document.clone();
        let now = self.now();
        let states: &dyn States = &self.core.states;
        let mut ctx = ObserveCtx::new(&mut self.document, now, &self.tz, states);
        let result = self.extensions[index].service(&mut ctx, service, zone.as_deref(), data);
        let (events, deliveries, changed) = ctx.finish();
        if let Err(error) = result {
            self.document = before;
            return Err(ClimatError::Invalid(error));
        }
        if changed {
            if let Err(error) = self.document.validate() {
                self.document = before;
                return Err(ClimatError::Invalid(error));
            }
            if edit {
                let by = origin_label(origin);
                if let Err(error) = self.save(self.revision + 1, &by).await {
                    self.document = before;
                    return Err(error);
                }
                info!(
                    "planning du chauffage : climat.{service} par {by} (révision {})",
                    self.revision
                );
            } else {
                self.dirty = true;
            }
        }
        for (name, data) in events {
            self.fire_attributes(&name, data);
        }
        for zone in deliveries {
            self.forced.insert(zone, service.to_owned());
        }
        Ok(())
    }

    /// Ce que donnerait un service : document, semaines et prochains blocs.
    fn preview(
        &self,
        service: &str,
        entity: Option<&str>,
        data: &Attributes,
    ) -> Result<Value, ClimatError> {
        if services::kind(service).is_none() {
            return Err(ClimatError::Invalid(format!(
                "aperçu impossible pour climat.{service}"
            )));
        }
        let mut document = self.document.clone();
        let now = self.now();
        let ctx = ServiceCtx {
            now,
            tz: &self.tz,
            states: &self.core.states,
        };
        let entity = entity.filter(|e| *e != MODE_ENTITY);
        services::apply(&mut document, &ctx, service, entity, data)?;
        let read = Ctx {
            document: &document,
            now,
            tz: &self.tz,
            states: self.states(),
        };
        let resolutions = resolve::resolve_all(&read, &self.extensions);
        Ok(json!({
            "document": document,
            "zones": resolutions.iter().map(|r| (r.zone.clone(), resolution_json(r))).collect::<Map<String, Value>>(),
            "weeks": weeks_json(&document),
            "timeline": resolve::timeline(&resolutions, &document).iter().map(Occurrence::to_json).collect::<Vec<_>>(),
        }))
    }

    /// Ce qu'un service ou une échéance demande ensuite.
    fn absorb(&mut self, out: Outcome) {
        if out.changed && !out.edit {
            self.dirty = true;
        }
        for (name, data) in out.events {
            self.fire_attributes(&name, data);
        }
        for (zone, source) in out.deliver {
            self.forced.insert(zone, source.to_owned());
        }
        for shot in out.oneshots {
            self.one_shot(&shot);
        }
    }

    // ------------------------------------------------------------------
    // Extensions
    // ------------------------------------------------------------------

    fn observe_extensions(&mut self, observation: &Observation<'_>) {
        if self.extensions.is_empty() {
            return;
        }
        let now = self.now();
        let mut events = Vec::new();
        let mut deliveries = Vec::new();
        {
            let states: &dyn States = &self.core.states;
            for extension in &mut self.extensions {
                // Chaque extension est jugée seule : si elle rend le document
                // invalide, seuls ses changements, ses événements et ses
                // demandes d'envoi sont écartés.
                let before = self.document.clone();
                let mut ctx = ObserveCtx::new(&mut self.document, now, &self.tz, states);
                extension.observe(&mut ctx, observation);
                let (more, zones, dirty) = ctx.finish();
                if dirty && let Err(error) = self.document.validate() {
                    warn!(
                        "planning du chauffage : l'extension {} a rendu le document invalide ({error}), annulé",
                        extension.name()
                    );
                    self.document = before;
                    continue;
                }
                self.dirty |= dirty;
                events.extend(more);
                deliveries.extend(zones);
            }
        }
        for (name, data) in events {
            self.fire_attributes(&name, data);
        }
        for zone in deliveries {
            self.forced
                .entry(zone)
                .or_insert_with(|| "extension".into());
        }
        if matches!(observation, Observation::Problems(_)) {
            return;
        }
        // Ce que les extensions signalent au diagnostic : annoncé quand la
        // liste change.
        let problems: Vec<Problem> = {
            let ctx = Ctx {
                document: &self.document,
                now,
                tz: &self.tz,
                states: &self.core.states,
            };
            self.extensions
                .iter()
                .flat_map(|extension| extension.problems(&ctx))
                .collect()
        };
        if problems != self.problems {
            self.problems.clone_from(&problems);
            self.observe_extensions(&Observation::Problems(&problems));
        }
    }

    // ------------------------------------------------------------------
    // Sorties : événements, entités, enregistrement, vue
    // ------------------------------------------------------------------

    fn fire(&self, name: &str, data: Value) {
        self.fire_attributes(name, to_attributes(data));
    }

    fn fire_attributes(&self, name: &str, data: Attributes) {
        let mut payload = Attributes::new();
        payload.insert("event".into(), Value::String(name.to_owned()));
        payload.extend(data);
        debug!("climat_event {name}");
        if let Err(error) = self.core.fire(EVENT_TYPE, payload) {
            warn!("climat_event {name} : {error}");
        }
    }

    fn reports(&self) -> BTreeMap<String, Report> {
        self.zones
            .iter()
            .map(|(zone, runtime)| (zone.clone(), runtime.report.clone()))
            .collect()
    }

    fn publish(&mut self) {
        let timeline = resolve::timeline(&self.resolutions, &self.document);
        let mut all = entities::build(
            &self.document,
            &self.resolutions,
            &self.reports(),
            &timeline,
        );
        let ctx = Ctx {
            document: &self.document,
            now: self.now(),
            tz: &self.tz,
            states: self.states(),
        };
        for extension in &self.extensions {
            all.extend(extension.entities(&ctx));
        }
        let mut published = BTreeSet::new();
        for entity in all {
            published.insert(entity.entity_id.clone());
            if let Err(error) = self.core.states.set_by(
                DOMAIN,
                entity.entity_id.clone(),
                entity.state,
                entity.attributes,
            ) {
                warn!("{} : état refusé ({error})", entity.entity_id);
            }
        }
        for gone in self.published.difference(&published) {
            self.core.states.remove(gone);
        }
        self.published = published;
    }

    /// Enregistre le document ; `revision` : la nouvelle révision.
    async fn save(&mut self, revision: i64, by: &str) -> Result<(), ClimatError> {
        let text = serde_json::to_string(&self.document)
            .map_err(|e| ClimatError::Storage(e.to_string()))?;
        if self.store.save(&text, self.revision, revision, by).await? {
            let edited = revision != self.revision;
            self.revision = revision;
            self.dirty = false;
            if edited {
                // Les autres écrans relisent le planning.
                self.fire("configuration_changed", json!({"revision": revision}));
            }
            Ok(())
        } else {
            Err(ClimatError::Conflict {
                current: self.revision,
            })
        }
    }

    async fn flush(&mut self) {
        if self.dirty
            && let Err(error) = self.save(self.revision, DOMAIN).await
        {
            warn!("planning du chauffage : {error}");
        }
    }

    /// La vue complète (`GET /api/climat`).
    fn view(&self) -> Value {
        let now = self.now();
        let ctx = Ctx {
            document: &self.document,
            now,
            tz: &self.tz,
            states: self.states(),
        };
        let resolutions = resolve::resolve_all(&ctx, &self.extensions);
        let reports = self.reports();
        let capabilities: Map<String, Value> = self
            .document
            .zones
            .keys()
            .map(|zone| {
                let caps = services::zone_capabilities(&self.document, zone, self.states());
                (zone.clone(), caps.to_json())
            })
            .collect();
        let mut zones = Map::new();
        for resolution in &resolutions {
            let Some(z) = self.document.zones.get(&resolution.zone) else {
                continue;
            };
            let mut value = resolution_json(resolution);
            if let Value::Object(map) = &mut value {
                map.insert("name".into(), json!(z.name));
                map.insert("enabled".into(), json!(z.enabled));
                map.insert("observe_only".into(), json!(z.observe_only));
                map.insert(
                    "members".into(),
                    json!(self.document.members(&resolution.zone)),
                );
                map.insert(
                    "forcing".into(),
                    json!({"boost": z.boost, "pauses": z.pauses, "manual": z.manual().is_some()}),
                );
                map.insert(
                    "control".into(),
                    json!(if z.observe_only {
                        "observation"
                    } else if z.manual().is_some() {
                        "manual"
                    } else {
                        "automatic"
                    }),
                );
                map.insert(
                    "delivery".into(),
                    reports
                        .get(&resolution.zone)
                        .cloned()
                        .unwrap_or_default()
                        .to_json(),
                );
            }
            zones.insert(resolution.zone.clone(), value);
        }
        let global = &self.document.global;
        let extensions: Map<String, Value> = self
            .extensions
            .iter()
            .map(|e| (e.name().to_owned(), e.view(&ctx)))
            .collect();
        json!({
            "revision": self.revision,
            "now": now.to_string(),
            "time_zone": self.tz.iana_name(),
            "document": self.document,
            "capabilities": capabilities,
            "state": {
                "global": {
                    "mode": global.mode,
                    "paused_until": global.paused_until.map(|t| t.to_string()),
                    "paused_started_at": global.paused_started_at.map(|t| t.to_string()),
                    "selection": entities::mode_option(&self.document),
                    "active_mode": self.document.active_mode().map(|m| m.key.clone()),
                    "base_profile_ids": global.base_profile_ids,
                    "zone_profile_overrides": global.zone_profile_overrides,
                },
                "zones": zones,
            },
            "weeks": weeks_json(&self.document),
            "timeline": resolve::timeline(&resolutions, &self.document).iter().map(Occurrence::to_json).collect::<Vec<_>>(),
            "services": services::SERVICES.iter().map(|s| json!({"name": s.name, "kind": match s.kind {
                ServiceKind::Daily => "daily",
                ServiceKind::Edit => "edit",
            }})).collect::<Vec<_>>(),
            "extensions": extensions,
        })
    }
}

/// Une zone résolue, en JSON.
fn resolution_json(resolution: &Resolution) -> Value {
    json!({
        "source": resolution.source.as_str(),
        "intent": resolution.intent,
        "label": resolution.intent.as_ref().map(Intent::label),
        "owner": resolution.owner.to_json(),
        "block": resolution.block.as_ref().map(Occurrence::to_json),
        "next": resolution.upcoming.first().map(Occurrence::to_json),
        "error": resolution.error,
    })
}

/// Le planning effectif de chaque zone, jour par jour (pour l'éditeur) :
/// `{zone: {"monday": [{"start", "intent"}…]…}}` ou `{zone: {"pause": action}}`.
fn weeks_json(document: &Document) -> Value {
    let mut weeks = Map::new();
    for zone in document.zones.keys() {
        let value = match resolve::plan(document, zone) {
            Ok(resolve::Plan::Week(week)) => {
                let days: Map<String, Value> = crate::time::WEEKDAYS
                    .iter()
                    .zip(week.iter())
                    .map(|(day, blocks)| {
                        (
                            crate::time::weekday_key(*day).to_owned(),
                            Value::Array(
                                blocks
                                    .iter()
                                    .map(|(start, intent)| json!({"start": start.to_string(), "intent": intent}))
                                    .collect(),
                            ),
                        )
                    })
                    .collect();
                Value::Object(days)
            }
            Ok(resolve::Plan::Pause(action)) => json!({"pause": action}),
            Err(error) => json!({"error": error}),
        };
        weeks.insert(zone.clone(), value);
    }
    Value::Object(weeks)
}
