//! Assist (étape 54) : une phrase en français, tapée dans le tableau de bord
//! (« ferme le volet de la chambre »), comprise sur le serveur sans cloud.
//!
//! `POST /api/conversation/process` avec `{"text": "…"}`, comme Home
//! Assistant. La réponse : `{"response": {"response_type": …, "speech":
//! {"plain": {"speech": "C'est fait : fermer Volet chambre."}}}}`.
//!
//! Assist ne voit que les appareils que le compte a le droit de voir, et
//! chaque ordre passe par le même chemin qu'un toucher (`rest::execute`) :
//! droits, mot de passe redemandé, garde, valeurs vérifiées, journal d'audit.
//! Le texte de la phrase n'est pas écrit dans les logs.
//!
//! Enchaîner les phrases (étape 96) : la réponse donne aussi un
//! `conversation_id` et `continue_conversation`, comme Home Assistant. Le
//! `conversation_id` renvoyé avec la phrase suivante permet « et la cuisine
//! aussi » ou « éteins-la » (voir `conversation.rs`).

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{ConnectInfo, State};
use ha_assist::suite::{goodbye_reply, is_goodbye, understand_with};
use ha_assist::{Device, NotUnderstood, Order, Understood};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::ApiState;
use crate::auth::Authenticated;
use crate::confirm;
use crate::conversation;
use crate::error::ApiError;
use crate::rest::{Outcome, execute, parse_json};
use crate::roles;

/// Les appareils qu'Assist connaît.
const DOMAINS: [&str; 19] = [
    "light",
    "switch",
    "cover",
    "climate",
    "fan",
    "scene",
    "script",
    "lock",
    "valve",
    "humidifier",
    "water_heater",
    "input_boolean",
    "input_button",
    "button",
    "sensor",
    "binary_sensor",
    "person",
    "alarm_control_panel",
    // Les listes (courses, tâches) : « ajoute du pain à la liste de courses ».
    "todo",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProcessBody {
    text: String,
    /// Accepté pour ressembler à Home Assistant ; seul le français est compris.
    #[serde(default, rename = "language")]
    _language: Option<String>,
    /// La conversation à continuer (étape 96).
    #[serde(default)]
    conversation_id: Option<String>,
}

/// Les appareils visibles par ce compte, avec leur nom et leur pièce.
pub(crate) fn devices(state: &ApiState, auth: &Authenticated) -> Vec<Device> {
    state
        .core
        .states
        .all()
        .into_iter()
        .filter(|entity| DOMAINS.contains(&entity.entity_id().domain()))
        .filter(|entity| roles::can_see(&auth.user, entity.entity_id(), Some(entity)))
        .map(|entity| {
            let placed = state.areas.iter().find_map(|area| {
                area.entities
                    .iter()
                    .find(|member| member.entity_id == *entity.entity_id())
                    .map(|member| {
                        (
                            Some(area.name.clone()),
                            member.name.clone(),
                            member.aliases.clone(),
                        )
                    })
            });
            // Les autres noms (étape 94) : seulement pour un appareil déjà
            // visible, donc jamais plus de droits que le nom.
            let (placed_area, label, aliases) = placed.unwrap_or_default();
            let name = entity
                .attributes()
                .get("friendly_name")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or(label)
                .unwrap_or_else(|| entity.entity_id().to_string());
            // Sans pièce dans areas.yaml : celle que donne l'intégration
            // (la pièce SmartThings, étape 86).
            let area = placed_area.or_else(|| {
                entity
                    .attributes()
                    .get("piece")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
            Device {
                state: entity,
                name,
                aliases,
                area,
            }
        })
        .collect()
}

/// Une phrase dans une conversation (étape 96) : ce qu'il faut répondre.
pub(crate) struct Turn {
    pub(crate) kind: &'static str,
    pub(crate) speech: String,
    pub(crate) conversation_id: Option<String>,
    /// La tablette peut-elle écouter une phrase de suite ?
    pub(crate) more: bool,
}

impl Turn {
    /// Les champs de la réponse, comme Home Assistant.
    pub(crate) fn json(&self) -> Value {
        json!({
            "response": response(self.kind, &self.speech),
            "conversation_id": self.conversation_id,
            "continue_conversation": self.more,
        })
    }
}

/// La réponse d'Assist, comme celle de Home Assistant.
pub(crate) fn response(kind: &str, speech: &str) -> Value {
    json!({
        "response_type": kind,
        "language": "fr",
        "speech": { "plain": { "speech": speech } },
    })
}

/// `POST /api/conversation/process`
pub(crate) async fn process(
    State(state): State<Arc<ApiState>>,
    ConnectInfo(client): ConnectInfo<SocketAddr>,
    auth: Authenticated,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let ProcessBody {
        text,
        conversation_id,
        ..
    } = parse_json(&body)?;
    let turn = converse_in(&state, &auth, client, &text, conversation_id.as_deref()).await;
    Ok(Json(turn.json()))
}

/// Comme [`converse`], dans une conversation (étape 96) : le contexte de la
/// phrase d'avant sert à comprendre celle-ci, et « merci » la termine.
pub(crate) async fn converse_in(
    state: &ApiState,
    auth: &Authenticated,
    client: SocketAddr,
    text: &str,
    conversation_id: Option<&str>,
) -> Turn {
    let user_id = auth.user.id;
    if is_goodbye(text) {
        state.conversations.end(conversation_id, user_id);
        if let Some(cerveau) = state.cerveau.get() {
            cerveau.forget(user_id);
        }
        return Turn {
            kind: "action_done",
            speech: goodbye_reply(text).to_owned(),
            conversation_id: conversation_id
                .filter(|id| conversation::valid(id))
                .map(str::to_owned),
            more: false,
        };
    }
    let context = state.conversations.context(conversation_id, user_id);
    let devices = devices(state, auth);
    let (kind, speech, next) = match understand_with(text, &devices, context.as_ref()) {
        Ok((Understood::Answer(answer), next)) => {
            // Une question sur rien de connu (« est-ce que je dois arroser ? ») :
            // Assist répond « appareil introuvable », le cerveau peut mieux.
            let lost = answer == NotUnderstood::NoDevice.message();
            let helped = if lost {
                ask_cerveau(state, auth, text, &NotUnderstood::NoDevice).await
            } else {
                None
            };
            if let Some(reply) = helped {
                ("query_answer", reply, None)
            } else {
                let answer = capitalized(&answer);
                note(state, user_id, text, &answer);
                ("query_answer", answer, next)
            }
        }
        Ok((Understood::Orders(orders), next)) => {
            let (kind, speech) = run(state, auth, client, orders, false).await;
            note(state, user_id, text, &speech);
            (kind, speech, next)
        }
        Err(not_understood) => {
            tracing::info!(
                "assist : phrase de {} non comprise ({not_understood:?})",
                auth.user.username
            );
            match ask_cerveau(state, auth, text, &not_understood).await {
                Some(reply) => ("query_answer", reply, None),
                None => ("error", not_understood.message(), None),
            }
        }
    };
    let kept = state.conversations.keep(conversation_id, user_id, next);
    Turn {
        kind,
        speech,
        conversation_id: kept.id,
        more: kept.more,
    }
}

/// Le cerveau (docs/cerveau.md), s'il est installé et que la phrase peut
/// lui être passée : sa réponse, sinon `None`.
async fn ask_cerveau(
    state: &ApiState,
    auth: &Authenticated,
    text: &str,
    why: &NotUnderstood,
) -> Option<String> {
    let cerveau = state.cerveau.get()?;
    if !crate::cerveau::eligible(auth.user.role, text, why) {
        return None;
    }
    let preferences = crate::cerveau_api::saved_preferences(state).await;
    let text = text.trim();
    let question = crate::cerveau::Question {
        texte: text,
        avant: cerveau.recent(auth.user.id, Instant::now()),
        preferences: &preferences,
        contexte: "",
    };
    let reply = cerveau.ask(&auth.user.username, &question).await.ok()?;
    cerveau.remember(auth.user.id, text, &reply, Instant::now());
    Some(reply)
}

/// Une réponse d'Assist entre deux phrases au cerveau : il la saura (« et
/// pareil dans la chambre » après « allume le salon »).
fn note(state: &ApiState, user_id: i64, text: &str, reply: &str) {
    if let Some(cerveau) = state.cerveau.get() {
        cerveau.note(user_id, text.trim(), reply, Instant::now());
    }
}

/// Comprend `text` et donne les ordres. Renvoie le type de réponse
/// (`action_done`, `query_answer`, `error`) et la phrase. `agent` : la
/// phrase vient d'un assistant IA (voir `rest::execute`).
pub(crate) async fn converse(
    state: &ApiState,
    auth: &Authenticated,
    client: SocketAddr,
    text: &str,
    agent: bool,
) -> (&'static str, String) {
    let devices = devices(state, auth);
    let understood = match ha_assist::understand(text, &devices) {
        Ok(understood) => understood,
        Err(not_understood) => {
            tracing::info!(
                "assist : phrase de {} non comprise ({not_understood:?})",
                auth.user.username
            );
            return ("error", not_understood.message());
        }
    };
    match understood {
        Understood::Answer(answer) => ("query_answer", capitalized(&answer)),
        Understood::Orders(orders) => run(state, auth, client, orders, agent).await,
    }
}

/// Donne les ordres compris, chacun avec les vérifications d'un toucher.
async fn run(
    state: &ApiState,
    auth: &Authenticated,
    client: SocketAddr,
    orders: Vec<Order>,
    agent: bool,
) -> (&'static str, String) {
    // Abonné avant l'envoi : aucun changement d'état n'échappe (étape 95).
    let mut events = state.core.bus.subscribe();
    let mut watches = Vec::new();
    let mut done = Vec::new();
    let mut held = Vec::new();
    let mut failed = Vec::new();
    for order in orders {
        let mut summary = ha_notices::describe_order(
            &state.core.states,
            &order.domain,
            &order.service,
            &order.entity_id,
        );
        if let Some(amount) = ha_assist::amount(&order) {
            summary = format!("{summary} {amount}");
        }
        if order.service == "add_item"
            && let Some(item) = order.data.get("item").and_then(Value::as_str)
        {
            summary = format!("{item} ajouté à « {} »", order.name);
        }
        // Avant l'envoi : « bascule » se lit sur l'état d'avant.
        let watch = confirm::watch(
            &state.core.states,
            &order.domain,
            &order.service,
            &order.entity_id,
            &order.data,
            &order.name,
        );
        let entity_id = order.entity_id.clone();
        match execute(
            state,
            auth,
            client,
            &order.domain,
            &order.service,
            order.entity_id,
            order.data,
            agent,
        )
        .await
        {
            Ok(Outcome::Sent | Outcome::Done) => {
                done.push((entity_id, summary));
                watches.extend(watch);
            }
            Ok(Outcome::Held(reason)) => held.push(format!("{summary} ({reason})")),
            Err(ApiError::ConfirmationRequired) => failed.push(format!(
                "pour {summary}, redonne ton mot de passe : touche l'appareil dans le tableau de bord"
            )),
            Err(error) => failed.push(explain(error)),
        }
    }
    // Envoyé n'est pas fait : on attend un peu que les appareils obéissent.
    let unconfirmed = if watches.is_empty() {
        Vec::new()
    } else {
        confirm::wait(
            &mut events,
            &state.core.states,
            watches,
            confirm::CONFIRM_WITHIN,
        )
        .await
    };
    let unavailable = unconfirmed
        .iter()
        .any(|item| matches!(item, confirm::Unconfirmed::Unavailable(..)));
    let done: Vec<String> = done
        .into_iter()
        .filter(|(entity_id, _)| !unconfirmed.iter().any(|item| item.entity_id() == entity_id))
        .map(|(_, summary)| summary)
        .collect();
    let mut parts = Vec::new();
    if !done.is_empty() {
        parts.push(format!("C'est fait : {}.", done.join(", ")));
    }
    if let Some(sentence) = confirm::sentence(&unconfirmed) {
        parts.push(sentence);
    }
    if !held.is_empty() {
        parts.push(format!("En attente de validation : {}.", held.join(", ")));
    }
    if !failed.is_empty() {
        parts.push(format!("Pas fait : {}.", failed.join(" ; ")));
    }
    let kind = if failed.is_empty() && !unavailable {
        "action_done"
    } else {
        "error"
    };
    (kind, parts.join(" "))
}

/// Une majuscule au début.
fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(chars).collect()
    })
}

/// Ce qu'une erreur veut dire, pour la personne (jamais le détail d'une
/// erreur interne).
pub(crate) fn explain(error: ApiError) -> String {
    match error {
        ApiError::BadRequest(message)
        | ApiError::Forbidden(message)
        | ApiError::DeviceRefused(message)
        | ApiError::Unavailable(message)
        | ApiError::DeviceTimeout(message)
        | ApiError::Conflict(message) => message,
        ApiError::ConfirmationRequired => "redonne ton mot de passe".into(),
        ApiError::NotFound => "appareil introuvable".into(),
        ApiError::Unauthorized | ApiError::InvalidCredentials => "reconnecte-toi".into(),
        ApiError::TooManyRequests { .. } => "trop de demandes, réessaie dans un moment".into(),
        ApiError::Internal(_) => "erreur interne du serveur".into(),
    }
}
