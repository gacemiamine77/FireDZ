-- v0.11 : prévisions météorologiques par station, FWI prévu (J+1 à J+3), cartes de danger prévues.
-- Les prévisions ne remplacent jamais les observations : tables séparées, étiquetées « prévision ».

-- Prévisions par station et par échéance.
--   source   : manuel (saisie par wilaya), onm (envoi par clé d'API), open_meteo (source ouverte), api (autre fournisseur par clé)
--   pas_h    : durée (h) couverte par precip_mm, se terminant à valid_at (1 = horaire, 24 = cumul journalier saisi à 12 h)
--   issued_at: date d'émission ; une émission plus récente remplace la précédente pour la même échéance
CREATE TABLE weather_forecasts (
  id             BIGSERIAL PRIMARY KEY,
  station_id     UUID NOT NULL REFERENCES weather_stations(id) ON DELETE CASCADE,
  source         TEXT NOT NULL CHECK (source IN ('manuel', 'onm', 'open_meteo', 'api')),
  issued_at      TIMESTAMPTZ NOT NULL,
  valid_at       TIMESTAMPTZ NOT NULL,
  pas_h          SMALLINT NOT NULL DEFAULT 1 CHECK (pas_h IN (1, 3, 6, 24)),
  temperature_c  NUMERIC,
  humidity_pct   NUMERIC,
  wind_speed_kmh NUMERIC,
  wind_dir_deg   NUMERIC,
  gust_kmh       NUMERIC,
  precip_mm      NUMERIC,
  modele         TEXT,
  quality_flag   TEXT NOT NULL DEFAULT 'ok',
  quality_notes  JSONB,
  entered_by     UUID REFERENCES users(id),
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_demo        BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (station_id, source, valid_at, pas_h)
);
CREATE INDEX weather_forecasts_valid_idx ON weather_forecasts (valid_at);
CREATE INDEX weather_forecasts_station_idx ON weather_forecasts (station_id, valid_at);

-- FWI prévu par station : chaîné à partir des codes du dernier jour OBSERVÉ (base_day).
--   lead_days = valid_day - jour du calcul (0 = aujourd'hui avant l'observation de 12 h, 1 = J+1…)
CREATE TABLE fwi_forecast (
  station_id   UUID NOT NULL REFERENCES weather_stations(id) ON DELETE CASCADE,
  valid_day    DATE NOT NULL,
  base_day     DATE NOT NULL,
  lead_days    SMALLINT NOT NULL,
  source       TEXT NOT NULL,
  issued_at    TIMESTAMPTZ,
  temp_c       NUMERIC, rh_pct NUMERIC, wind_kmh NUMERIC, rain_24h_mm NUMERIC,
  ffmc NUMERIC, dmc NUMERIC, dc NUMERIC, isi NUMERIC, bui NUMERIC, fwi NUMERIC,
  inputs       JSONB,
  computed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_demo      BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (station_id, valid_day)
);

-- Cartes de danger prévues
ALTER TABLE risk_maps DROP CONSTRAINT IF EXISTS risk_maps_kind_check;
ALTER TABLE risk_maps ADD CONSTRAINT risk_maps_kind_check CHECK (kind IN ('danger', 'susceptibilite', 'risque', 'danger_prevu'));
ALTER TABLE risk_maps ADD COLUMN lead_days SMALLINT;
ALTER TABLE risk_maps ADD COLUMN base_date DATE;
