-- =====================================================================
-- 002 – Base historique enrichie, FWI, cartes de danger / susceptibilité / risque,
-- modèles ML, simulations de propagation, consignes publiques, mobile, drones.
-- =====================================================================

-- ---------- Base historique ----------
ALTER TABLE fires
  ADD COLUMN external_ref    TEXT,
  ADD COLUMN import_id       INTEGER,
  ADD COLUMN confirmation_status TEXT NOT NULL DEFAULT 'confirme'
             CHECK (confirmation_status IN ('confirme','presume','non_confirme')),
  ADD COLUMN declared_area_ha NUMERIC,           -- superficie déclarée (ex. bilan DGF)
  ADD COLUMN damages         JSONB,              -- superficie forestière, végétation touchée, infrastructures, habitat, dégâts
  ADD COLUMN quality_flags   JSONB,
  ADD COLUMN version         INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN updated_at      TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE UNIQUE INDEX fires_external_ref_uq ON fires (external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX fires_detected_idx ON fires (first_detected_at);

CREATE TABLE historical_imports (
  id          SERIAL PRIMARY KEY,
  filename    TEXT NOT NULL,
  format      TEXT NOT NULL,
  dry_run     BOOLEAN NOT NULL,
  report      JSONB NOT NULL,
  user_id     UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE fires ADD CONSTRAINT fires_import_fk FOREIGN KEY (import_id) REFERENCES historical_imports(id);

CREATE TABLE fire_history (
  id         BIGSERIAL PRIMARY KEY,
  fire_id    UUID NOT NULL REFERENCES fires(id) ON DELETE CASCADE,
  version    INTEGER NOT NULL,
  user_id    UUID REFERENCES users(id),
  changes    JSONB NOT NULL,      -- { champ: { avant, apres } }
  comment    TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- Indice forêt-météo (FWI canadien, Van Wagner 1987) ----------
CREATE TABLE fwi_daily (
  id          BIGSERIAL PRIMARY KEY,
  station_id  UUID NOT NULL REFERENCES weather_stations(id) ON DELETE CASCADE,
  day         DATE NOT NULL,
  temp_c      NUMERIC, rh_pct NUMERIC, wind_kmh NUMERIC, rain_24h_mm NUMERIC,
  ffmc NUMERIC, dmc NUMERIC, dc NUMERIC, isi NUMERIC, bui NUMERIC, fwi NUMERIC,
  startup     BOOLEAN NOT NULL DEFAULT false,   -- codes initialisés par défaut (pas de veille)
  obs_time    TIMESTAMPTZ,                      -- observation de mi-journée utilisée
  inputs      JSONB,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_demo     BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (station_id, day)
);

-- ---------- Cartes (grilles régulières WGS84) ----------
CREATE TABLE ml_models (
  id           SERIAL PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('susceptibilite')),
  algorithm    TEXT NOT NULL,          -- logreg, random_forest, xgboost, lightgbm
  version      TEXT NOT NULL,
  trained_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  features     TEXT[] NOT NULL,
  missing_features TEXT[] NOT NULL DEFAULT '{}',
  metrics      JSONB NOT NULL,         -- validation spatiale + temporelle
  importance   JSONB,                  -- SHAP / coefficients
  params       JSONB,
  artifact     TEXT,                   -- chemin du modèle exporté (joblib)
  training_summary JSONB,
  active       BOOLEAN NOT NULL DEFAULT false,
  trained_by   UUID REFERENCES users(id),
  is_demo      BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE risk_maps (
  id           SERIAL PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('danger','susceptibilite','risque')),
  valid_date   DATE NOT NULL,
  valid_from   TIMESTAMPTZ,
  valid_to     TIMESTAMPTZ,
  grid         JSONB NOT NULL,         -- { west, south, step, ncols, nrows }
  "values"     REAL[] NOT NULL,        -- ligne par ligne depuis le nord-ouest ; NULL = hors masque
  classes      JSONB NOT NULL,         -- { breaks: [...], labels: [...], method, calibrated:false }
  metadata     JSONB NOT NULL,         -- sources, méthode, hypothèses, résolution, limites
  model_id     INTEGER REFERENCES ml_models(id),
  inputs_ref   JSONB,                  -- cartes sources (risque = f(danger, susceptibilité))
  created_by   UUID REFERENCES users(id),
  is_demo      BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX risk_maps_kind_date_idx ON risk_maps (kind, valid_date DESC, id DESC);

-- ---------- Simulations de propagation ----------
CREATE TABLE simulations (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fire_id        UUID REFERENCES fires(id) ON DELETE CASCADE,
  comparison_id  UUID,                 -- simulations lancées ensemble pour comparaison
  model_id       TEXT NOT NULL,
  model_version  TEXT,
  model_family   TEXT,
  status         TEXT NOT NULL DEFAULT 'en_cours' CHECK (status IN ('en_cours','terminee','echec')),
  start_time     TIMESTAMPTZ NOT NULL,
  horizons_min   INTEGER[] NOT NULL,
  ensemble_members INTEGER NOT NULL DEFAULT 1,
  params         JSONB NOT NULL,
  inputs_summary JSONB NOT NULL,       -- données sources utilisées
  assumptions    JSONB NOT NULL,       -- hypothèses EXPLICITES (valeurs non mesurées)
  warnings       JSONB,
  results        JSONB,                -- vitesses, directions, intensités, incertitudes par horizon
  metrics        JSONB,                -- comparaison avec observations (backtest)
  error          TEXT,
  runtime_ms     INTEGER,
  trigger        TEXT NOT NULL DEFAULT 'manuel',   -- manuel | automatique
  created_by     UUID REFERENCES users(id),
  is_demo        BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ
);
CREATE INDEX simulations_fire_idx ON simulations (fire_id, created_at DESC);

-- Périmètres SIMULÉS : table distincte des périmètres observés.
CREATE TABLE simulated_perimeters (
  id             BIGSERIAL PRIMARY KEY,
  simulation_id  UUID NOT NULL REFERENCES simulations(id) ON DELETE CASCADE,
  horizon_min    INTEGER NOT NULL,
  valid_at       TIMESTAMPTZ NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('prevu','enveloppe')),  -- prévu (scénario de base) / enveloppe d'ensemble
  probability    NUMERIC,              -- seuil de fréquence d'atteinte pour les enveloppes (0..1)
  geom           geometry(MultiPolygon,4326) NOT NULL,
  area_ha        NUMERIC GENERATED ALWAYS AS (ST_Area(geom::geography) / 10000.0) STORED
);
CREATE INDEX simulated_perimeters_geom_idx ON simulated_perimeters USING gist (geom);

-- ---------- Notifications et consignes publiques (double validation) ----------
ALTER TABLE notifications
  ADD COLUMN audience    TEXT NOT NULL DEFAULT 'personnel' CHECK (audience IN ('personnel','public')),
  ADD COLUMN status      TEXT NOT NULL DEFAULT 'publiee' CHECK (status IN ('brouillon','attente_validation','publiee','rejetee','retiree')),
  ADD COLUMN zone        geometry(MultiPolygon,4326),
  ADD COLUMN commune     TEXT,
  ADD COLUMN source      TEXT,
  ADD COLUMN created_by  UUID REFERENCES users(id),
  ADD COLUMN approved_by UUID REFERENCES users(id),
  ADD COLUMN approved_at TIMESTAMPTZ,
  ADD COLUMN rejection_reason TEXT,
  ADD COLUMN body_ar     TEXT,
  ADD COLUMN title_ar    TEXT;
CREATE INDEX notifications_public_idx ON notifications (audience, status, created_at DESC);

CREATE TABLE push_tokens (
  id          BIGSERIAL PRIMARY KEY,
  token       TEXT NOT NULL UNIQUE,
  platform    TEXT NOT NULL,
  profile     TEXT NOT NULL,             -- citizen, forest-agent, lookout, drone-operator, management
  user_id     UUID REFERENCES users(id) ON DELETE CASCADE,
  wilaya_code SMALLINT REFERENCES wilayas(code),
  commune     TEXT,
  lang        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- Mobile : synchronisation différée ----------
ALTER TABLE public_reports ADD COLUMN client_uuid UUID UNIQUE, ADD COLUMN video_path TEXT,
                           ADD COLUMN transmitted_at TIMESTAMPTZ;
CREATE TABLE mobile_sync_log (
  id         BIGSERIAL PRIMARY KEY,
  user_id    UUID REFERENCES users(id),
  device_id  TEXT,
  profile    TEXT,
  items      INTEGER NOT NULL,
  accepted   INTEGER NOT NULL,
  duplicates INTEGER NOT NULL,
  rejected   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE media_files (
  id          BIGSERIAL PRIMARY KEY,
  owner_type  TEXT NOT NULL CHECK (owner_type IN ('alert','mission','fire','observation')),
  owner_id    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('photo','video','thermique')),
  path        TEXT NOT NULL,
  mime        TEXT,
  geom        geometry(Point,4326),
  taken_at    TIMESTAMPTZ,
  uploaded_by UUID REFERENCES users(id),
  client_uuid UUID UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX media_owner_idx ON media_files (owner_type, owner_id);

-- ---------- Drones : trajectoires de mission ----------
CREATE TABLE drone_tracks (
  id         BIGSERIAL PRIMARY KEY,
  mission_id UUID REFERENCES verification_missions(id) ON DELETE CASCADE,
  drone_id   UUID REFERENCES drones(id),
  ts         TIMESTAMPTZ NOT NULL,
  geom       geometry(Point,4326) NOT NULL,
  alt_m      NUMERIC,
  battery_pct NUMERIC,
  UNIQUE (mission_id, ts)
);
ALTER TABLE verification_missions ADD COLUMN assigned_to UUID REFERENCES users(id);
