//! Le planning du chauffage (crate `ha-climat`) vu du tableau de bord :
//!
//! - `GET /api/climat` : le document, sa révision, les capacités de chaque
//!   zone, ce que reçoit chaque zone en ce moment, les prochains blocs et
//!   les vues des extensions ;
//! - `POST /api/climat/action` avec `{service, entity_id?, data,
//!   expected_revision?}` : exécute un service `climat.*` et répond
//!   `{ok: true, revision}`, 400 si la validation refuse, 409 si la
//!   révision a changé entre-temps ;
//! - `POST /api/climat/preview` : le même corps, sans rien enregistrer :
//!   le document et la semaine qui en résulteraient (pour l'éditeur).
//!
//! Droits : lire et les gestes du quotidien (coup de chaud, pause, réglage
//! manuel, mode) comme commander les appareils (famille et
//! administrateurs) ; éditer plannings, zones et réglages comme modifier
//! une automatisation. Chaque écriture va au journal d'audit.

use std::net::SocketAddr;
use std::sync::Arc;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{ConnectInfo, State};
use ha_auth::Permission;
use ha_climat::{ClimatError, Handle, ServiceKind};
use ha_core::{Attributes, Origin};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::ApiState;
use crate::auth::Authenticated;
use crate::error::ApiError;
use crate::rest::{audit, parse_json};
use crate::roles;

/// Le corps de `POST /api/climat/action` et `/preview`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Action {
    service: String,
    #[serde(default)]
    entity_id: Option<String>,
    #[serde(default)]
    data: Attributes,
    #[serde(default)]
    expected_revision: Option<i64>,
}

fn handle(state: &ApiState) -> Result<&Handle, ApiError> {
    state
        .climat
        .get()
        .ok_or_else(|| ApiError::Unavailable("le planning du chauffage ne tourne pas".into()))
}

fn climat_error(error: ClimatError) -> ApiError {
    match error {
        ClimatError::Invalid(message) => ApiError::BadRequest(message),
        error @ (ClimatError::UnknownService(_) | ClimatError::UnknownZone(_)) => {
            ApiError::BadRequest(error.to_string())
        }
        error @ ClimatError::Conflict { .. } => ApiError::Conflict(error.to_string()),
        ClimatError::Device(message) => ApiError::DeviceRefused(message),
        ClimatError::Storage(message) => ApiError::Internal(message),
        ClimatError::Stopped => ApiError::Unavailable(ClimatError::Stopped.to_string()),
    }
}

/// Le service existe-t-il, et ce compte peut-il l'appeler ?
pub(crate) fn allowed(
    handle: &Handle,
    auth: &Authenticated,
    service: &str,
) -> Result<ServiceKind, ApiError> {
    let kind = handle
        .service_kind(service)
        .ok_or_else(|| ApiError::BadRequest(format!("service climat.{service} inconnu")))?;
    roles::require(&auth.user, Permission::AllDevices)?;
    if kind == ServiceKind::Edit {
        roles::require(&auth.user, Permission::EditAutomations)?;
    }
    Ok(kind)
}

/// Le même contrôle pour un ordre venu de `POST /api/services`, d'Assist ou
/// d'un assistant IA : un service `climat.*`, ou un ordre aux deux entités
/// du planning (`select.climat_mode`, `switch.climat_planning`), demande les
/// droits de `/api/climat/action`, quel que soit l'appareil cité. Un
/// assistant IA ne fait que les gestes du quotidien.
pub(crate) fn guard(
    state: &ApiState,
    auth: &Authenticated,
    domain: &str,
    service: &str,
    entity_id: &str,
    agent: bool,
) -> Result<(), ApiError> {
    if domain == ha_climat::DOMAIN {
        let kind = allowed(handle(state)?, auth, service)?;
        if agent && kind == ServiceKind::Edit {
            return Err(ApiError::Forbidden(
                "un assistant IA ne modifie pas le planning du chauffage".into(),
            ));
        }
    } else if entity_id == ha_climat::services::MODE_ENTITY
        || entity_id == ha_climat::services::PLANNING_ENTITY
    {
        roles::require(&auth.user, Permission::AllDevices)?;
    }
    Ok(())
}

/// `GET /api/climat`.
pub(crate) async fn overview(
    State(state): State<Arc<ApiState>>,
    auth: Authenticated,
) -> Result<Json<Value>, ApiError> {
    roles::require(&auth.user, Permission::AllDevices)?;
    let view = handle(&state)?.view().await.map_err(climat_error)?;
    Ok(Json(view))
}

/// `POST /api/climat/action`.
pub(crate) async fn action(
    State(state): State<Arc<ApiState>>,
    ConnectInfo(client): ConnectInfo<SocketAddr>,
    auth: Authenticated,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let request: Action = parse_json(&body)?;
    let handle = handle(&state)?;
    allowed(handle, &auth, &request.service)?;
    let username = auth.user.username.clone();
    let revision = handle
        .call(
            Origin::User(username.clone()),
            &request.service,
            request.entity_id.clone(),
            request.data,
            request.expected_revision,
        )
        .await
        .map_err(climat_error)?;
    tracing::info!("climat.{} demandé par {username}", request.service);
    audit(
        &state,
        &username,
        "climat",
        request.entity_id.as_deref(),
        Some(&format!("climat.{} (révision {revision})", request.service)),
        client,
    )
    .await;
    Ok(Json(json!({"ok": true, "revision": revision})))
}

/// `POST /api/climat/preview`.
pub(crate) async fn preview(
    State(state): State<Arc<ApiState>>,
    auth: Authenticated,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let request: Action = parse_json(&body)?;
    let handle = handle(&state)?;
    roles::require(&auth.user, Permission::AllDevices)?;
    handle.service_kind(&request.service).ok_or_else(|| {
        ApiError::BadRequest(format!("service climat.{} inconnu", request.service))
    })?;
    let preview = handle
        .preview(&request.service, request.entity_id, request.data)
        .await
        .map_err(climat_error)?;
    Ok(Json(preview))
}
