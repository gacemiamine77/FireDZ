-- =====================================================================
-- 006 – Référentiels étendus (IFN, espace aérien, stations) et télémétrie machine
--   * attributs de l'Inventaire forestier national (IFN) sur les massifs / peuplements, mise à jour par code
--   * espace aérien réglementé importable (source, référence AIP)
--   * clés d'API « machine » (stations automatiques, passerelles de drones) : seul le haché est stocké
--   * télémétrie des drones en temps réel, avec ou sans mission
-- =====================================================================

ALTER TABLE forest_massifs
  ADD COLUMN code_ifn           TEXT,
  ADD COLUMN formation          TEXT,      -- futaie, taillis, maquis, reboisement…
  ADD COLUMN recouvrement_pct   NUMERIC,
  ADD COLUMN hauteur_m          NUMERIC,
  ADD COLUMN modele_combustible TEXT,      -- code explicite (A1…A13) s'il est fourni ; sinon déduit de l'essence
  ADD COLUMN annee_inventaire   SMALLINT,
  ADD COLUMN attributs          JSONB,     -- autres champs du fichier source, conservés tels quels
  ADD COLUMN updated_at         TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE UNIQUE INDEX forest_massifs_code_ifn_idx ON forest_massifs (code_ifn) WHERE code_ifn IS NOT NULL;

ALTER TABLE restricted_airspace
  ADD COLUMN reference TEXT,               -- ex. identifiant AIP / NOTAM
  ADD COLUMN plancher_m NUMERIC,
  ADD COLUMN source    TEXT,
  ADD COLUMN import_id INTEGER;

ALTER TABLE weather_stations ADD COLUMN source TEXT, ADD COLUMN import_id INTEGER;

CREATE TABLE api_keys (
  id           SERIAL PRIMARY KEY,
  nom          TEXT NOT NULL,
  prefix       TEXT NOT NULL UNIQUE,        -- 8 premiers caractères, pour identifier la clé sans la révéler
  hash         TEXT NOT NULL,               -- SHA-256 de la clé complète
  scopes       TEXT[] NOT NULL,             -- drone_telemetry, station_observations
  resources    TEXT[],                      -- codes de drones / stations autorisés (NULL = tous)
  created_by   UUID REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  last_ip      TEXT,
  use_count    BIGINT NOT NULL DEFAULT 0,
  revoked_at   TIMESTAMPTZ
);

ALTER TABLE drone_tracks
  ADD COLUMN speed_ms    NUMERIC,
  ADD COLUMN heading_deg NUMERIC,
  ADD COLUMN source      TEXT NOT NULL DEFAULT 'fichier';   -- fichier | telemetrie
CREATE UNIQUE INDEX drone_tracks_drone_ts_idx ON drone_tracks (drone_id, ts) WHERE mission_id IS NULL;
ALTER TABLE drones ADD COLUMN last_telemetry_at TIMESTAMPTZ, ADD COLUMN altitude_m NUMERIC;
