//! La résolution : (document, instant, fuseau) → ce que chaque zone doit
//! recevoir. Fonctions pures, sans horloge ni bus.
//!
//! Ordre des priorités (spécification §2.2), du plus fort au plus faible :
//!
//! | Rang | Condition | Intention |
//! |---|---|---|
//! | 0 | pause globale, ou une extension retient l'envoi | rien |
//! | 1 | pause de zone (réglage manuel compris) | rien, ou arrêt |
//! | 2 | coup de chaud | ses réglages |
//! | 3 | retour prévu (extension) | sa cible |
//! | 4 | profil effectif en pause | rien, ou arrêt |
//! | 5 | prochain bloc préchauffé (extension) | ce bloc, en avance |
//! | 6 | bloc courant du planning effectif | ce bloc, corrigé par la sonde (extension) |
//!
//! Une zone désactivée ne reçoit rien des rangs 5 et 6.

use jiff::civil::{Date, Weekday};
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};

use crate::extension::{Ctx, Extension};
use crate::model::{
    Day, Document, GlobalMode, Intent, LinkMode, PauseAction, Profile, ProfileZone, Week,
};
use crate::time::{Hm, WEEKDAYS, local_instant, weekday_index, weekday_key};

/// L'horizon des prochains événements.
pub const HORIZON: SignedDuration = SignedDuration::from_hours(7 * 24);
/// Jours examinés de part et d'autre d'aujourd'hui.
const SPAN_DAYS: i32 = 8;

/// Une occurrence d'un bloc : à tel instant, telle zone reçoit telle
/// intention.
#[derive(Debug, Clone, PartialEq)]
pub struct Occurrence {
    pub zone: String,
    /// L'instant d'application (avancé en cas de préchauffage).
    pub when: Timestamp,
    /// L'heure nominale du bloc, si l'occurrence est appliquée en avance.
    pub target_when: Option<Timestamp>,
    pub weekday: Weekday,
    pub start: Hm,
    pub intent: Intent,
}

impl Occurrence {
    /// La forme JSON (API, attributs, événements).
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "zone": self.zone,
            "when": self.when.to_string(),
            "target_when": self.target_when.map(|t| t.to_string()),
            "weekday": weekday_key(self.weekday),
            "start": self.start.to_string(),
            "intent": self.intent,
        })
    }
}

/// D'où vient le planning d'une zone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Owner {
    /// Le planning par défaut.
    Default,
    /// Un profil de la base (issue d'un mode, ou non).
    Base {
        profile: String,
        mode: Option<String>,
    },
    /// Une exception de pièce : un profil, ou « par défaut » (`None`).
    Exception { profile: Option<String> },
}

impl Owner {
    /// La forme JSON.
    #[must_use]
    pub fn to_json(&self) -> Value {
        match self {
            Self::Default => json!({"type": "default"}),
            Self::Base { profile, mode } => {
                json!({"type": "base", "profile_id": profile, "mode_id": mode})
            }
            Self::Exception { profile } => json!({"type": "exception", "profile_id": profile}),
        }
    }

    /// Le profil, s'il y en a un.
    #[must_use]
    pub fn profile(&self) -> Option<&str> {
        match self {
            Self::Default | Self::Exception { profile: None } => None,
            Self::Base { profile, .. }
            | Self::Exception {
                profile: Some(profile),
            } => Some(profile),
        }
    }
}

/// Le profil qui décide d'une zone (§1.9) : l'exception, sinon le premier
/// profil de la base qui la couvre, sinon aucun.
#[must_use]
pub fn owner<'a>(document: &'a Document, zone: &str) -> (Owner, Option<&'a Profile>) {
    let global = &document.global;
    if let Some(exception) = global.zone_profile_overrides.get(zone) {
        let profile = exception
            .as_deref()
            .and_then(|id| document.profile(id))
            .filter(|p| p.covers(zone));
        return (
            Owner::Exception {
                profile: exception.clone(),
            },
            profile,
        );
    }
    for id in &global.base_profile_ids {
        if let Some(profile) = document.profile(id).filter(|p| p.covers(zone)) {
            let mode = document.active_mode().map(|m| m.key.clone());
            return (
                Owner::Base {
                    profile: id.clone(),
                    mode,
                },
                Some(profile),
            );
        }
    }
    (Owner::Default, None)
}

/// Le planning effectif d'une zone.
#[derive(Debug, Clone, PartialEq)]
pub enum Plan {
    /// Sept journées de blocs résolus, du lundi au dimanche.
    Week(Vec<Vec<(Hm, Intent)>>),
    /// Le profil met la zone en pause.
    Pause(PauseAction),
}

/// Les blocs d'une journée, liens et références résolus.
pub fn materialize(document: &Document, day: &Day) -> Result<Vec<(Hm, Intent)>, String> {
    let configs: Vec<(Hm, crate::model::BlockConfig)> = match &day.link {
        None => day
            .blocks
            .iter()
            .map(|b| (b.start, b.config.clone()))
            .collect(),
        Some(link) => {
            let template = document
                .template(&link.template)
                .ok_or_else(|| format!("modèle inconnu « {} »", link.template))?;
            template
                .blocks
                .iter()
                .map(|block| match link.mode {
                    LinkMode::Full => Ok((block.start, block.config.clone())),
                    LinkMode::Hours => {
                        let slot = block.slot_id.as_deref().unwrap_or("");
                        link.bindings
                            .get(slot)
                            .map(|config| (block.start, config.clone()))
                            .ok_or_else(|| format!("créneau « {slot} » sans affectation"))
                    }
                })
                .collect::<Result<_, String>>()?
        }
    };
    let mut blocks = Vec::with_capacity(configs.len());
    for (start, config) in configs {
        let config = match &config.preset_key {
            Some(key) => document
                .block_preset(key)
                .map(|p| p.config.clone())
                .ok_or_else(|| format!("préréglage de bloc inconnu « {key} »"))?,
            None => config,
        };
        let intent = config
            .intent()
            .ok_or_else(|| "référence de préréglage imbriquée".to_owned())?;
        blocks.push((start, intent));
    }
    blocks.sort_by_key(|(start, _)| *start);
    Ok(blocks)
}

/// Une semaine entière, résolue.
pub fn materialize_week(
    document: &Document,
    week: &Week,
) -> Result<Vec<Vec<(Hm, Intent)>>, String> {
    WEEKDAYS
        .iter()
        .map(|weekday| {
            materialize(document, week.day(*weekday))
                .map_err(|error| format!("{} : {error}", weekday_key(*weekday)))
        })
        .collect()
}

/// Le planning effectif d'une zone (§2.1) : celui du profil qui la décide,
/// sinon son planning par défaut.
pub fn plan(document: &Document, zone: &str) -> Result<Plan, String> {
    let Some(z) = document.zones.get(zone) else {
        return Err(format!("zone inconnue « {zone} »"));
    };
    let (_, profile) = owner(document, zone);
    let week = match profile.and_then(|p| p.zones.get(zone)) {
        Some(ProfileZone::Pause { action }) => return Ok(Plan::Pause(*action)),
        Some(ProfileZone::Schedule { schedule, .. }) => schedule,
        Some(ProfileZone::Normal) | None => &z.schedule,
    };
    materialize_week(document, week).map(Plan::Week)
}

/// Les occurrences d'une semaine de blocs, de J−8 à J+8 autour de `today`,
/// dans l'ordre. Changements d'heure : voir [`local_instant`] ; deux blocs
/// au même instant : on garde celui dont l'heure murale est la plus tardive.
#[must_use]
pub fn occurrences(
    zone: &str,
    week: &[Vec<(Hm, Intent)>],
    tz: &TimeZone,
    today: Date,
) -> Vec<Occurrence> {
    let mut found: Vec<(Timestamp, jiff::civil::DateTime, Occurrence)> = Vec::new();
    for offset in -SPAN_DAYS..=SPAN_DAYS {
        let Ok(date) = today.checked_add(jiff::Span::new().days(offset)) else {
            continue;
        };
        let weekday = date.weekday();
        let Some(blocks) = week.get(weekday_index(weekday)) else {
            continue;
        };
        for (start, intent) in blocks {
            let wall = start.on(date);
            let Some(when) = local_instant(tz, wall) else {
                continue;
            };
            found.push((
                when,
                wall,
                Occurrence {
                    zone: zone.to_owned(),
                    when,
                    target_when: None,
                    weekday,
                    start: *start,
                    intent: intent.clone(),
                },
            ));
        }
    }
    found.sort_by_key(|(when, wall, _)| (*when, *wall));
    let mut result: Vec<Occurrence> = Vec::with_capacity(found.len());
    for (when, _, occurrence) in found {
        if result.last().is_some_and(|last| last.when == when) {
            result.pop();
        }
        result.push(occurrence);
    }
    result
}

/// Le bloc courant et les prochains (sur [`HORIZON`]).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Projection {
    /// Le dernier bloc commencé il y a moins de 7 jours.
    pub current: Option<Occurrence>,
    /// Les blocs à venir, dans l'ordre.
    pub upcoming: Vec<Occurrence>,
}

/// Le bloc courant et les suivants d'une semaine de blocs.
#[must_use]
pub fn project(
    zone: &str,
    week: &[Vec<(Hm, Intent)>],
    tz: &TimeZone,
    now: Timestamp,
) -> Projection {
    let today = now.to_zoned_datetime(tz.clone()).date();
    let all = occurrences(zone, week, tz, today);
    let current = all
        .iter()
        .rfind(|o| o.when <= now && now.duration_since(o.when) < HORIZON)
        .cloned();
    let upcoming = all
        .into_iter()
        .filter(|o| o.when > now && o.when.duration_since(now) <= HORIZON)
        .collect();
    Projection { current, upcoming }
}

/// Pourquoi une zone reçoit (ou non) son intention.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// Rang 0 : pause globale.
    GlobalPause,
    /// Rang 0 : une extension retient l'envoi.
    Suppressed,
    /// Rang 1 : pause de zone.
    ZonePause,
    /// Rang 1 : réglage manuel.
    Manual,
    /// Rang 2 : coup de chaud.
    Boost,
    /// Rang 3 : retour prévu.
    PlannedReturn,
    /// Rang 4 : le profil met la zone en pause.
    ProfilePause,
    /// Zone désactivée.
    Disabled,
    /// Rang 5 : bloc préchauffé.
    Preheat,
    /// Rang 6 : bloc courant.
    Schedule,
    /// Aucun bloc : rien n'est envoyé.
    NoBlock,
    /// Le planning n'a pas pu être résolu.
    Invalid,
}

impl Source {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GlobalPause => "global_pause",
            Self::Suppressed => "suppressed",
            Self::ZonePause => "zone_pause",
            Self::Manual => "manual",
            Self::Boost => "boost",
            Self::PlannedReturn => "planned_return",
            Self::ProfilePause => "profile_pause",
            Self::Disabled => "disabled",
            Self::Preheat => "preheat",
            Self::Schedule => "schedule",
            Self::NoBlock => "no_block",
            Self::Invalid => "invalid",
        }
    }
}

/// Ce que reçoit une zone à un instant.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolution {
    pub zone: String,
    pub source: Source,
    /// L'intention envoyée ; `None` : l'appareil garde son état.
    pub intent: Option<Intent>,
    pub owner: Owner,
    /// Le bloc qui porte l'intention (rangs 5 et 6), ou le bloc courant du
    /// planning effectif sous un forçage.
    pub block: Option<Occurrence>,
    /// Les blocs à venir du planning effectif.
    pub upcoming: Vec<Occurrence>,
    /// Le planning ne se résout pas (ne devrait pas arriver : le document
    /// est validé).
    pub error: Option<String>,
}

impl Resolution {
    /// Ce qui identifie un envoi : la même clé ne repart pas toute seule.
    /// Chaque occurrence d'un bloc a sa propre clé (le planning est
    /// réaffirmé à l'heure de chaque bloc, comme dans Velair).
    #[must_use]
    pub fn key(&self) -> Option<(Intent, Option<Timestamp>)> {
        let intent = self.intent.clone()?;
        let when = match self.source {
            Source::Schedule | Source::Preheat => {
                self.block.as_ref().map(|b| b.target_when.unwrap_or(b.when))
            }
            _ => None,
        };
        Some((intent, when))
    }
}

/// Résout une zone (voir l'ordre en tête du module).
#[must_use]
pub fn resolve_zone(ctx: &Ctx<'_>, extensions: &[Box<dyn Extension>], zone: &str) -> Resolution {
    let document = ctx.document;
    let (owner, _) = owner(document, zone);
    let mut resolution = Resolution {
        zone: zone.to_owned(),
        source: Source::NoBlock,
        intent: None,
        owner,
        block: None,
        upcoming: Vec::new(),
        error: None,
    };
    let Some(z) = document.zones.get(zone) else {
        resolution.source = Source::Invalid;
        resolution.error = Some(format!("zone inconnue « {zone} »"));
        return resolution;
    };
    let plan = plan(document, zone);
    let projection = match &plan {
        Ok(Plan::Week(week)) => project(zone, week, ctx.tz, ctx.now),
        Ok(Plan::Pause(_)) => Projection::default(),
        Err(error) => {
            resolution.error = Some(error.clone());
            Projection::default()
        }
    };
    resolution.block.clone_from(&projection.current);
    resolution.upcoming.clone_from(&projection.upcoming);

    let set = |resolution: &mut Resolution, source: Source, intent: Option<Intent>| {
        resolution.source = source;
        resolution.intent = intent;
    };
    if document.global.mode != GlobalMode::Auto {
        set(&mut resolution, Source::GlobalPause, None);
        return resolution;
    }
    if extensions.iter().any(|e| e.suppress_delivery(ctx, zone)) {
        set(&mut resolution, Source::Suppressed, None);
        return resolution;
    }
    if let Some(action) = z.pause_action() {
        let source = if z.pauses.iter().all(crate::model::PauseReason::is_manual) {
            Source::Manual
        } else {
            Source::ZonePause
        };
        let intent = (action == PauseAction::TurnOff).then(Intent::off);
        set(&mut resolution, source, intent);
        return resolution;
    }
    if let Some(boost) = &z.boost {
        set(&mut resolution, Source::Boost, Some(boost.intent.clone()));
        return resolution;
    }
    if let Some(intent) = extensions.iter().find_map(|e| e.return_target(ctx, zone)) {
        set(&mut resolution, Source::PlannedReturn, Some(intent));
        return resolution;
    }
    match plan {
        Ok(Plan::Pause(action)) => {
            let intent = (action == PauseAction::TurnOff).then(Intent::off);
            set(&mut resolution, Source::ProfilePause, intent);
            return resolution;
        }
        Err(_) => {
            set(&mut resolution, Source::Invalid, None);
            return resolution;
        }
        Ok(Plan::Week(_)) => {}
    }
    if !z.enabled {
        set(&mut resolution, Source::Disabled, None);
        return resolution;
    }
    if let Some(next) = projection.upcoming.first()
        && let Some(start) = extensions.iter().find_map(|e| e.preheated(ctx, zone, next))
        && start <= ctx.now
        && ctx.now < next.when
    {
        let mut early = next.clone();
        early.target_when = Some(next.when);
        early.when = start;
        set(&mut resolution, Source::Preheat, Some(early.intent.clone()));
        resolution.block = Some(early);
        return resolution;
    }
    if let Some(current) = &projection.current {
        let intent = extensions
            .iter()
            .find_map(|e| e.adjust(ctx, zone, &current.intent))
            .unwrap_or_else(|| current.intent.clone());
        set(&mut resolution, Source::Schedule, Some(intent));
    }
    resolution
}

/// Toutes les zones, dans l'ordre des zones.
#[must_use]
pub fn resolve_all(ctx: &Ctx<'_>, extensions: &[Box<dyn Extension>]) -> Vec<Resolution> {
    ctx.document
        .zones
        .keys()
        .map(|zone| resolve_zone(ctx, extensions, zone))
        .collect()
}

/// Les prochains blocs de toutes les zones actives, dans l'ordre (sur
/// [`HORIZON`]).
#[must_use]
pub fn timeline(resolutions: &[Resolution], document: &Document) -> Vec<Occurrence> {
    let mut all: Vec<Occurrence> = resolutions
        .iter()
        .filter(|r| document.zones.get(&r.zone).is_some_and(|z| z.enabled))
        .flat_map(|r| r.upcoming.iter().cloned())
        .collect();
    all.sort_by(|a, b| a.when.cmp(&b.when).then_with(|| a.zone.cmp(&b.zone)));
    all
}

/// Le prochain instant où la résolution peut changer : un bloc, la fin
/// d'un forçage ou de la pause globale.
#[must_use]
pub fn next_change(
    document: &Document,
    resolutions: &[Resolution],
    now: Timestamp,
) -> Option<Timestamp> {
    let mut candidates: Vec<Timestamp> = Vec::new();
    candidates.extend(document.global.paused_until);
    for resolution in resolutions {
        candidates.extend(resolution.upcoming.first().map(|o| o.when));
        if let Some(zone) = document.zones.get(&resolution.zone) {
            candidates.extend(zone.boost.as_ref().map(|b| b.until));
            candidates.extend(zone.pauses.iter().filter_map(|p| p.until));
        }
    }
    candidates.into_iter().filter(|t| *t > now).min()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::extension::NoStates;
    use crate::model::{Block, BlockConfig, BlockPreset, Boost, PauseReason, Zone};

    fn paris() -> TimeZone {
        TimeZone::posix("CET-1CEST,M3.5.0,M10.5.0/3").unwrap()
    }

    fn at(text: &str) -> Timestamp {
        // Heure de Paris en hiver (UTC+1) sauf mention.
        jiff::civil::DateTime::strptime("%Y-%m-%d %H:%M", text)
            .unwrap()
            .to_zoned_datetime(paris())
            .unwrap()
            .timestamp()
    }

    fn block(start: &str, config: BlockConfig) -> Block {
        Block::new(start.parse().unwrap(), config)
    }

    fn document(day: Vec<Block>) -> Document {
        let mut document = Document::default();
        let zone = Zone {
            schedule: Week::every_day(&Day {
                blocks: day,
                link: None,
            }),
            ..Zone::default()
        };
        document.zones.insert("climate.salon".into(), zone);
        document
    }

    fn resolve(document: &Document, now: Timestamp) -> Resolution {
        let tz = paris();
        let ctx = Ctx {
            document,
            now,
            tz: &tz,
            states: &NoStates,
        };
        resolve_zone(&ctx, &[], "climate.salon")
    }

    #[test]
    fn the_last_block_of_the_day_before_goes_on_past_midnight() {
        let document = document(vec![
            block("06:15", BlockConfig::preset("confort")),
            block("21:30", BlockConfig::preset("eco")),
        ]);
        let r = resolve(&document, at("2026-12-08 02:00"));
        assert_eq!(r.source, Source::Schedule);
        assert_eq!(r.intent, Some(Intent::preset("eco")));
        assert_eq!(r.block.as_ref().unwrap().start.to_string(), "21:30");
        let r = resolve(&document, at("2026-12-08 06:15"));
        assert_eq!(r.intent, Some(Intent::preset("confort")));
        assert_eq!(r.upcoming[0].start.to_string(), "21:30");
    }

    #[test]
    fn an_empty_week_sends_nothing_and_a_single_block_lasts_all_week() {
        let r = resolve(&document(vec![]), at("2026-12-08 12:00"));
        assert_eq!((r.source, r.intent), (Source::NoBlock, None));

        let mut document = document(vec![]);
        document
            .zones
            .get_mut("climate.salon")
            .unwrap()
            .schedule
            .monday
            .blocks = vec![block("08:00", BlockConfig::temperature(19.0))];
        // Dimanche soir : le bloc du lundi précédent tient toujours.
        let r = resolve(&document, at("2026-12-13 23:00"));
        assert_eq!(r.intent, Some(Intent::temperature(19.0)));
        assert_eq!(r.upcoming.len(), 1);
    }

    #[test]
    fn priorities_follow_the_specification() {
        let mut document = document(vec![block("06:00", BlockConfig::temperature(20.0))]);
        let now = at("2026-12-08 12:00");
        let zone = document.zones.get_mut("climate.salon").unwrap();
        zone.boost = Some(Boost {
            started_at: now,
            until: at("2026-12-08 13:00"),
            intent: Intent::temperature(23.0),
            previous_state: BTreeMap::new(),
        });
        let r = resolve(&document, now);
        assert_eq!(
            (r.source, r.intent.clone()),
            (Source::Boost, Some(Intent::temperature(23.0)))
        );
        // Le bloc courant reste visible sous le forçage.
        assert_eq!(r.block.unwrap().intent, Intent::temperature(20.0));

        let zone = document.zones.get_mut("climate.salon").unwrap();
        zone.pauses.push(PauseReason {
            pause_id: None,
            started_at: now,
            until: None,
            action: PauseAction::TurnOff,
            manual: None,
        });
        let r = resolve(&document, now);
        assert_eq!(
            (r.source, r.intent),
            (Source::ZonePause, Some(Intent::off()))
        );

        document.global.mode = GlobalMode::Paused;
        let r = resolve(&document, now);
        assert_eq!((r.source, r.intent), (Source::GlobalPause, None));
    }

    #[test]
    fn profiles_override_the_default_schedule() {
        let mut document = document(vec![block("06:00", BlockConfig::temperature(20.0))]);
        document.profiles.push(Profile {
            key: "absent".into(),
            name: "Absent".into(),
            icon: None,
            color: None,
            description: None,
            zones: BTreeMap::from([(
                "climate.salon".into(),
                ProfileZone::Schedule {
                    schedule: Week::every_day(&Day {
                        blocks: vec![block("00:00", BlockConfig::temperature(16.0))],
                        link: None,
                    }),
                    day_layout: crate::model::DayLayout::All,
                },
            )]),
        });
        let now = at("2026-12-08 12:00");
        document.global.base_profile_ids = vec!["absent".into()];
        let r = resolve(&document, now);
        assert_eq!(r.intent, Some(Intent::temperature(16.0)));
        assert_eq!(
            r.owner,
            Owner::Base {
                profile: "absent".into(),
                mode: None
            }
        );
        // Exception « par défaut » pour cette pièce.
        document
            .global
            .zone_profile_overrides
            .insert("climate.salon".into(), None);
        let r = resolve(&document, now);
        assert_eq!(r.intent, Some(Intent::temperature(20.0)));
        // Profil en pause.
        document.global.zone_profile_overrides.clear();
        document.profiles[0].zones.insert(
            "climate.salon".into(),
            ProfileZone::Pause {
                action: PauseAction::Keep,
            },
        );
        let r = resolve(&document, now);
        assert_eq!((r.source, r.intent), (Source::ProfilePause, None));
    }

    #[test]
    fn references_and_template_links_are_resolved() {
        let mut document = document(vec![]);
        document.block_presets.push(BlockPreset {
            key: "nuit".into(),
            name: "Nuit".into(),
            config: BlockConfig::preset("eco"),
        });
        let zone = document.zones.get_mut("climate.salon").unwrap();
        zone.schedule.tuesday.link = Some(crate::model::TemplateLink {
            template: "home_day".into(),
            mode: LinkMode::Hours,
            bindings: BTreeMap::from([
                ("home_day_0".into(), BlockConfig::preset("confort")),
                ("home_day_1".into(), BlockConfig::reference("nuit")),
            ]),
        });
        document.validate().unwrap();
        // Mardi 8 décembre 2026.
        let r = resolve(&document, at("2026-12-08 07:30"));
        assert_eq!(r.intent, Some(Intent::preset("confort")));
        let r = resolve(&document, at("2026-12-08 23:30"));
        assert_eq!(r.intent, Some(Intent::preset("eco")));
        // Lien complet : les réglages du modèle.
        let zone = document.zones.get_mut("climate.salon").unwrap();
        zone.schedule.tuesday.link.as_mut().unwrap().mode = LinkMode::Full;
        zone.schedule
            .tuesday
            .link
            .as_mut()
            .unwrap()
            .bindings
            .clear();
        let r = resolve(&document, at("2026-12-08 07:30"));
        assert_eq!(r.intent, Some(Intent::temperature(21.0)));
    }

    #[test]
    fn daylight_saving_changes() {
        let document = document(vec![
            block("02:30", BlockConfig::temperature(18.0)),
            block("03:00", BlockConfig::temperature(19.0)),
        ]);
        let tz = paris();
        let week = match plan(&document, "climate.salon").unwrap() {
            Plan::Week(week) => week,
            Plan::Pause(_) => unreachable!(),
        };
        // Printemps : 2 h 30 n'existe pas, il tombe à 3 h, comme le bloc de
        // 3 h : on garde celui dont l'heure murale est la plus tardive.
        let spring = occurrences("climate.salon", &week, &tz, jiff::civil::date(2026, 3, 29));
        let day: Vec<_> = spring
            .iter()
            .filter(|o| {
                o.when.to_zoned_datetime(tz.clone()).date() == jiff::civil::date(2026, 3, 29)
            })
            .collect();
        assert_eq!(day.len(), 1);
        assert_eq!(day[0].intent, Intent::temperature(19.0));
        // Automne : 2 h 30 arrive deux fois, on prend la première.
        let autumn = occurrences("climate.salon", &week, &tz, jiff::civil::date(2026, 10, 25));
        let first = autumn
            .iter()
            .find(|o| {
                o.when.to_zoned_datetime(tz.clone()).date() == jiff::civil::date(2026, 10, 25)
            })
            .unwrap();
        assert_eq!(first.when.to_string(), "2026-10-25T00:30:00Z");
    }

    #[test]
    fn a_disabled_zone_receives_no_block_but_keeps_its_boost() {
        let mut document = document(vec![block("06:00", BlockConfig::temperature(20.0))]);
        let now = at("2026-12-08 12:00");
        document.zones.get_mut("climate.salon").unwrap().enabled = false;
        let r = resolve(&document, now);
        assert_eq!((r.source, r.intent), (Source::Disabled, None));
        document.zones.get_mut("climate.salon").unwrap().boost = Some(Boost {
            started_at: now,
            until: at("2026-12-08 13:00"),
            intent: Intent::temperature(23.0),
            previous_state: BTreeMap::new(),
        });
        assert_eq!(resolve(&document, now).source, Source::Boost);
    }
}
