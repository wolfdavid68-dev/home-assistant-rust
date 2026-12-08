//! La prédiction de l'avance (spécification §5.4) : fonctions pures, sans
//! horloge ni appareil.
//!
//! On ne règle aucun paramètre : on garde des échantillons (combien de
//! minutes il a fallu par degré à rattraper) et, à chaque prédiction, on
//! prend un **percentile pondéré** des plus semblables à la situation
//! actuelle (écart, cible, température extérieure), les plus récents
//! pesant plus.

use jiff::Timestamp;
use serde::Serialize;

use super::{Direction, Quality, Sample, ZoneSettings};

/// Complets nécessaires pour quitter le modèle initial.
pub const MIN_COMPLETE_SAMPLES: usize = 5;
/// Invalides gardés par direction.
pub const MAX_INVALID_SAMPLES: usize = 10;
/// Plancher d'un partiel : `startup × (1 + 0,2)`, au moins + 1 min.
pub const PARTIAL_FLOOR_RATIO: f64 = 0.2;
/// Durée minimale d'un complet, en minutes.
pub const MIN_REACH_MINUTES: i64 = 3;
/// Distance sous laquelle un complet postérieur « réfute » un partiel.
const REFUTE_DISTANCE: f64 = 2.0;
/// Complets postérieurs proches qu'il faut pour réfuter un partiel.
const REFUTE_COUNT: usize = 3;

/// Arrondit au multiple de 5 supérieur.
#[must_use]
#[allow(
    clippy::cast_possible_truncation,
    reason = "minutes bornées (au plus 1440 en pratique)"
)]
pub fn ceil5(value: f64) -> i64 {
    ((value / 5.0).ceil() * 5.0) as i64
}

/// Le modèle initial (décision 11, le code de Velair et non sa doc) :
/// `ceil5(max(30, min(max_lead, 30 + fallback × écart)))`. Pour 3 °C et
/// 25 min/°C : 105 min.
#[must_use]
pub fn initial_lead(delta: f64, settings: &ZoneSettings) -> i64 {
    let estimate = 30.0 + settings.fallback_minutes_per_degree * delta;
    ceil5(estimate.min(f64::from(settings.max_lead_minutes)).max(30.0))
}

/// Le contexte d'une prédiction.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Situation {
    pub direction: Direction,
    pub target: f64,
    pub current: f64,
    /// La température extérieure actuelle (si elle est suivie).
    pub outdoor: Option<f64>,
}

impl Situation {
    /// L'écart utile : `cible − cur` en chauffage, `cur − cible` en froid.
    #[must_use]
    pub fn delta(&self) -> f64 {
        match self.direction {
            Direction::Heat => self.target - self.current,
            Direction::Cool => self.current - self.target,
        }
    }
}

/// La distance entre la situation et un échantillon.
#[must_use]
pub fn distance(situation: &Situation, sample: &Sample) -> f64 {
    let mut d =
        (situation.delta() - sample.delta_t).abs() + (situation.target - sample.target_temp).abs();
    if let (Some(now), Some(then)) = (situation.outdoor, sample.outdoor_temp_target) {
        d += (now - then).abs() / 5.0;
    }
    d
}

/// La distance entre deux échantillons (réfutation d'un partiel).
#[must_use]
pub fn sample_distance(a: &Sample, b: &Sample) -> f64 {
    let mut d = (a.delta_t - b.delta_t).abs() + (a.target_temp - b.target_temp).abs();
    if let (Some(x), Some(y)) = (a.outdoor_temp_target, b.outdoor_temp_target) {
        d += (x - y).abs() / 5.0;
    }
    d
}

/// Percentile pondéré : valeurs triées, la première dont le cumul des poids
/// atteint `total × p / 100` ; poids total nul → le maximum.
#[must_use]
pub fn weighted_percentile(values: &[(f64, f64)], percentile: u32) -> Option<f64> {
    let mut sorted: Vec<(f64, f64)> = values.to_vec();
    sorted.sort_by(|a, b| a.0.total_cmp(&b.0));
    let last = sorted.last()?.0;
    let total: f64 = sorted.iter().map(|(_, w)| w.max(0.0)).sum();
    if total <= 0.0 {
        return Some(last);
    }
    let threshold = total * f64::from(percentile) / 100.0;
    let mut cumulative = 0.0;
    for (value, weight) in &sorted {
        cumulative += weight.max(0.0);
        if cumulative + 1e-9 >= threshold {
            return Some(*value);
        }
    }
    Some(last)
}

/// Le percentile de confort, adapté aux 10 dernières observations : plus de
/// 20 % de partiels → au moins 90 ; moins de 10 % → au plus 80.
#[must_use]
pub fn comfort_percentile(
    samples: &[Sample],
    direction: Direction,
    settings: &ZoneSettings,
) -> u32 {
    let base = settings.comfort_percentile;
    if !settings.adaptive_percentile_enabled {
        return base;
    }
    let recent: Vec<Quality> = samples
        .iter()
        .filter(|s| s.mode == direction && s.quality != Quality::Invalid)
        .map(|s| s.quality)
        .collect();
    let recent = &recent[recent.len().saturating_sub(10)..];
    if recent.is_empty() {
        return base;
    }
    #[allow(clippy::cast_precision_loss, reason = "au plus 10 éléments")]
    let rate =
        recent.iter().filter(|q| **q == Quality::Partial).count() as f64 / recent.len() as f64;
    if rate > 0.2 {
        base.max(90)
    } else if rate < 0.1 {
        base.min(80)
    } else {
        base
    }
}

/// Un échantillon peut servir à la prédiction.
#[must_use]
pub fn is_valid(sample: &Sample, direction: Direction, settings: &ZoneSettings) -> bool {
    if sample.mode != direction
        || sample.delta_t <= settings.minimum_delta_temperature
        || sample.startup_minutes <= 0
    {
        return false;
    }
    match sample.quality {
        Quality::Complete => {
            sample.reached
                && sample.minutes_to_reach.is_some_and(|m| {
                    (MIN_REACH_MINUTES..=i64::from(settings.max_lead_minutes)).contains(&m)
                })
        }
        Quality::Partial => !sample.reached,
        Quality::Invalid => false,
    }
}

fn days_between(later: Timestamp, earlier: Timestamp) -> f64 {
    #[allow(clippy::cast_precision_loss, reason = "secondes sur quelques années")]
    let seconds = later.duration_since(earlier).as_secs() as f64;
    (seconds / 86_400.0).max(0.0)
}

/// Le résultat d'une prédiction et son détail (diagnostics de §5.4.11).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Prediction {
    /// L'avance retenue, en minutes ; `None` : pas d'avance.
    pub lead_minutes: Option<i64>,
    /// `initial_model` ou `history`.
    pub source: Option<&'static str>,
    pub direction: Direction,
    pub target_temperature: f64,
    pub current_temperature: f64,
    pub delta_temperature: f64,
    pub complete_sample_count: usize,
    pub partial_sample_count: usize,
    pub invalid_sample_count: usize,
    pub similar_sample_count: usize,
    pub comfort_percentile: u32,
    pub used_outdoor_temperature: bool,
    pub initial_model_lead_minutes: Option<i64>,
    pub complete_rate_minutes_per_degree: Option<f64>,
    pub complete_estimate_minutes: Option<f64>,
    pub partial_floor_minutes: i64,
    pub combined_estimate_minutes: Option<f64>,
    pub rounded_estimate_minutes: Option<i64>,
    pub limited_by_min_start: bool,
    pub limited_by_max_lead: bool,
}

fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

/// Prédit l'avance pour `situation` d'après les échantillons de la zone
/// (toutes directions confondues ; seuls ceux de la direction servent).
#[must_use]
pub fn predict(
    samples: &[Sample],
    situation: &Situation,
    settings: &ZoneSettings,
    now: Timestamp,
) -> Prediction {
    let direction = situation.direction;
    let delta = situation.delta();
    let percentile = comfort_percentile(samples, direction, settings);
    let mut prediction = Prediction {
        lead_minutes: None,
        source: None,
        direction,
        target_temperature: round3(situation.target),
        current_temperature: round3(situation.current),
        delta_temperature: round3(delta),
        complete_sample_count: 0,
        partial_sample_count: 0,
        invalid_sample_count: samples
            .iter()
            .filter(|s| s.mode == direction && s.quality == Quality::Invalid)
            .count(),
        similar_sample_count: 0,
        comfort_percentile: percentile,
        used_outdoor_temperature: false,
        initial_model_lead_minutes: None,
        complete_rate_minutes_per_degree: None,
        complete_estimate_minutes: None,
        partial_floor_minutes: 0,
        combined_estimate_minutes: None,
        rounded_estimate_minutes: None,
        limited_by_min_start: false,
        limited_by_max_lead: false,
    };
    if delta <= settings.minimum_delta_temperature {
        return prediction;
    }
    let valid: Vec<&Sample> = samples
        .iter()
        .filter(|s| is_valid(s, direction, settings))
        .collect();
    // Température extérieure : seulement si au moins 5 complets en ont une.
    let mut candidates = valid.clone();
    if situation.outdoor.is_some() {
        let with_outdoor: Vec<&Sample> = valid
            .iter()
            .copied()
            .filter(|s| s.outdoor_temp_target.is_some())
            .collect();
        let complete = with_outdoor
            .iter()
            .filter(|s| s.quality == Quality::Complete)
            .count();
        if complete >= MIN_COMPLETE_SAMPLES {
            candidates = with_outdoor;
            prediction.used_outdoor_temperature = true;
        }
    }
    let context = Situation {
        outdoor: situation
            .outdoor
            .filter(|_| prediction.used_outdoor_temperature),
        ..*situation
    };
    candidates.sort_by(|a, b| distance(&context, a).total_cmp(&distance(&context, b)));
    candidates.truncate(settings.similar_sample_count as usize);
    let complete: Vec<&Sample> = candidates
        .iter()
        .copied()
        .filter(|s| s.quality == Quality::Complete)
        .collect();
    let partial: Vec<&Sample> = candidates
        .iter()
        .copied()
        .filter(|s| s.quality == Quality::Partial)
        .collect();
    prediction.similar_sample_count = candidates.len();
    prediction.complete_sample_count = complete.len();
    prediction.partial_sample_count = partial.len();
    let initial = initial_lead(delta, settings);
    prediction.initial_model_lead_minutes = Some(initial);

    let (estimate, source) = if complete.len() >= MIN_COMPLETE_SAMPLES {
        let newest = complete.iter().map(|s| s.created_at).max().unwrap_or(now);
        let reference = now.min(newest);
        let decay = f64::from(settings.recency_decay_days);
        let values: Vec<(f64, f64)> = complete
            .iter()
            .map(|s| {
                #[allow(clippy::cast_precision_loss, reason = "minutes")]
                let rate = s.minutes_to_reach.unwrap_or(0) as f64 / s.delta_t;
                let weight = (-days_between(reference, s.created_at) / decay).exp()
                    * (-distance(&context, s).max(0.0)).exp();
                (rate, weight)
            })
            .collect();
        let rate = weighted_percentile(&values, percentile).unwrap_or(0.0);
        prediction.complete_rate_minutes_per_degree = Some(round3(rate));
        (rate * delta, "history")
    } else {
        #[allow(clippy::cast_precision_loss, reason = "minutes")]
        let initial = initial as f64;
        (initial, "initial_model")
    };
    prediction.complete_estimate_minutes = Some(round3(estimate));

    // Plancher des partiels encore crédibles.
    let floor = partial
        .iter()
        .filter(|p| {
            days_between(now, p.created_at) <= f64::from(settings.partial_expiry_days)
                && valid
                    .iter()
                    .filter(|o| {
                        o.quality == Quality::Complete
                            && o.reached
                            && o.created_at > p.created_at
                            && sample_distance(p, o) < REFUTE_DISTANCE
                    })
                    .count()
                    < REFUTE_COUNT
        })
        .map(|p| {
            #[allow(
                clippy::cast_possible_truncation,
                clippy::cast_precision_loss,
                reason = "minutes"
            )]
            let increment = ((p.startup_minutes as f64 * PARTIAL_FLOOR_RATIO).ceil() as i64).max(1);
            p.startup_minutes + increment
        })
        .max()
        .unwrap_or(0);
    prediction.partial_floor_minutes = floor;
    #[allow(clippy::cast_precision_loss, reason = "minutes")]
    let combined = estimate.max(floor as f64);
    prediction.combined_estimate_minutes = Some(round3(combined));
    let rounded = ceil5(combined);
    prediction.rounded_estimate_minutes = Some(rounded);
    let min_start = i64::from(settings.min_start_minutes);
    let max_lead = i64::from(settings.max_lead_minutes);
    prediction.limited_by_min_start = rounded < min_start;
    prediction.limited_by_max_lead = rounded > max_lead;
    let final_lead = if prediction.limited_by_min_start {
        0
    } else {
        rounded.min(max_lead).max(min_start)
    };
    if final_lead > 0 {
        prediction.lead_minutes = Some(final_lead);
        prediction.source = Some(source);
    }
    prediction
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(minutes: i64) -> Timestamp {
        Timestamp::from_second(1_800_000_000 + minutes * 60).unwrap_or(Timestamp::UNIX_EPOCH)
    }

    fn sample(delta: f64, minutes: Option<i64>, startup: i64, created: i64) -> Sample {
        Sample {
            mode: Direction::Heat,
            created_at: at(created),
            scheduled_time: at(created),
            start_time: at(created - startup),
            startup_minutes: startup,
            target_temp: 20.0,
            initial_temp: 20.0 - delta,
            observed_temp: Some(20.0),
            delta_t: delta,
            outdoor_temp_start: None,
            outdoor_temp_target: None,
            temperature_source: "climate".into(),
            temperature_source_entity_id: "climate.salon".into(),
            reached: minutes.is_some(),
            minutes_to_reach: minutes,
            quality: if minutes.is_some() {
                Quality::Complete
            } else {
                Quality::Partial
            },
            invalid_reason: None,
        }
    }

    fn situation(delta: f64) -> Situation {
        Situation {
            direction: Direction::Heat,
            target: 20.0,
            current: 20.0 - delta,
            outdoor: None,
        }
    }

    #[test]
    fn the_initial_model_follows_the_code_of_velair() {
        let settings = ZoneSettings::default();
        assert_eq!(initial_lead(3.0, &settings), 105);
        assert_eq!(initial_lead(0.1, &settings), 35);
        assert_eq!(initial_lead(0.0, &settings), 30);
        let p = predict(&[], &situation(3.0), &settings, at(0));
        assert_eq!(p.lead_minutes, Some(105));
        assert_eq!(p.source, Some("initial_model"));
    }

    #[test]
    fn a_small_gap_needs_no_lead() {
        let p = predict(&[], &situation(0.2), &ZoneSettings::default(), at(0));
        assert_eq!(p.lead_minutes, None);
    }

    #[test]
    fn below_min_start_there_is_no_lead_at_all() {
        let settings = ZoneSettings {
            min_start_minutes: 120,
            ..ZoneSettings::default()
        };
        let p = predict(&[], &situation(1.0), &settings, at(0));
        assert!(p.limited_by_min_start);
        assert_eq!(p.lead_minutes, None);
    }

    #[test]
    fn the_max_lead_caps_the_estimate() {
        let settings = ZoneSettings {
            max_lead_minutes: 60,
            ..ZoneSettings::default()
        };
        let p = predict(&[], &situation(5.0), &settings, at(0));
        assert_eq!(p.lead_minutes, Some(60));
    }

    #[test]
    fn weighted_percentile_takes_the_first_value_over_the_threshold() {
        let values = [(10.0, 1.0), (30.0, 1.0), (20.0, 1.0), (40.0, 1.0)];
        assert_eq!(weighted_percentile(&values, 50), Some(20.0));
        assert_eq!(weighted_percentile(&values, 80), Some(40.0));
        assert_eq!(weighted_percentile(&values, 75), Some(30.0));
        // Un poids lourd tire le percentile.
        let values = [(10.0, 10.0), (40.0, 1.0)];
        assert_eq!(weighted_percentile(&values, 80), Some(10.0));
        // Poids nuls : le maximum.
        assert_eq!(
            weighted_percentile(&[(1.0, 0.0), (5.0, 0.0)], 50),
            Some(5.0)
        );
        assert_eq!(weighted_percentile(&[], 50), None);
    }

    #[test]
    fn history_replaces_the_initial_model_after_five_complete_samples() {
        // Cinq complets à 20 min/°C pour 2 °C (40 min).
        let samples: Vec<Sample> = (0..5)
            .map(|i| sample(2.0, Some(40), 60, i * 1440))
            .collect();
        let settings = ZoneSettings::default();
        let p = predict(&samples[..4], &situation(2.0), &settings, at(10_000));
        assert_eq!(p.source, Some("initial_model"));
        assert_eq!(p.lead_minutes, Some(80));
        let p = predict(&samples, &situation(2.0), &settings, at(10_000));
        assert_eq!(p.source, Some("history"));
        assert_eq!(p.complete_rate_minutes_per_degree, Some(20.0));
        // 20 × 3 = 60 → 60.
        let p = predict(&samples, &situation(3.0), &settings, at(10_000));
        assert_eq!(p.lead_minutes, Some(60));
    }

    #[test]
    fn a_recent_partial_raises_the_floor_until_refuted() {
        let mut samples: Vec<Sample> = (0..5)
            .map(|i| sample(2.0, Some(40), 60, i * 1440))
            .collect();
        // Un partiel récent : parti 90 min avant, pas atteint → plancher 108.
        samples.push(sample(2.0, None, 90, 8000));
        let settings = ZoneSettings::default();
        let p = predict(&samples, &situation(2.0), &settings, at(8100));
        assert_eq!(p.partial_floor_minutes, 108);
        assert_eq!(p.lead_minutes, Some(110));
        // Trois complets plus récents et proches le réfutent.
        for i in 0..3 {
            samples.push(sample(2.0, Some(40), 60, 8200 + i));
        }
        let p = predict(&samples, &situation(2.0), &settings, at(8300));
        assert_eq!(p.partial_floor_minutes, 0);
        assert_eq!(p.lead_minutes, Some(40));
    }

    #[test]
    fn many_partials_raise_the_comfort_percentile() {
        let settings = ZoneSettings::default();
        let mut samples: Vec<Sample> = (0..7).map(|i| sample(2.0, Some(40), 60, i)).collect();
        assert_eq!(comfort_percentile(&samples, Direction::Heat, &settings), 80);
        for i in 0..3 {
            samples.push(sample(2.0, None, 60, 100 + i));
        }
        assert_eq!(comfort_percentile(&samples, Direction::Heat, &settings), 90);
    }

    #[test]
    fn outdoor_temperature_is_used_only_with_enough_samples() {
        let mut samples: Vec<Sample> = (0..5).map(|i| sample(2.0, Some(40), 60, i)).collect();
        let mut s = situation(2.0);
        s.outdoor = Some(5.0);
        let settings = ZoneSettings::default();
        assert!(!predict(&samples, &s, &settings, at(100)).used_outdoor_temperature);
        for sample in &mut samples {
            sample.outdoor_temp_target = Some(4.0);
        }
        assert!(predict(&samples, &s, &settings, at(100)).used_outdoor_temperature);
    }
}
