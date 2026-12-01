//! La boucle principale : lecture des lampes, flux d'événements en direct,
//! envoi des commandes, et reconnexion automatique.

use ha_core::Health;
use std::sync::Arc;
use std::time::Duration;
use std::time::{Instant, SystemTime};

use futures_util::StreamExt;
use ha_core::{Background, Backoff, CancellationToken, Core, EntityId, Event};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::mpsc;
use tracing::{debug, error, info, warn};

use crate::api::HueApi;
use crate::error::HueError;
use crate::lights::Lights;
use crate::pairing::Pairing;
use crate::sse::SseParser;
use crate::tls;

/// Délai maximal entre deux tentatives de reconnexion.
const MAX_BACKOFF: Duration = Duration::from_mins(1);
/// Sans aucune donnée pendant ce temps, on considère le flux comme coupé
/// et on se reconnecte (ce qui relit aussi l'état de toutes les lampes).
const STREAM_IDLE: Duration = Duration::from_mins(10);

/// Écart entre deux ordres envoyés au pont. Il en accepte une dizaine par
/// seconde : envoyés tous ensemble (une automatisation qui règle 23 lampes
/// d'un coup), il en perdait la moitié sans rien dire.
const ORDER_GAP: Duration = Duration::from_millis(100);
/// Attente avant de renvoyer un ordre au pont saturé.
const BUSY_WAIT: Duration = Duration::from_millis(500);
/// Envois au plus pour un même ordre.
const MAX_TRIES: u32 = 3;
/// Attente au plus dans la file. Plus large que [`ha_core::COMMAND_TTL`] :
/// 28 lampes réglées d'un coup prennent quelques secondes à passer, mais un
/// ordre bloqué derrière un pont qui ne répond plus n'est plus voulu.
const QUEUE_TTL: Duration = Duration::from_secs(30);

/// Un ordre pour une lampe, en attente dans la file.
struct Order {
    id: String,
    body: Value,
    entity_id: EntityId,
    command: Option<u64>,
    issued_at: Instant,
}

/// Poignée vers l'intégration Hue qui tourne en arrière-plan.
#[derive(Debug)]
pub struct Hue(Background);

impl Hue {
    pub fn start(pairing: Pairing, core: Arc<Core>) -> Self {
        // Sous surveillance : si elle plante, elle est relancée.
        let supervisor = Arc::clone(&core);
        // Hue dit si le pont a accepté chaque ordre.
        core.answers_commands(crate::ID);
        Self(ha_core::supervise(
            supervisor,
            crate::ID,
            crate::NAME,
            move |token| run(pairing.clone(), Arc::clone(&core), token),
        ))
    }

    pub async fn stop(self) {
        self.0.stop().await;
    }
}

async fn run(pairing: Pairing, core: Arc<Core>, token: CancellationToken) {
    let http = match tls::client(Some(pairing.fingerprint)) {
        Ok((http, _)) => http,
        Err(error) => {
            error!("Hue : impossible de préparer la connexion : {error}");
            return;
        }
    };
    let api = HueApi::new(http, &pairing.host, pairing.app_key);
    // La file s'arrête d'elle-même quand `orders` disparaît (fin de `run`).
    let (orders, queue) = mpsc::unbounded_channel();
    tokio::spawn(send_orders(api.clone(), Arc::clone(&core), queue));
    let mut lights = Lights::default();
    let mut events = core.bus.subscribe();
    let mut backoff = Backoff::new(Duration::from_secs(1), MAX_BACKOFF);
    info!(
        "Hue : connexion au pont {} ({})",
        pairing.bridge_id, pairing.host
    );

    // Concept Rust : `'connection:` est une étiquette de boucle. `break
    // 'connection` sort de cette boucle-là, même depuis une boucle imbriquée.
    'connection: loop {
        // 1. État complet de toutes les lampes, puis 2. flux des changements.
        let connected = async {
            lights.sync(api.lights().await?, &core.states);
            api.event_stream().await
        }
        .await;
        let response = match connected {
            Ok(response) => response,
            Err(error) => {
                let wait = backoff.next();
                warn!(
                    "Hue : pont injoignable ({error}), nouvel essai dans {} s",
                    wait.as_secs()
                );
                core.report(
                    crate::ID,
                    crate::NAME,
                    Health::Retrying {
                        error: format!("pont injoignable ({error})"),
                        retry_at: SystemTime::now() + wait,
                    },
                );
                tokio::select! {
                    () = tokio::time::sleep(wait) => {}
                    () = token.cancelled() => break 'connection,
                }
                continue;
            }
        };
        info!("Hue : connecté, {} lampes", lights.len());
        core.report(crate::ID, crate::NAME, Health::Connected);
        backoff.reset();
        let mut stream = response.bytes_stream();
        let mut parser = SseParser::default();

        loop {
            tokio::select! {
                () = token.cancelled() => break 'connection,

                chunk = tokio::time::timeout(STREAM_IDLE, stream.next()) => {
                    let chunk = match chunk {
                        Ok(Some(Ok(chunk))) => chunk,
                        Ok(Some(Err(error))) => {
                            warn!("Hue : flux interrompu ({error})");
                            continue 'connection;
                        }
                        Ok(None) | Err(_) => {
                            debug!("Hue : flux terminé ou inactif, reconnexion");
                            continue 'connection;
                        }
                    };
                    let Ok(messages) = parser.push(&chunk) else {
                        warn!("Hue : flux illisible, reconnexion");
                        continue 'connection;
                    };
                    for message in messages {
                        if lights.apply_event(&message, &core.states) {
                            info!("Hue : lampes ajoutées ou supprimées, relecture");
                            continue 'connection;
                        }
                    }
                }

                received = events.recv() => match received {
                    Ok(event) => {
                        if let Event::CallService { domain, service, entity_id, data, command, issued_at, .. } = event.as_ref()
                            && let Some((id, body)) =
                                lights.command(domain, service, entity_id, data, &core.states)
                        {
                            // Un ordre resté en attente pendant une coupure n'est
                            // plus voulu : on ne l'exécute pas.
                            if ha_core::commands::is_stale(*issued_at) {
                                warn!("Hue : ordre périmé ignoré pour {entity_id}");
                                core.command_done(*command, Err("ordre périmé : le pont a mis trop longtemps".into()));
                                continue;
                            }
                            // Les ordres passent par la file : le pont n'en
                            // prend qu'une dizaine par seconde.
                            let _ = orders.send(Order {
                                id,
                                body,
                                entity_id: entity_id.clone(),
                                command: *command,
                                issued_at: *issued_at,
                            });
                        }
                    }
                    Err(RecvError::Lagged(missed)) => warn!("Hue : {missed} événements manqués"),
                    Err(RecvError::Closed) => break 'connection,
                },
            }
        }
    }
    info!("Hue : arrêté");
}

/// Envoie les ordres un par un, dans l'ordre d'arrivée, espacés de
/// [`ORDER_GAP`]. Un pont lent ne bloque pas la réception des événements :
/// la file tourne dans sa propre tâche.
async fn send_orders(api: HueApi, core: Arc<Core>, mut queue: mpsc::UnboundedReceiver<Order>) {
    while let Some(order) = queue.recv().await {
        let result = send_order(&api, &order).await;
        if let Err(error) = &result {
            warn!("Hue : commande refusée pour {} : {error}", order.entity_id);
        }
        // Le détail (qui peut citer l'adresse du pont) reste dans les logs.
        core.command_done(
            order.command,
            result.map_err(|error| match error {
                OrderError::Stale => "ordre périmé : le pont a mis trop longtemps".to_owned(),
                OrderError::Hue(_) => "le pont Hue n'a pas accepté l'ordre".to_owned(),
            }),
        );
        tokio::time::sleep(ORDER_GAP).await;
    }
}

enum OrderError {
    Stale,
    Hue(HueError),
}

impl std::fmt::Display for OrderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Stale => f.write_str("ordre périmé, pas envoyé"),
            Self::Hue(error) => write!(f, "{error}"),
        }
    }
}

/// Un ordre, renvoyé tant que le pont se dit saturé (au plus [`MAX_TRIES`]
/// fois) ; un ordre resté trop longtemps en attente n'est plus voulu.
async fn send_order(api: &HueApi, order: &Order) -> Result<(), OrderError> {
    let mut tries = 0;
    loop {
        if order.issued_at.elapsed() > QUEUE_TTL {
            return Err(OrderError::Stale);
        }
        tries += 1;
        match api.set_light(&order.id, &order.body).await {
            Err(HueError::Busy(status)) if tries < MAX_TRIES => {
                info!(
                    "Hue : pont saturé ({status}), nouvel essai pour {}",
                    order.entity_id
                );
                tokio::time::sleep(BUSY_WAIT).await;
            }
            result => return result.map_err(OrderError::Hue),
        }
    }
}
