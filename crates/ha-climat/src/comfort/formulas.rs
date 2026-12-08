//! Formules du confort (spécification §8.2) : fonctions pures, calcul en °C.
//!
//! **Une seule formule de Magnus** pour toute la physique du module
//! (spécification §11.17 : Velair en mélangeait deux, `6.1094` et `6.11`) :
//! `Es(T) = 6,1094 · exp(A·T / (B+T))` hPa, avec A = 17,625 et B = 243,04.
//! L'Humidex s'en sert aussi : la pression de vapeur est `Es(Td)`, la
//! pression de saturation au point de rosée.

/// Constante de Magnus (Alduchov et Eskridge, 1996).
const A: f64 = 17.625;
/// Constante de Magnus, en °C.
const B: f64 = 243.04;
/// Pression de saturation à 0 °C, en hPa.
const ES0: f64 = 6.1094;
/// Marge de comparaison des positions de l'Humidex.
const EPSILON: f64 = 1e-6;

/// Arrondi à 3 décimales (précision des résultats publiés).
#[must_use]
pub fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

/// Arrondi à 2 décimales.
#[must_use]
pub fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn valid_temperature(t: f64) -> bool {
    t.is_finite() && t > -100.0 && t < 100.0
}

fn valid_inputs(t: f64, rh: f64) -> bool {
    valid_temperature(t) && rh.is_finite() && rh > 0.0 && rh <= 100.0
}

fn finite(value: f64) -> Option<f64> {
    value.is_finite().then(|| round3(value))
}

/// Pression de vapeur saturante, en hPa.
#[must_use]
pub fn saturation_pressure(t: f64) -> Option<f64> {
    valid_temperature(t).then(|| ES0 * (A * t / (B + t)).exp())
}

/// Point de rosée, en °C (`None` hors du domaine de validité).
#[must_use]
pub fn dew_point(t: f64, rh: f64) -> Option<f64> {
    if !valid_inputs(t, rh) {
        return None;
    }
    let gamma = (rh / 100.0).ln() + A * t / (B + t);
    let denominator = A - gamma;
    if denominator == 0.0 {
        return None;
    }
    finite(B * gamma / denominator)
}

/// Humidité absolue, en g/m³.
#[must_use]
pub fn absolute_humidity(t: f64, rh: f64) -> Option<f64> {
    if !valid_inputs(t, rh) {
        return None;
    }
    let vapour = rh / 100.0 * saturation_pressure(t)?;
    finite(216.7 * vapour / (t + 273.15))
}

/// Humidité relative (%) qu'aurait, à `t` °C, de l'air contenant `ah` g/m³.
/// `None` au-delà de 100 % (air plus humide que la saturation).
#[must_use]
pub fn humidity_from_absolute(t: f64, ah: f64) -> Option<f64> {
    if !valid_temperature(t) || !ah.is_finite() || ah < 0.0 {
        return None;
    }
    let saturation = saturation_pressure(t)?;
    if saturation <= 0.0 {
        return None;
    }
    let vapour = ah * (t + 273.15) / 216.7;
    let rh = 100.0 * vapour / saturation;
    (rh.is_finite() && rh <= 100.0).then(|| round3(rh))
}

/// Humidex (formule d'Environnement Canada), sans unité.
#[must_use]
pub fn humidex(t: f64, rh: f64) -> Option<f64> {
    let td = dew_point(t, rh)?;
    let e = saturation_pressure(td)?;
    finite(t + 0.5555 * (e - 10.0))
}

/// Position d'une valeur par rapport à `[min, max]` (bornes incluses, marge
/// de 1e-6).
#[must_use]
pub fn position(value: f64, min: f64, max: f64) -> Position {
    if value < min - EPSILON {
        Position::Below
    } else if value > max + EPSILON {
        Position::Above
    } else {
        Position::Within
    }
}

/// Où une mesure se place dans sa plage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Position {
    Below,
    Within,
    Above,
}

impl Position {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Below => "below",
            Self::Within => "within",
            Self::Above => "above",
        }
    }
}

/// Distance à une plage (0 dedans).
#[must_use]
pub fn range_distance(value: f64, min: f64, max: f64) -> f64 {
    if value < min {
        min - value
    } else if value > max {
        value - max
    } else {
        0.0
    }
}

/// °F → °C.
#[must_use]
pub fn fahrenheit_to_celsius(value: f64) -> f64 {
    (value - 32.0) * 5.0 / 9.0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn near(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-3, "{a} ≠ {b}");
    }

    /// Valeurs de référence calculées à part avec les mêmes constantes ; les
    /// ordres de grandeur recoupent les tables usuelles (rosée 20 °C / 50 % :
    /// 9,3 °C ; 8,6 g/m³ ; Humidex 30 °C / 70 % : 41).
    #[test]
    fn reference_values() {
        near(saturation_pressure(20.0).unwrap(), 23.334);
        near(dew_point(20.0, 50.0).unwrap(), 9.261);
        near(dew_point(21.0, 60.0).unwrap(), 12.94);
        near(dew_point(0.0, 100.0).unwrap(), 0.0);
        near(absolute_humidity(20.0, 50.0).unwrap(), 8.625);
        near(absolute_humidity(30.0, 70.0).unwrap(), 21.199);
        near(humidex(30.0, 70.0).unwrap(), 40.919);
        near(humidex(20.0, 50.0).unwrap(), 20.926);
    }

    #[test]
    fn the_inverse_returns_the_relative_humidity() {
        let ah = absolute_humidity(20.0, 50.0).unwrap();
        // L'humidité absolue est arrondie à 3 décimales : 50 % à 0,01 près.
        assert!((humidity_from_absolute(20.0, ah).unwrap() - 50.0).abs() < 0.01);
        // Même air réchauffé de 10 °C : bien plus sec.
        let warmer = humidity_from_absolute(30.0, ah).unwrap();
        assert!(warmer < 30.0 && warmer > 25.0, "{warmer}");
        // Plus que la saturation : pas de résultat.
        assert_eq!(humidity_from_absolute(0.0, 20.0), None);
    }

    #[test]
    fn outside_the_validity_domain_there_is_no_result() {
        assert_eq!(dew_point(20.0, 0.0), None);
        assert_eq!(dew_point(20.0, 101.0), None);
        assert_eq!(dew_point(100.0, 50.0), None);
        assert_eq!(dew_point(-100.0, 50.0), None);
        assert_eq!(absolute_humidity(f64::NAN, 50.0), None);
        assert_eq!(humidex(20.0, -3.0), None);
    }

    #[test]
    fn positions_include_the_bounds() {
        assert_eq!(position(20.0, 20.0, 24.0), Position::Within);
        assert_eq!(position(24.0, 20.0, 24.0), Position::Within);
        assert_eq!(position(19.99, 20.0, 24.0), Position::Below);
        assert_eq!(position(24.01, 20.0, 24.0), Position::Above);
        near(range_distance(18.0, 20.0, 24.0), 2.0);
        near(range_distance(22.0, 20.0, 24.0), 0.0);
    }
}
