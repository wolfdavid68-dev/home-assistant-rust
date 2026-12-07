-- Le planning du chauffage (crate ha-climat) : un seul document JSON
-- (zones, plannings, profils, modes, forçages, réglages). `revision`
-- est la révision de la configuration (verrou optimiste) : elle ne change
-- qu'à l'édition, pas quand un coup de chaud ou une pause est enregistré.
CREATE TABLE climat (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    document   TEXT    NOT NULL,
    revision   INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,                       -- microsecondes depuis 1970 (UTC)
    updated_by TEXT    NOT NULL
) STRICT;
