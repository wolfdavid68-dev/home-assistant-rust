//! Les services `climat.*` (spécification §7.2, décision 7).
//!
//! Toute modification passe par ici : le tableau de bord (par
//! `POST /api/climat/action`), les automatisations et Assist (par le bus)
//! prennent le même chemin. [`apply`] modifie le document (une copie, pour
//! l'aperçu), le valide, et dit au moteur quoi faire ensuite
//! ([`Outcome`]) : événements, renvois, ordres ponctuels.
//!
//! Un service de zone vise le `climate.*` (ou le `group.*`) de la zone ; un
//! service global vise `select.climat_mode`.

use std::collections::{BTreeMap, BTreeSet};

use ha_core::Attributes;
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

use crate::capabilities::Capabilities;
use crate::error::ClimatError;
use crate::extension::{ServiceKind, ServiceSpec, States};
use crate::model::{
    Action, Block, BlockConfig, BlockPreset, Day, DayLayout, Document, ExternalAction, GlobalMode,
    Intent, LinkMode, MANUAL_PAUSE_ID, MAX_DURATION_MINUTES, ManualInfo, ManualPolicy,
    ManualSource, Mode, PauseAction, PauseReason, Profile, ProfileZone, RoomGroup, Template,
    TemplateLink, Week, Zone, check_pause_id,
};
use crate::resolve::{self, Occurrence, Plan};
use crate::time::{WEEKDAYS, parse_weekday};

/// L'entité visée par les services globaux.
pub const MODE_ENTITY: &str = "select.climat_mode";
/// L'interrupteur du planning.
pub const PLANNING_ENTITY: &str = "switch.climat_planning";
/// « Défaut » dans le sélecteur de mode : aucun profil.
pub const DEFAULT_OPTION: &str = "Défaut";
/// « Manuel » dans le sélecteur : une sélection qui ne vient d'aucun mode.
pub const MANUAL_OPTION: &str = "Manuel";

macro_rules! specs {
    ($($name:literal => $kind:ident),* $(,)?) => {
        &[$(ServiceSpec { name: $name, kind: ServiceKind::$kind }),*]
    };
}

/// Les services du moteur.
pub const SERVICES: &[ServiceSpec] = specs![
    // Gestes du quotidien.
    "apply_schedule" => Daily,
    "boost" => Daily,
    "cancel_boost" => Daily,
    "pause" => Daily,
    "resume" => Daily,
    "pause_zone" => Daily,
    "resume_zone" => Daily,
    "enter_manual_adjustment" => Daily,
    "resume_automatic_control" => Daily,
    "set_temperature" => Daily,
    "set_hvac_mode" => Daily,
    "set_mode" => Daily,
    "activate_profile" => Daily,
    "deactivate_profile" => Daily,
    "activate_profiles" => Daily,
    "apply_profiles" => Daily,
    "set_zone_profile" => Daily,
    "clear_profile_overrides" => Daily,
    // Édition.
    "add_zone" => Edit,
    "remove_zone" => Edit,
    "set_zone_options" => Edit,
    "set_external_change_policy" => Edit,
    "set_daily_schedule" => Edit,
    "copy_day_schedule" => Edit,
    "clear_schedule" => Edit,
    "save_template" => Edit,
    "delete_template" => Edit,
    "update_block_preset" => Edit,
    "delete_block_preset" => Edit,
    "save_profile" => Edit,
    "delete_profile" => Edit,
    "save_mode" => Edit,
    "delete_mode" => Edit,
    "save_room_group" => Edit,
    "delete_room_group" => Edit,
    "set_settings" => Edit,
    "replace_document" => Edit,
];

/// Le type d'un service du moteur.
#[must_use]
pub fn kind(name: &str) -> Option<ServiceKind> {
    SERVICES.iter().find(|s| s.name == name).map(|s| s.kind)
}

/// Ce que lit un service : l'heure, le fuseau, les appareils.
#[derive(Clone, Copy)]
pub struct ServiceCtx<'a> {
    pub now: Timestamp,
    pub tz: &'a TimeZone,
    pub states: &'a dyn States,
}

/// Un ordre ponctuel, non enregistré, une seule tentative (Velair
/// `set_temperature`, restauration de l'état d'avant un coup de chaud).
#[derive(Debug, Clone, PartialEq)]
pub struct OneShot {
    pub zone: String,
    /// Appareil → intention.
    pub intents: BTreeMap<String, Intent>,
    pub source: &'static str,
}

/// Ce que le moteur doit faire après un service.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Outcome {
    /// La configuration a changé : nouvelle révision.
    pub edit: bool,
    /// Le document a changé (forçage, sélection, configuration).
    pub changed: bool,
    /// Événements `climat_event` : (nom, données).
    pub events: Vec<(String, Attributes)>,
    /// Zones à renvoyer même si leur intention n'a pas changé : (zone, source).
    pub deliver: Vec<(String, &'static str)>,
    pub oneshots: Vec<OneShot>,
}

impl Outcome {
    fn fire(&mut self, name: &str, data: Value) {
        let data = match data {
            Value::Object(map) => map,
            _ => Attributes::new(),
        };
        self.events.push((name.to_owned(), data));
    }
}

fn parse<T: DeserializeOwned>(data: &Attributes) -> Result<T, ClimatError> {
    serde_json::from_value(Value::Object(data.clone()))
        .map_err(|error| ClimatError::Invalid(format!("données invalides : {error}")))
}

fn invalid(message: impl Into<String>) -> ClimatError {
    ClimatError::Invalid(message.into())
}

fn minutes(duration: u32) -> Result<SignedDuration, ClimatError> {
    if duration == 0 || duration > MAX_DURATION_MINUTES {
        return Err(invalid("durée hors bornes (1 à 10080 minutes)"));
    }
    Ok(SignedDuration::from_mins(i64::from(duration)))
}

fn later(now: Timestamp, duration: SignedDuration) -> Result<Timestamp, ClimatError> {
    now.checked_add(duration)
        .map_err(|_| invalid("date hors limites"))
}

fn iso(value: Option<Timestamp>) -> Value {
    value.map_or(Value::Null, |t| Value::String(t.to_string()))
}

/// La zone visée : la zone elle-même, ou le groupe dont l'appareil est
/// membre.
pub fn zone_key(document: &Document, entity: Option<&str>) -> Result<String, ClimatError> {
    let entity = entity
        .filter(|e| *e != MODE_ENTITY)
        .ok_or_else(|| invalid("ce service vise une zone (entity_id)"))?;
    document
        .zone_of(entity)
        .map(str::to_owned)
        .ok_or_else(|| ClimatError::UnknownZone(entity.to_owned()))
}

/// Le planning effectif d'une zone et ses occurrences (sans les forçages).
fn projection(document: &Document, zone: &str, ctx: &ServiceCtx<'_>) -> resolve::Projection {
    match resolve::plan(document, zone) {
        Ok(Plan::Week(week)) => resolve::project(zone, &week, ctx.tz, ctx.now),
        _ => resolve::Projection::default(),
    }
}

/// L'heure nominale du prochain bloc d'une zone (forçages ignorés).
#[must_use]
pub fn next_block(document: &Document, zone: &str, ctx: &ServiceCtx<'_>) -> Option<Occurrence> {
    projection(document, zone, ctx).upcoming.into_iter().next()
}

/// Les capacités d'une zone (l'intersection de ses appareils).
#[must_use]
pub fn zone_capabilities(document: &Document, zone: &str, states: &dyn States) -> Capabilities {
    let members: Vec<Capabilities> = document
        .members(zone)
        .iter()
        .map(|member| Capabilities::of(states.state(member).as_deref()))
        .collect();
    Capabilities::group(&members)
}

/// Complète l'action d'un réglage donné à un service : une consigne
/// (défaut), sinon des options, sinon un mode.
fn infer_action(config: &mut BlockConfig) {
    if config.action.is_some() || config.preset_key.is_some() {
        return;
    }
    let target = config.temperature.is_some() || config.target_temp_low.is_some();
    let options = config.fan_mode.is_some()
        || config.preset_mode.is_some()
        || config.swing_mode.is_some()
        || config.swing_horizontal_mode.is_some()
        || config.humidity.is_some();
    config.action = Some(if target {
        Action::SetTemperature
    } else if options {
        Action::SetClimateOptions
    } else {
        Action::SetHvacMode
    });
}

/// Une intention lue dans les données d'un service (sans référence).
fn intent_from(document: &Document, data: &Map<String, Value>) -> Result<Intent, ClimatError> {
    let mut config: BlockConfig = parse(data)?;
    if config.preset_key.is_some() {
        let key = config.preset_key.take().unwrap_or_default();
        config = document
            .block_preset(&key)
            .map(|p| p.config.clone())
            .ok_or_else(|| invalid(format!("préréglage de bloc inconnu « {key} »")))?;
    }
    infer_action(&mut config);
    config.validate(false)?;
    let (min, max) = (
        document.settings.min_temperature,
        document.settings.max_temperature,
    );
    if config.temperatures().any(|t| !(min..=max).contains(&t)) {
        return Err(invalid(format!(
            "consigne hors des bornes ({min} à {max} °C)"
        )));
    }
    config
        .intent()
        .ok_or_else(|| invalid("réglages incomplets"))
}

fn zone_mut<'a>(document: &'a mut Document, zone: &str) -> Result<&'a mut Zone, ClimatError> {
    document
        .zones
        .get_mut(zone)
        .ok_or_else(|| ClimatError::UnknownZone(zone.to_owned()))
}

/// Termine un coup de chaud (§2.3, décision 5 : s'il y a un bloc courant,
/// on le réapplique ; l'instantané d'avant ne sert que sans bloc).
pub fn end_boost(
    document: &mut Document,
    zone: &str,
    reason: &str,
    restore: bool,
    ctx: &ServiceCtx<'_>,
    out: &mut Outcome,
) {
    let current = projection(document, zone, ctx).current.is_some();
    let auto = document.global.mode == GlobalMode::Auto;
    let Some(boost) = document.zones.get_mut(zone).and_then(|z| z.boost.take()) else {
        return;
    };
    out.changed = true;
    let restoration = if !restore {
        "none"
    } else if current && auto {
        out.deliver.push((zone.to_owned(), "boost_ended"));
        "schedule"
    } else if boost.previous_state.is_empty() {
        "none"
    } else {
        out.oneshots.push(OneShot {
            zone: zone.to_owned(),
            intents: boost.previous_state.clone(),
            source: "boost_ended",
        });
        "previous_state"
    };
    out.fire(
        "boost_ended",
        json!({"entity_id": zone, "reason": reason, "restoration": {"type": restoration}}),
    );
}

/// Pose (ou prolonge) le réglage manuel d'une zone (§3.6).
#[expect(
    clippy::too_many_arguments,
    reason = "le chemin commun du service et de la détection"
)]
pub fn enter_manual(
    document: &mut Document,
    zone: &str,
    policy: ManualPolicy,
    duration_minutes: Option<u32>,
    source: ManualSource,
    changed_fields: Vec<String>,
    ctx: &ServiceCtx<'_>,
    out: &mut Outcome,
) -> Result<(), ClimatError> {
    let until = match policy {
        ManualPolicy::UntilResumed => None,
        ManualPolicy::ForDuration => {
            let duration =
                duration_minutes.ok_or_else(|| invalid("« duration_minutes » est attendu"))?;
            Some(later(ctx.now, minutes(duration)?)?)
        }
        ManualPolicy::UntilNextBlock => next_block(document, zone, ctx).map(|o| o.when),
    };
    let z = zone_mut(document, zone)?;
    if let Some(existing) = z.pauses.iter_mut().find(|p| p.is_manual()) {
        // Un nouveau geste relance le décompte d'une durée ; « jusqu'au
        // prochain bloc » garde l'échéance de la première détection.
        if policy == ManualPolicy::ForDuration {
            existing.until = until;
            out.changed = true;
        }
        return Ok(());
    }
    z.pauses.push(PauseReason {
        pause_id: Some(MANUAL_PAUSE_ID.to_owned()),
        started_at: ctx.now,
        until,
        action: PauseAction::Keep,
        manual: Some(ManualInfo {
            policy,
            source,
            duration_minutes: (policy == ManualPolicy::ForDuration)
                .then_some(duration_minutes)
                .flatten(),
            changed_fields,
        }),
    });
    out.changed = true;
    end_boost(document, zone, "manual_adjustment", false, ctx, out);
    out.fire(
        "zone_control_changed",
        json!({
            "entity_id": zone,
            "control_mode": "manual",
            "previous_control_mode": "automatic",
            "policy": policy,
            "source": source,
            "started_at": ctx.now.to_string(),
            "until": iso(until),
            "duration_minutes": duration_minutes,
        }),
    );
    Ok(())
}

/// Retire des raisons de pause et dit ce qui en découle.
fn remove_pauses(
    document: &mut Document,
    zone: &str,
    keep: impl Fn(&PauseReason) -> bool,
    reason: &str,
    apply: bool,
    out: &mut Outcome,
) -> Result<usize, ClimatError> {
    let auto = document.global.mode == GlobalMode::Auto;
    let z = zone_mut(document, zone)?;
    let (kept, removed): (Vec<PauseReason>, Vec<PauseReason>) =
        z.pauses.drain(..).partition(|p| keep(p));
    z.pauses = kept;
    let left = z.pauses.len();
    for pause in &removed {
        out.changed = true;
        if pause.is_manual() {
            out.fire(
                "zone_control_changed",
                json!({
                    "entity_id": zone, "control_mode": "automatic",
                    "previous_control_mode": "manual", "reason": reason,
                }),
            );
        } else {
            out.fire(
                "zone_pause_removed",
                json!({
                    "entity_id": zone, "pause_id": pause.pause_id,
                    "started_at": pause.started_at.to_string(), "until": iso(pause.until),
                    "action": pause.action, "reason": reason,
                }),
            );
        }
    }
    if !removed.is_empty() && left == 0 {
        out.fire("zone_resumed", json!({"entity_id": zone, "reason": reason}));
        if apply && auto {
            out.deliver.push((
                zone.to_owned(),
                if reason == "expired" {
                    "zone_pause_expired"
                } else {
                    "zone_resumed"
                },
            ));
        }
    }
    Ok(removed.len())
}

/// Clôt ce qui est arrivé à échéance : pause globale, coups de chaud,
/// raisons de pause (au démarrage aussi, décision 6).
pub fn expire(document: &mut Document, ctx: &ServiceCtx<'_>, out: &mut Outcome) {
    let now = ctx.now;
    let global = &mut document.global;
    if global.mode == GlobalMode::Paused && global.paused_until.is_some_and(|t| t <= now) {
        let previous_until = global.paused_until.take();
        global.paused_started_at = None;
        global.mode = GlobalMode::Auto;
        out.changed = true;
        out.fire(
            "scheduler_mode_changed",
            json!({"mode": "auto", "previous_mode": "paused", "paused_until": null,
                   "paused_started_at": null, "reason": "expired", "expired_at": iso(previous_until)}),
        );
    }
    let zones: Vec<String> = document.zones.keys().cloned().collect();
    for zone in zones {
        let Some(z) = document.zones.get(&zone) else {
            continue;
        };
        if z.boost.as_ref().is_some_and(|b| b.until <= now) {
            end_boost(document, &zone, "expired", true, ctx, out);
        }
        let due = document
            .zones
            .get(&zone)
            .is_some_and(|z| z.pauses.iter().any(|p| p.until.is_some_and(|t| t <= now)));
        if due {
            let _ = remove_pauses(
                document,
                &zone,
                |p| p.until.is_none_or(|t| t > now),
                "expired",
                true,
                out,
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Données des services
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Duration {
    #[serde(default)]
    duration_minutes: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PauseZone {
    #[serde(default)]
    duration_minutes: Option<u32>,
    #[serde(default)]
    until_next_block: bool,
    #[serde(default)]
    action: PauseAction,
    #[serde(default)]
    pause_id: Option<String>,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResumeZone {
    #[serde(default = "yes")]
    apply_current_schedule: bool,
    #[serde(default)]
    pause_id: Option<String>,
    #[serde(default)]
    resume_all: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EnterManual {
    #[serde(default)]
    policy: Option<ManualPolicy>,
    #[serde(default)]
    duration_minutes: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetMode {
    mode: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileId {
    #[serde(default)]
    profile_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileIds {
    profile_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AddZone {
    #[serde(default)]
    name: Option<String>,
    #[serde(default = "yes")]
    observe_only: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ZoneOptions {
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    observe_only: Option<bool>,
    /// `""` retire le nom.
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    day_layout: Option<DayLayout>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    policy: ExternalAction,
    #[serde(default)]
    duration_minutes: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DailySchedule {
    #[serde(default)]
    weekday: Option<String>,
    #[serde(default)]
    weekdays: Vec<String>,
    #[serde(default)]
    blocks: Option<Vec<Block>>,
    #[serde(default)]
    template_link: Option<TemplateLink>,
    #[serde(default)]
    unlink_template: bool,
    #[serde(default)]
    profile_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CopyDay {
    source_weekday: String,
    target_weekdays: Vec<String>,
    #[serde(default)]
    target_entity_ids: Vec<String>,
    #[serde(default)]
    profile_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClearSchedule {
    #[serde(default)]
    weekday: Option<String>,
    #[serde(default)]
    profile_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveTemplate {
    key: String,
    name: String,
    #[serde(default)]
    blocks: Vec<Block>,
    /// Pour les jours liés « horaires uniquement » : zone → jour → créneau
    /// → réglages des créneaux nouveaux.
    #[serde(default)]
    assignments: BTreeMap<String, BTreeMap<String, BTreeMap<String, BlockConfig>>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Key {
    key: String,
}

#[derive(Deserialize, Default, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum PresetOperation {
    #[default]
    Update,
    Replace,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdatePreset {
    preset_key: String,
    #[serde(default)]
    operation: PresetOperation,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    config: Option<Map<String, Value>>,
    #[serde(default)]
    clear_fields: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PresetKey {
    preset_key: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveProfile {
    profile: Profile,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteProfile {
    profile_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveMode {
    mode: Mode,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteMode {
    mode_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveGroup {
    key: String,
    group: RoomGroup,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SettingsData {
    #[serde(default)]
    first_weekday: Option<String>,
    #[serde(default)]
    min_temperature: Option<f64>,
    #[serde(default)]
    max_temperature: Option<f64>,
    #[serde(default)]
    apply_on_startup: Option<bool>,
    #[serde(default)]
    zone_order: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplaceDocument {
    document: Document,
}

fn weekday(name: &str) -> Result<jiff::civil::Weekday, ClimatError> {
    parse_weekday(name).ok_or_else(|| invalid(format!("jour inconnu « {name} » (monday…sunday)")))
}

/// La semaine à modifier : celle de la zone, ou celle d'un profil (qui
/// devient alors un planning propre au profil).
fn week_mut<'a>(
    document: &'a mut Document,
    zone: &str,
    profile: Option<&str>,
) -> Result<&'a mut Week, ClimatError> {
    match profile {
        None => Ok(&mut zone_mut(document, zone)?.schedule),
        Some(id) => {
            let profile = document
                .profiles
                .iter_mut()
                .find(|p| p.key == id)
                .ok_or_else(|| invalid(format!("profil inconnu « {id} »")))?;
            let behavior = profile
                .zones
                .entry(zone.to_owned())
                .or_insert(ProfileZone::Normal);
            if !matches!(behavior, ProfileZone::Schedule { .. }) {
                *behavior = ProfileZone::Schedule {
                    schedule: Week::default(),
                    day_layout: DayLayout::default(),
                };
            }
            match behavior {
                ProfileZone::Schedule { schedule, .. } => Ok(schedule),
                _ => Err(invalid("profil incohérent")),
            }
        }
    }
}

/// Les blocs indépendants équivalents à un jour lié (« copie indépendante »).
fn unlinked(document: &Document, day: &Day) -> Result<Day, ClimatError> {
    let Some(link) = &day.link else {
        return Ok(day.clone());
    };
    let template = document
        .template(&link.template)
        .ok_or_else(|| invalid(format!("modèle inconnu « {} »", link.template)))?;
    let blocks = template
        .blocks
        .iter()
        .map(|block| {
            let config = match link.mode {
                LinkMode::Full => block.config.clone(),
                LinkMode::Hours => link
                    .bindings
                    .get(block.slot_id.as_deref().unwrap_or(""))
                    .cloned()
                    .unwrap_or_else(|| block.config.clone()),
            };
            Block::new(block.start, config)
        })
        .collect();
    Ok(Day { blocks, link: None })
}

fn selection_json(document: &Document) -> Value {
    json!({
        "base_profile_ids": document.global.base_profile_ids,
        "base_mode_id": document.global.base_mode_id,
        "zone_profile_overrides": document.global.zone_profile_overrides,
    })
}

/// Le mode dont la liste de profils est exactement `ids`.
fn mode_for(document: &Document, ids: &[String]) -> Option<String> {
    document
        .modes
        .iter()
        .find(|m| m.profile_ids == ids)
        .map(|m| m.key.clone())
}

// ---------------------------------------------------------------------------
// Le service
// ---------------------------------------------------------------------------

/// Applique `climat.<name>` sur le document. `entity` : l'entité visée.
///
/// Le document n'est modifié que si tout passe (validation comprise) : en
/// cas d'erreur, il est remis tel qu'il était.
pub fn apply(
    document: &mut Document,
    ctx: &ServiceCtx<'_>,
    name: &str,
    entity: Option<&str>,
    data: &Attributes,
) -> Result<Outcome, ClimatError> {
    let before = document.clone();
    let result = run(document, ctx, name, entity, data);
    match result {
        Ok(out) => {
            if out.changed || out.edit {
                document.normalize();
                if let Err(error) = document.validate() {
                    *document = before;
                    return Err(invalid(error));
                }
            }
            Ok(out)
        }
        Err(error) => {
            *document = before;
            Err(error)
        }
    }
}

/// Les zones à vérifier contre leurs appareils après une édition.
fn check_devices(
    document: &Document,
    zones: &[String],
    ctx: &ServiceCtx<'_>,
) -> Result<(), ClimatError> {
    for zone in zones {
        if !document.zones.contains_key(zone) {
            continue;
        }
        let caps = zone_capabilities(document, zone, ctx.states);
        for config in document.zone_configs(zone) {
            if let Some(intent) = config.intent() {
                caps.check(&intent)
                    .map_err(|error| invalid(format!("zone {zone} : {error}")))?;
            }
        }
    }
    Ok(())
}

#[expect(
    clippy::too_many_lines,
    reason = "un aiguillage, un service par branche"
)]
fn run(
    document: &mut Document,
    ctx: &ServiceCtx<'_>,
    name: &str,
    entity: Option<&str>,
    data: &Attributes,
) -> Result<Outcome, ClimatError> {
    let mut out = Outcome::default();
    let selection_before = selection_json(document);
    let base_before = document.global.base_profile_ids.clone();
    let mut touched: Vec<String> = Vec::new();
    match name {
        // ---------------------------------------------------- quotidien
        "apply_schedule" => {
            let _: Empty = parse(data)?;
            let zones: Vec<String> = match entity.filter(|e| *e != MODE_ENTITY) {
                Some(_) => vec![zone_key(document, entity)?],
                None => document.zones.keys().cloned().collect(),
            };
            for zone in zones {
                out.deliver.push((zone, "apply_schedule"));
            }
        }
        "boost" => {
            let zone = zone_key(document, entity)?;
            let mut map = data.clone();
            let duration = map
                .remove("duration_minutes")
                .and_then(|v| v.as_u64())
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| invalid("« duration_minutes » (1 à 10080) est attendu"))?;
            let until = later(ctx.now, minutes(duration)?)?;
            let intent = intent_from(document, &map)?;
            if intent.action == Action::TurnOff {
                return Err(invalid("un coup de chaud ne peut pas arrêter l'appareil"));
            }
            zone_capabilities(document, &zone, ctx.states)
                .check(&intent)
                .map_err(invalid)?;
            let previous_state: BTreeMap<String, Intent> = document
                .targets(&zone)
                .into_iter()
                .filter_map(|member| {
                    let state = ctx.states.state(&member)?;
                    crate::delivery::snapshot(&state).map(|i| (member, i))
                })
                .collect();
            let z = zone_mut(document, &zone)?;
            if !z.pauses.is_empty() {
                return Err(invalid(
                    "la zone est en pause : reprends-la avant un coup de chaud",
                ));
            }
            // Un coup de chaud qui en remplace un autre garde l'état d'avant
            // le premier.
            let previous_state = z
                .boost
                .take()
                .map_or(previous_state, |old| old.previous_state);
            z.boost = Some(crate::model::Boost {
                started_at: ctx.now,
                until,
                intent: intent.clone(),
                previous_state,
            });
            out.changed = true;
            out.deliver.push((zone.clone(), "boost"));
            out.fire(
                "boost_started",
                json!({"entity_id": zone, "intent": intent, "until": until.to_string(),
                       "started_at": ctx.now.to_string(), "duration_minutes": duration}),
            );
        }
        "cancel_boost" => {
            let _: Empty = parse(data)?;
            let zone = zone_key(document, entity)?;
            if zone_mut(document, &zone)?.boost.is_none() {
                return Err(invalid("aucun coup de chaud en cours"));
            }
            end_boost(document, &zone, "manual", true, ctx, &mut out);
        }
        "pause" => {
            let Duration { duration_minutes } = parse(data)?;
            let until = duration_minutes
                .map(|d| minutes(d).and_then(|d| later(ctx.now, d)))
                .transpose()?;
            let global = &mut document.global;
            let previous = global.mode;
            global.mode = GlobalMode::Paused;
            global.paused_until = until;
            global.paused_started_at = Some(global.paused_started_at.unwrap_or(ctx.now));
            out.changed = true;
            out.fire(
                "scheduler_mode_changed",
                json!({"mode": "paused", "previous_mode": previous, "paused_until": iso(until),
                       "paused_started_at": iso(global.paused_started_at)}),
            );
        }
        "resume" => {
            let _: Empty = parse(data)?;
            let global = &mut document.global;
            let previous = global.mode;
            global.mode = GlobalMode::Auto;
            global.paused_until = None;
            global.paused_started_at = None;
            out.changed = true;
            if previous != GlobalMode::Auto {
                out.fire(
                    "scheduler_mode_changed",
                    json!({"mode": "auto", "previous_mode": previous, "paused_until": null,
                           "paused_started_at": null}),
                );
                for zone in document.zones.keys() {
                    out.deliver.push((zone.clone(), "scheduler_resumed"));
                }
            }
        }
        "pause_zone" => {
            let zone = zone_key(document, entity)?;
            let request: PauseZone = parse(data)?;
            if let Some(id) = &request.pause_id {
                check_pause_id(id)?;
                if id == MANUAL_PAUSE_ID {
                    return Err(invalid(
                        "pour un réglage manuel, utilise enter_manual_adjustment",
                    ));
                }
            }
            let until = match (request.duration_minutes, request.until_next_block) {
                (Some(_), true) => {
                    return Err(invalid("soit une durée, soit « jusqu'au prochain bloc »"));
                }
                (Some(d), false) => Some(later(ctx.now, minutes(d)?)?),
                (None, true) => Some(
                    next_block(document, &zone, ctx)
                        .ok_or_else(|| invalid("aucun bloc à venir"))?
                        .when,
                ),
                (None, false) => None,
            };
            let z = zone_mut(document, &zone)?;
            let first = z.pauses.is_empty();
            let reason = PauseReason {
                pause_id: request.pause_id.clone(),
                started_at: ctx.now,
                until,
                action: request.action,
                manual: None,
            };
            let event = if let Some(existing) =
                z.pauses.iter_mut().find(|p| p.pause_id == request.pause_id)
            {
                existing.until = until;
                existing.action = request.action;
                "zone_pause_updated"
            } else {
                z.pauses.push(reason);
                "zone_pause_added"
            };
            out.changed = true;
            end_boost(document, &zone, "zone_paused", false, ctx, &mut out);
            let payload = json!({"entity_id": zone, "pause_id": request.pause_id, "started_at": ctx.now.to_string(),
                                 "until": iso(until), "action": request.action});
            out.fire(event, payload.clone());
            if first {
                out.fire("zone_paused", payload);
            }
            out.deliver.push((zone, "zone_paused"));
        }
        "resume_zone" => {
            let zone = zone_key(document, entity)?;
            let request: ResumeZone = parse(data)?;
            let removed = if request.resume_all {
                remove_pauses(
                    document,
                    &zone,
                    |_| false,
                    "resumed",
                    request.apply_current_schedule,
                    &mut out,
                )?
            } else {
                let id = request.pause_id.clone();
                remove_pauses(
                    document,
                    &zone,
                    |p| p.pause_id != id || p.is_manual(),
                    "resumed",
                    request.apply_current_schedule,
                    &mut out,
                )?
            };
            if removed == 0 {
                return Err(invalid("aucune pause correspondante"));
            }
        }
        "enter_manual_adjustment" => {
            let zone = zone_key(document, entity)?;
            let request: EnterManual = parse(data)?;
            let z = zone_mut(document, &zone)?;
            if z.manual().is_some() {
                return Err(invalid("un réglage manuel est déjà en cours"));
            }
            let zone_policy = z.external_change_policy;
            let policy = request
                .policy
                .or_else(|| zone_policy.action.manual_policy())
                .unwrap_or(ManualPolicy::UntilResumed);
            let duration = request
                .duration_minutes
                .or((policy == ManualPolicy::ForDuration).then_some(zone_policy.duration_minutes));
            enter_manual(
                document,
                &zone,
                policy,
                duration,
                ManualSource::Explicit,
                Vec::new(),
                ctx,
                &mut out,
            )?;
        }
        "resume_automatic_control" => {
            let _: Empty = parse(data)?;
            let zone = zone_key(document, entity)?;
            let removed = remove_pauses(
                document,
                &zone,
                |p| !p.is_manual(),
                "resumed",
                true,
                &mut out,
            )?;
            if removed == 0 {
                return Err(invalid("aucun réglage manuel en cours"));
            }
            if document
                .zones
                .get(&zone)
                .is_some_and(|z| !z.pauses.is_empty())
            {
                // D'autres pauses restent : rien à renvoyer.
            } else if !out.deliver.iter().any(|(z, _)| *z == zone) {
                out.deliver.push((zone, "manual_resumed"));
            }
        }
        "set_temperature" | "set_hvac_mode" => {
            let zone = zone_key(document, entity)?;
            let intent = intent_from(document, data)?;
            if name == "set_hvac_mode" {
                if intent.action != Action::SetHvacMode {
                    return Err(invalid("« hvac_mode » seul est attendu"));
                }
            } else if intent.action != Action::SetTemperature {
                return Err(invalid("une consigne est attendue"));
            }
            zone_capabilities(document, &zone, ctx.states)
                .check(&intent)
                .map_err(invalid)?;
            let intents = document
                .targets(&zone)
                .into_iter()
                .map(|member| (member, intent.clone()))
                .collect();
            out.oneshots.push(OneShot {
                zone,
                intents,
                source: if name == "set_hvac_mode" {
                    "service_set_hvac_mode"
                } else {
                    "service_set_temperature"
                },
            });
        }
        "set_mode" => {
            let SetMode { mode } = parse(data)?;
            let wanted = mode.trim().to_lowercase();
            let global = &mut document.global;
            if ["défaut", "defaut", "default"].contains(&wanted.as_str()) {
                global.base_profile_ids.clear();
                global.base_mode_id = None;
                global.zone_profile_overrides.clear();
            } else if ["manuel", "manual"].contains(&wanted.as_str()) {
                global.base_mode_id = None;
            } else {
                let found = document
                    .modes
                    .iter()
                    .find(|m| m.key == mode || m.name.trim().to_lowercase() == wanted)
                    .cloned()
                    .ok_or_else(|| invalid(format!("mode inconnu « {mode} »")))?;
                let global = &mut document.global;
                global.base_profile_ids.clone_from(&found.profile_ids);
                global.base_mode_id = Some(found.key);
                global.zone_profile_overrides.clear();
            }
            out.changed = true;
        }
        "activate_profile" => {
            let ProfileId { profile_id } = parse(data)?;
            let ids: Vec<String> = profile_id.into_iter().collect();
            document.global.base_mode_id = mode_for(document, &ids);
            document.global.base_profile_ids = ids;
            document.global.zone_profile_overrides.clear();
            out.changed = true;
        }
        "deactivate_profile" => {
            let _: Empty = parse(data)?;
            document.global.base_profile_ids.clear();
            document.global.base_mode_id = None;
            document.global.zone_profile_overrides.clear();
            out.changed = true;
        }
        "activate_profiles" => {
            let ProfileIds { profile_ids } = parse(data)?;
            document.global.base_mode_id = mode_for(document, &profile_ids);
            document.global.base_profile_ids = profile_ids;
            document.global.zone_profile_overrides.clear();
            out.changed = true;
        }
        "apply_profiles" => {
            let ProfileIds { profile_ids } = parse(data)?;
            for id in &profile_ids {
                let profile = document
                    .profile(id)
                    .cloned()
                    .ok_or_else(|| invalid(format!("profil inconnu « {id} »")))?;
                for zone in profile.zones.keys().filter(|z| profile.covers(z)) {
                    document
                        .global
                        .zone_profile_overrides
                        .insert(zone.clone(), Some(id.clone()));
                }
            }
            out.changed = true;
        }
        "set_zone_profile" => {
            let zone = zone_key(document, entity)?;
            let ProfileId { profile_id } = parse(data)?;
            document
                .global
                .zone_profile_overrides
                .insert(zone, profile_id);
            out.changed = true;
        }
        "clear_profile_overrides" => {
            let _: Empty = parse(data)?;
            match entity.filter(|e| *e != MODE_ENTITY) {
                Some(_) => {
                    let zone = zone_key(document, entity)?;
                    document.global.zone_profile_overrides.remove(&zone);
                }
                None => document.global.zone_profile_overrides.clear(),
            }
            out.changed = true;
        }
        // ---------------------------------------------------- édition
        "add_zone" => {
            let zone = entity
                .filter(|e| *e != MODE_ENTITY)
                .ok_or_else(|| invalid("entity_id : le climate.* ou le group.* à ajouter"))?
                .to_owned();
            let request: AddZone = parse(data)?;
            if document.zones.contains_key(&zone) {
                return Err(invalid(format!("{zone} est déjà une zone")));
            }
            document.zones.insert(
                zone.clone(),
                Zone {
                    name: request.name.filter(|n| !n.trim().is_empty()),
                    observe_only: request.observe_only,
                    ..Zone::default()
                },
            );
            if !document.settings.zone_order.is_empty() {
                document.settings.zone_order.push(zone.clone());
            }
            touched.push(zone);
            out.edit = true;
        }
        "remove_zone" => {
            let _: Empty = parse(data)?;
            let zone = zone_key(document, entity)?;
            document.zones.remove(&zone);
            document.global.zone_profile_overrides.remove(&zone);
            document.settings.zone_order.retain(|z| *z != zone);
            for profile in &mut document.profiles {
                profile.zones.remove(&zone);
            }
            out.edit = true;
        }
        "set_zone_options" => {
            let zone = zone_key(document, entity)?;
            let request: ZoneOptions = parse(data)?;
            let z = zone_mut(document, &zone)?;
            if let Some(enabled) = request.enabled {
                z.enabled = enabled;
            }
            if let Some(name) = request.name {
                z.name = Some(name).filter(|n| !n.trim().is_empty());
            }
            if let Some(layout) = request.day_layout {
                z.day_layout = layout;
            }
            if let Some(observe) = request.observe_only {
                let was = z.observe_only;
                z.observe_only = observe;
                if was && !observe {
                    // Passage en pilotage réel : le bloc courant part tout de suite.
                    out.deliver.push((zone.clone(), "control_enabled"));
                }
            }
            out.edit = true;
        }
        "set_external_change_policy" => {
            let zone = zone_key(document, entity)?;
            let Policy {
                policy,
                duration_minutes,
            } = parse(data)?;
            let z = zone_mut(document, &zone)?;
            z.external_change_policy.action = policy;
            if let Some(duration) = duration_minutes {
                minutes(duration)?;
                z.external_change_policy.duration_minutes = duration;
            }
            out.edit = true;
        }
        "set_daily_schedule" => {
            let zone = zone_key(document, entity)?;
            let request: DailySchedule = parse(data)?;
            let mut days: Vec<jiff::civil::Weekday> = request
                .weekdays
                .iter()
                .map(|d| weekday(d))
                .collect::<Result<_, _>>()?;
            if let Some(day) = &request.weekday {
                days.push(weekday(day)?);
            }
            if days.is_empty() {
                return Err(invalid("« weekday » ou « weekdays » est attendu"));
            }
            let chosen = usize::from(request.blocks.is_some())
                + usize::from(request.template_link.is_some())
                + usize::from(request.unlink_template);
            if chosen != 1 {
                return Err(invalid(
                    "un seul parmi « blocks », « template_link » et « unlink_template »",
                ));
            }
            let snapshot = document.clone();
            let week = week_mut(document, &zone, request.profile_id.as_deref())?;
            for day in days {
                let new_day = if let Some(blocks) = &request.blocks {
                    if blocks.iter().any(|b| b.slot_id.is_some()) {
                        return Err(invalid("« slot_id » ne sert que dans un modèle"));
                    }
                    Day {
                        blocks: blocks.clone(),
                        link: None,
                    }
                } else if let Some(link) = &request.template_link {
                    Day {
                        blocks: Vec::new(),
                        link: Some(link.clone()),
                    }
                } else {
                    unlinked(&snapshot, week.day(day))?
                };
                *week.day_mut(day) = new_day;
            }
            touched.push(zone);
            out.edit = true;
        }
        "copy_day_schedule" => {
            let zone = zone_key(document, entity)?;
            let request: CopyDay = parse(data)?;
            let source = weekday(&request.source_weekday)?;
            let targets: Vec<jiff::civil::Weekday> = request
                .target_weekdays
                .iter()
                .map(|d| weekday(d))
                .collect::<Result<_, _>>()?;
            let day = week_mut(document, &zone, request.profile_id.as_deref())?
                .day(source)
                .clone();
            let mut zones = vec![zone];
            for other in &request.target_entity_ids {
                zones.push(zone_key(document, Some(other))?);
            }
            for target_zone in &zones {
                let week = week_mut(document, target_zone, request.profile_id.as_deref())?;
                for target in &targets {
                    *week.day_mut(*target) = day.clone();
                }
            }
            touched.extend(zones);
            out.edit = true;
        }
        "clear_schedule" => {
            let zone = zone_key(document, entity)?;
            let request: ClearSchedule = parse(data)?;
            let days = match &request.weekday {
                Some(day) => vec![weekday(day)?],
                None => WEEKDAYS.to_vec(),
            };
            let week = week_mut(document, &zone, request.profile_id.as_deref())?;
            for day in days {
                *week.day_mut(day) = Day::default();
            }
            out.edit = true;
        }
        "save_template" => {
            let request: SaveTemplate = parse(data)?;
            save_template(document, request);
            touched.extend(document.zones.keys().cloned());
            out.edit = true;
        }
        "delete_template" => {
            let Key { key } = parse(data)?;
            let before = document.templates.len();
            document.templates.retain(|t| t.key != key);
            if document.templates.len() == before {
                return Err(invalid(format!("modèle inconnu « {key} »")));
            }
            out.edit = true;
        }
        "update_block_preset" => {
            let request: UpdatePreset = parse(data)?;
            update_block_preset(document, request)?;
            touched.extend(document.zones.keys().cloned());
            out.edit = true;
        }
        "delete_block_preset" => {
            let PresetKey { preset_key } = parse(data)?;
            let before = document.block_presets.len();
            document.block_presets.retain(|p| p.key != preset_key);
            if document.block_presets.len() == before {
                return Err(invalid(format!("préréglage inconnu « {preset_key} »")));
            }
            out.edit = true;
        }
        "save_profile" => {
            let SaveProfile { profile } = parse(data)?;
            touched.extend(profile.zones.keys().cloned());
            match document.profiles.iter_mut().find(|p| p.key == profile.key) {
                Some(existing) => *existing = profile,
                None => document.profiles.push(profile),
            }
            out.edit = true;
        }
        "delete_profile" => {
            let DeleteProfile { profile_id } = parse(data)?;
            if let Some(mode) = document
                .modes
                .iter()
                .find(|m| m.profile_ids.contains(&profile_id))
            {
                return Err(invalid(format!(
                    "le profil est utilisé par le mode « {} »",
                    mode.name
                )));
            }
            let before = document.profiles.len();
            document.profiles.retain(|p| p.key != profile_id);
            if document.profiles.len() == before {
                return Err(invalid(format!("profil inconnu « {profile_id} »")));
            }
            document
                .global
                .base_profile_ids
                .retain(|p| *p != profile_id);
            document
                .global
                .zone_profile_overrides
                .retain(|_, p| p.as_deref() != Some(profile_id.as_str()));
            out.edit = true;
            out.changed = true;
        }
        "save_mode" => {
            let SaveMode { mode } = parse(data)?;
            match document.modes.iter_mut().find(|m| m.key == mode.key) {
                Some(existing) => *existing = mode,
                None => document.modes.push(mode),
            }
            out.edit = true;
        }
        "delete_mode" => {
            let DeleteMode { mode_id } = parse(data)?;
            let before = document.modes.len();
            document.modes.retain(|m| m.key != mode_id);
            if document.modes.len() == before {
                return Err(invalid(format!("mode inconnu « {mode_id} »")));
            }
            if document.global.base_mode_id.as_deref() == Some(mode_id.as_str()) {
                document.global.base_mode_id = None;
            }
            out.edit = true;
        }
        "save_room_group" => {
            let SaveGroup { key, group } = parse(data)?;
            document.room_groups.insert(key.clone(), group);
            touched.push(key);
            out.edit = true;
        }
        "delete_room_group" => {
            let Key { key } = parse(data)?;
            if document.zones.contains_key(&key) {
                return Err(invalid("le groupe est une zone : retire la zone d'abord"));
            }
            if document.room_groups.remove(&key).is_none() {
                return Err(invalid(format!("groupe inconnu « {key} »")));
            }
            out.edit = true;
        }
        "set_settings" => {
            let request: SettingsData = parse(data)?;
            let settings = &mut document.settings;
            if let Some(day) = request.first_weekday {
                settings.first_weekday = day;
            }
            if let Some(min) = request.min_temperature {
                settings.min_temperature = min;
            }
            if let Some(max) = request.max_temperature {
                settings.max_temperature = max;
            }
            if let Some(apply) = request.apply_on_startup {
                settings.apply_on_startup = apply;
            }
            if let Some(order) = request.zone_order {
                settings.zone_order = order;
            }
            out.edit = true;
        }
        "replace_document" => {
            let ReplaceDocument { document: new } = parse(data)?;
            *document = new;
            touched.extend(document.zones.keys().cloned());
            out.edit = true;
        }
        _ => return Err(ClimatError::UnknownService(name.to_owned())),
    }
    if out.edit {
        out.changed = true;
        document.normalize();
        document.validate().map_err(invalid)?;
        let touched: BTreeSet<String> = touched.into_iter().collect();
        check_devices(document, &touched.into_iter().collect::<Vec<_>>(), ctx)?;
    }
    let selection_after = selection_json(document);
    if selection_after != selection_before {
        out.fire(
            "selection_changed",
            json!({"selection": selection_after, "previous_selection": selection_before, "source": name}),
        );
        if document.global.base_profile_ids != base_before {
            out.fire(
                "profile_changed",
                json!({"profile_ids": document.global.base_profile_ids,
                       "previous_profile_ids": base_before, "source": name}),
            );
        }
    }
    Ok(out)
}

/// Enregistre un modèle ; les jours liés « horaires uniquement » reçoivent
/// une affectation pour chaque créneau nouveau : celle fournie
/// (`assignments`), sinon les réglages du modèle. Les créneaux disparus
/// perdent la leur.
fn save_template(document: &mut Document, request: SaveTemplate) {
    let SaveTemplate {
        key,
        name,
        mut blocks,
        assignments,
    } = request;
    let mut used: BTreeSet<String> = blocks.iter().filter_map(|b| b.slot_id.clone()).collect();
    let mut counter = 0;
    for block in &mut blocks {
        if block.slot_id.is_none() {
            let slot = loop {
                let candidate = format!("{key}_{counter}");
                counter += 1;
                if !used.contains(&candidate) {
                    break candidate;
                }
            };
            used.insert(slot.clone());
            block.slot_id = Some(slot);
        }
    }
    let template = Template {
        key: key.clone(),
        name,
        blocks,
    };
    let defaults: BTreeMap<String, BlockConfig> = template
        .blocks
        .iter()
        .filter_map(|b| b.slot_id.clone().map(|s| (s, b.config.clone())))
        .collect();
    let relink = |zone: &str, week: &mut Week| {
        for weekday in WEEKDAYS {
            let day = week.day_mut(weekday);
            let Some(link) = day
                .link
                .as_mut()
                .filter(|l| l.template == key && l.mode == LinkMode::Hours)
            else {
                continue;
            };
            let given = assignments
                .get(zone)
                .and_then(|days| days.get(crate::time::weekday_key(weekday)));
            let mut bindings = BTreeMap::new();
            for (slot, default) in &defaults {
                let config = given
                    .and_then(|g| g.get(slot))
                    .or_else(|| link.bindings.get(slot))
                    .unwrap_or(default);
                bindings.insert(slot.clone(), config.clone());
            }
            link.bindings = bindings;
        }
    };
    let zones: Vec<String> = document.zones.keys().cloned().collect();
    for zone in &zones {
        if let Some(z) = document.zones.get_mut(zone) {
            relink(zone, &mut z.schedule);
        }
    }
    for profile in &mut document.profiles {
        for (zone, behavior) in &mut profile.zones {
            if let ProfileZone::Schedule { schedule, .. } = behavior {
                relink(zone, schedule);
            }
        }
    }
    match document.templates.iter_mut().find(|t| t.key == key) {
        Some(existing) => *existing = template,
        None => document.templates.push(template),
    }
}

/// Crée ou modifie un préréglage de bloc (§1.5).
fn update_block_preset(document: &mut Document, request: UpdatePreset) -> Result<(), ClimatError> {
    let UpdatePreset {
        preset_key,
        operation,
        name,
        config,
        clear_fields,
    } = request;
    let existing = document
        .block_presets
        .iter()
        .position(|p| p.key == preset_key);
    let mut current: Map<String, Value> = match existing {
        Some(index) => match serde_json::to_value(&document.block_presets[index].config) {
            Ok(Value::Object(map)) => map,
            _ => Map::new(),
        },
        None => Map::new(),
    };
    let given = config.unwrap_or_default();
    let config = match operation {
        PresetOperation::Replace => {
            if !clear_fields.is_empty() {
                return Err(invalid("« clear_fields » ne va pas avec « replace »"));
            }
            if !given.contains_key("action") {
                return Err(invalid("« replace » exige « action »"));
            }
            given
        }
        PresetOperation::Update => {
            if existing.is_some()
                && let Some(action) = given.get("action")
                && current.get("action").unwrap_or(&json!("set_temperature")) != action
            {
                return Err(invalid("changer d'action demande « replace »"));
            }
            current.extend(given);
            for field in &clear_fields {
                current.remove(field);
            }
            current
        }
    };
    let mut config: BlockConfig = parse(&config)?;
    if config.preset_key.is_some() {
        return Err(invalid("un préréglage ne renvoie pas à un autre"));
    }
    infer_action(&mut config);
    match existing {
        Some(index) => {
            let preset = &mut document.block_presets[index];
            preset.config = config;
            if let Some(name) = name {
                preset.name = name;
            }
        }
        None => document.block_presets.push(BlockPreset {
            key: preset_key.clone(),
            name: name.ok_or_else(|| invalid("« name » est attendu pour un nouveau préréglage"))?,
            config,
        }),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use ha_core::{Core, EntityId, State};

    use super::*;
    use crate::extension::NoStates;

    struct Table(Core);

    impl States for Table {
        fn state(&self, entity_id: &str) -> Option<Arc<State>> {
            self.0.states.get(&EntityId::new(entity_id).ok()?)
        }
    }

    fn somfy() -> Table {
        let core = Core::new();
        let Value::Object(map) = json!({
            "temperature": 19.5, "preset_mode": "confort",
            "hvac_modes": ["off", "heat"], "preset_modes": ["confort", "eco", "programme"],
            "min_temp": 7, "max_temp": 30, "target_temp_step": 0.5
        }) else {
            unreachable!()
        };
        for id in ["climate.rdc", "climate.etage"] {
            core.states
                .set(EntityId::new(id).unwrap(), "heat", map.clone())
                .unwrap();
        }
        Table(core)
    }

    fn now() -> Timestamp {
        "2026-12-08T11:00:00Z".parse().unwrap()
    }

    fn tz() -> TimeZone {
        TimeZone::posix("CET-1CEST,M3.5.0,M10.5.0/3").unwrap()
    }

    fn call(
        document: &mut Document,
        states: &dyn States,
        name: &str,
        entity: Option<&str>,
        data: Value,
    ) -> Result<Outcome, ClimatError> {
        let tz = tz();
        let ctx = ServiceCtx {
            now: now(),
            tz: &tz,
            states,
        };
        let Value::Object(data) = data else {
            unreachable!()
        };
        apply(document, &ctx, name, entity, &data)
    }

    fn names(out: &Outcome) -> Vec<&str> {
        out.events.iter().map(|(n, _)| n.as_str()).collect()
    }

    fn with_rdc() -> Document {
        let mut document = Document::default();
        call(
            &mut document,
            &NoStates,
            "add_zone",
            Some("climate.rdc"),
            json!({}),
        )
        .unwrap();
        call(
            &mut document,
            &NoStates,
            "set_daily_schedule",
            Some("climate.rdc"),
            json!({"weekdays": ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"],
                   "blocks": [
                       {"start": "06:15", "action": "set_climate_options", "preset_mode": "confort"},
                       {"start": "21:30", "action": "set_climate_options", "preset_mode": "eco"}]}),
        )
        .unwrap();
        document
    }

    #[test]
    fn a_new_zone_starts_in_observation() {
        let document = with_rdc();
        assert!(document.zones["climate.rdc"].observe_only);
        assert_eq!(
            document.zones["climate.rdc"].schedule.friday.blocks.len(),
            2
        );
    }

    #[test]
    fn edits_are_checked_against_the_device() {
        let mut document = with_rdc();
        let states = somfy();
        let error = call(
            &mut document,
            &states,
            "set_daily_schedule",
            Some("climate.rdc"),
            json!({"weekday": "monday", "blocks": [
                {"start": "06:00", "action": "set_climate_options", "preset_mode": "nuit"}]}),
        )
        .unwrap_err();
        assert!(error.to_string().contains("nuit"), "{error}");
        // Rien n'a changé.
        assert_eq!(
            document.zones["climate.rdc"].schedule.monday.blocks.len(),
            2
        );
    }

    #[test]
    fn boost_and_pause_exclude_each_other() {
        let mut document = with_rdc();
        let states = somfy();
        let out = call(
            &mut document,
            &states,
            "boost",
            Some("climate.rdc"),
            json!({"preset_mode": "confort", "duration_minutes": 60}),
        )
        .unwrap();
        assert_eq!(names(&out), ["boost_started"]);
        let boost = document.zones["climate.rdc"].boost.clone().unwrap();
        assert_eq!(boost.intent, Intent::preset("confort"));
        assert_eq!(
            boost.previous_state["climate.rdc"].preset_mode.as_deref(),
            Some("confort")
        );

        let out = call(
            &mut document,
            &states,
            "pause_zone",
            Some("climate.rdc"),
            json!({"action": "turn_off", "duration_minutes": 30}),
        )
        .unwrap();
        assert_eq!(
            names(&out),
            ["boost_ended", "zone_pause_added", "zone_paused"]
        );
        assert!(document.zones["climate.rdc"].boost.is_none());
        let error = call(
            &mut document,
            &states,
            "boost",
            Some("climate.rdc"),
            json!({"preset_mode": "confort", "duration_minutes": 60}),
        )
        .unwrap_err();
        assert!(error.to_string().contains("pause"));
        let out = call(
            &mut document,
            &states,
            "resume_zone",
            Some("climate.rdc"),
            json!({}),
        )
        .unwrap();
        assert_eq!(names(&out), ["zone_pause_removed", "zone_resumed"]);
        assert_eq!(
            out.deliver,
            vec![("climate.rdc".to_owned(), "zone_resumed")]
        );
    }

    #[test]
    fn expiry_closes_forcings() {
        let mut document = with_rdc();
        let states = somfy();
        call(
            &mut document,
            &states,
            "pause",
            None,
            json!({"duration_minutes": 10}),
        )
        .unwrap();
        call(
            &mut document,
            &states,
            "enter_manual_adjustment",
            Some("climate.rdc"),
            json!({"policy": "for_duration", "duration_minutes": 5}),
        )
        .unwrap();
        let tz = tz();
        let ctx = ServiceCtx {
            now: now() + SignedDuration::from_mins(20),
            tz: &tz,
            states: &states,
        };
        let mut out = Outcome::default();
        expire(&mut document, &ctx, &mut out);
        assert_eq!(
            names(&out),
            [
                "scheduler_mode_changed",
                "zone_control_changed",
                "zone_resumed"
            ]
        );
        assert_eq!(document.global.mode, GlobalMode::Auto);
        assert_eq!(document.zones["climate.rdc"].pauses, []);
    }

    #[test]
    fn modes_select_profiles() {
        let mut document = with_rdc();
        let profile = json!({"profile": {"key": "jour", "name": "Jour", "zones": {
            "climate.rdc": {"behavior": "pause", "action": "none"}}}});
        call(&mut document, &NoStates, "save_profile", None, profile).unwrap();
        call(
            &mut document,
            &NoStates,
            "save_mode",
            None,
            json!({"mode": {"key": "jour", "name": "Jour", "profile_ids": ["jour"]}}),
        )
        .unwrap();
        let out = call(
            &mut document,
            &NoStates,
            "set_mode",
            Some(MODE_ENTITY),
            json!({"mode": "Jour"}),
        )
        .unwrap();
        assert_eq!(names(&out), ["selection_changed", "profile_changed"]);
        assert_eq!(document.active_mode().map(|m| m.key.as_str()), Some("jour"));
        call(
            &mut document,
            &NoStates,
            "set_zone_profile",
            Some("climate.rdc"),
            json!({"profile_id": null}),
        )
        .unwrap();
        assert_eq!(document.active_mode(), None);
        call(
            &mut document,
            &NoStates,
            "set_mode",
            None,
            json!({"mode": "Défaut"}),
        )
        .unwrap();
        assert_eq!(document.global.base_profile_ids, Vec::<String>::new());
        // Un profil utilisé par un mode ne disparaît pas.
        assert!(
            call(
                &mut document,
                &NoStates,
                "delete_profile",
                None,
                json!({"profile_id": "jour"})
            )
            .is_err()
        );
    }

    #[test]
    fn template_links_follow_template_changes() {
        let mut document = with_rdc();
        call(
            &mut document,
            &NoStates,
            "set_daily_schedule",
            Some("climate.rdc"),
            json!({"weekday": "monday", "template_link": {"template": "home_day", "mode": "hours", "bindings": {
                "home_day_0": {"temperature": 20}, "home_day_1": {"temperature": 16}}}}),
        )
        .unwrap();
        // Un créneau de plus dans le modèle : le jour lié en reçoit un.
        call(
            &mut document,
            &NoStates,
            "save_template",
            None,
            json!({"key": "home_day", "name": "Maison", "blocks": [
                {"start": "07:00", "slot_id": "home_day_0", "temperature": 21},
                {"start": "12:00", "temperature": 19},
                {"start": "23:00", "slot_id": "home_day_1", "temperature": 17}]}),
        )
        .unwrap();
        let link = document.zones["climate.rdc"]
            .schedule
            .monday
            .link
            .clone()
            .unwrap();
        assert_eq!(link.bindings.len(), 3);
        assert_eq!(link.bindings["home_day_0"], BlockConfig::temperature(20.0));
        // Copie indépendante.
        call(
            &mut document,
            &NoStates,
            "set_daily_schedule",
            Some("climate.rdc"),
            json!({"weekday": "monday", "unlink_template": true}),
        )
        .unwrap();
        let day = &document.zones["climate.rdc"].schedule.monday;
        assert!(day.link.is_none());
        assert_eq!(day.blocks.len(), 3);
    }

    #[test]
    fn block_presets_are_updated_or_replaced() {
        let mut document = with_rdc();
        call(
            &mut document,
            &NoStates,
            "update_block_preset",
            None,
            json!({"preset_key": "nuit", "name": "Nuit", "config": {"temperature": 17}}),
        )
        .unwrap();
        call(
            &mut document,
            &NoStates,
            "update_block_preset",
            None,
            json!({"preset_key": "nuit", "config": {"hvac_mode": "heat"}}),
        )
        .unwrap();
        assert_eq!(
            document.block_presets[0].config.hvac_mode.as_deref(),
            Some("heat")
        );
        assert!(
            call(
                &mut document,
                &NoStates,
                "update_block_preset",
                None,
                json!({"preset_key": "nuit", "config": {"action": "turn_off"}}),
            )
            .is_err()
        );
        call(
            &mut document,
            &NoStates,
            "update_block_preset",
            None,
            json!({"preset_key": "nuit", "operation": "replace", "config": {"action": "turn_off"}}),
        )
        .unwrap();
        assert_eq!(document.block_presets[0].config, BlockConfig::off());
    }
}
