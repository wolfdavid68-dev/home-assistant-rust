//! L'heure du planning : jours de la semaine, heures « HH:MM », instants
//! enregistrés et changements d'heure.

use std::fmt;
use std::str::FromStr;

use jiff::Timestamp;
use jiff::civil::{Date, DateTime, Weekday};
use jiff::tz::{AmbiguousOffset, TimeZone};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// Les sept jours, du lundi au dimanche, dans l'ordre du stockage.
pub const WEEKDAYS: [Weekday; 7] = [
    Weekday::Monday,
    Weekday::Tuesday,
    Weekday::Wednesday,
    Weekday::Thursday,
    Weekday::Friday,
    Weekday::Saturday,
    Weekday::Sunday,
];

/// Le nom d'un jour dans le document et les services (`monday`…`sunday`).
#[must_use]
pub fn weekday_key(day: Weekday) -> &'static str {
    match day {
        Weekday::Monday => "monday",
        Weekday::Tuesday => "tuesday",
        Weekday::Wednesday => "wednesday",
        Weekday::Thursday => "thursday",
        Weekday::Friday => "friday",
        Weekday::Saturday => "saturday",
        Weekday::Sunday => "sunday",
    }
}

/// Le jour d'après son nom (`monday`…`sunday`).
#[must_use]
pub fn parse_weekday(name: &str) -> Option<Weekday> {
    WEEKDAYS.into_iter().find(|day| weekday_key(*day) == name)
}

/// La place d'un jour dans la semaine du stockage (lundi = 0).
#[must_use]
pub fn weekday_index(day: Weekday) -> usize {
    usize::from(day.to_monday_zero_offset().unsigned_abs())
}

/// Une heure de début de bloc, à la minute : `"06:15"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Hm {
    pub hour: u8,
    pub minute: u8,
}

impl Hm {
    /// `None` si l'heure ou la minute est hors limites.
    #[must_use]
    pub fn new(hour: u8, minute: u8) -> Option<Self> {
        (hour < 24 && minute < 60).then_some(Self { hour, minute })
    }

    /// Minutes depuis minuit.
    #[must_use]
    pub fn minutes(self) -> u16 {
        u16::from(self.hour) * 60 + u16::from(self.minute)
    }

    /// L'heure murale de ce jour-là.
    #[must_use]
    pub fn on(self, date: Date) -> DateTime {
        date.at(
            i8::try_from(self.hour).unwrap_or(0),
            i8::try_from(self.minute).unwrap_or(0),
            0,
            0,
        )
    }
}

impl fmt::Display for Hm {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:02}:{:02}", self.hour, self.minute)
    }
}

impl FromStr for Hm {
    type Err = String;

    /// `"6:15"` et `"06:15"` sont acceptés ; le stockage écrit toujours deux
    /// chiffres.
    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let error = || format!("heure invalide « {text} » (attendu HH:MM)");
        let (hour, minute) = text.split_once(':').ok_or_else(error)?;
        if hour.is_empty() || hour.len() > 2 || minute.len() != 2 {
            return Err(error());
        }
        let hour: u8 = hour.parse().map_err(|_| error())?;
        let minute: u8 = minute.parse().map_err(|_| error())?;
        Self::new(hour, minute).ok_or_else(error)
    }
}

impl Serialize for Hm {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Hm {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        text.parse().map_err(serde::de::Error::custom)
    }
}

/// Instant d'une heure murale dans le fuseau, avec les règles des
/// changements d'heure :
///
/// - heure sautée au printemps : la première minute valide qui suit (au
///   plus 180 minutes plus loin) ;
/// - heure répétée à l'automne : la première des deux.
#[must_use]
pub fn local_instant(tz: &TimeZone, wall: DateTime) -> Option<Timestamp> {
    let mut wall = wall;
    for _ in 0..=180 {
        let ambiguous = tz.to_ambiguous_timestamp(wall);
        match ambiguous.offset() {
            AmbiguousOffset::Unambiguous { .. } | AmbiguousOffset::Fold { .. } => {
                return ambiguous.earlier().ok();
            }
            AmbiguousOffset::Gap { .. } => {
                wall = wall.checked_add(jiff::SignedDuration::from_mins(1)).ok()?;
            }
        }
    }
    None
}

/// Les instants enregistrés : texte RFC 3339 (`2026-12-07T05:15:00Z`).
pub mod ts {
    use jiff::Timestamp;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(value: &Timestamp, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(value)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Timestamp, D::Error> {
        let text = String::deserialize(deserializer)?;
        text.parse().map_err(serde::de::Error::custom)
    }

    /// La même chose pour un instant facultatif (`null` ou absent).
    pub mod option {
        use jiff::Timestamp;
        use serde::{Deserialize, Deserializer, Serializer};

        #[allow(clippy::ref_option, reason = "signature imposée par `#[serde(with)]`")]
        pub fn serialize<S: Serializer>(
            value: &Option<Timestamp>,
            serializer: S,
        ) -> Result<S::Ok, S::Error> {
            match value {
                Some(value) => serializer.collect_str(value),
                None => serializer.serialize_none(),
            }
        }

        pub fn deserialize<'de, D: Deserializer<'de>>(
            deserializer: D,
        ) -> Result<Option<Timestamp>, D::Error> {
            let text = Option::<String>::deserialize(deserializer)?;
            text.map(|text| text.parse().map_err(serde::de::Error::custom))
                .transpose()
        }
    }
}

/// Un instant en texte, pour les attributs et les événements.
#[must_use]
pub fn iso(value: Timestamp) -> String {
    value.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paris() -> TimeZone {
        TimeZone::posix("CET-1CEST,M3.5.0,M10.5.0/3").unwrap()
    }

    #[test]
    fn hours_are_parsed_and_written_on_two_digits() {
        assert_eq!("6:15".parse::<Hm>().unwrap().to_string(), "06:15");
        assert_eq!("23:59".parse::<Hm>().unwrap().minutes(), 1439);
        for bad in ["24:00", "12:60", "12", "12:5", "ab:cd", "", "123:00"] {
            assert!(bad.parse::<Hm>().is_err(), "{bad}");
        }
    }

    #[test]
    fn weekdays_round_trip() {
        for day in WEEKDAYS {
            assert_eq!(parse_weekday(weekday_key(day)), Some(day));
        }
        assert_eq!(weekday_index(Weekday::Monday), 0);
        assert_eq!(weekday_index(Weekday::Sunday), 6);
        assert_eq!(parse_weekday("lundi"), None);
    }

    #[test]
    fn skipped_hour_moves_to_the_first_valid_minute() {
        // 29 mars 2026 : 2 h → 3 h.
        let wall = jiff::civil::date(2026, 3, 29).at(2, 30, 0, 0);
        let instant = local_instant(&paris(), wall).unwrap();
        let local = instant.to_zoned_datetime(paris());
        assert_eq!((local.hour(), local.minute()), (3, 0));
    }

    #[test]
    fn repeated_hour_takes_the_first() {
        // 25 octobre 2026 : 3 h → 2 h ; 2 h 30 existe deux fois.
        let wall = jiff::civil::date(2026, 10, 25).at(2, 30, 0, 0);
        let instant = local_instant(&paris(), wall).unwrap();
        assert_eq!(instant.to_string(), "2026-10-25T00:30:00Z");
    }
}
