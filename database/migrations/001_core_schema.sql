-- =====================================================================
-- 001 – Schéma de base : référentiels, utilisateurs, moyens de surveillance,
-- observations, alertes, missions, incendies, notifications, audit.
-- Toutes les géométries sont en WGS84 (EPSG:4326). Les calculs métriques
-- (distances, surfaces) utilisent le type geography.
-- =====================================================================
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------- Types énumérés ----------
CREATE TYPE alert_status AS ENUM ('nouvelle','attente_verification','en_verification','confirmee',
  'non_confirmee','faux_signalement','incendie_actif','incendie_maitrise','cloturee');
CREATE TYPE source_type AS ENUM ('satellite_viirs','satellite_modis','satellite_autre','camera_thermique',
  'camera_visible','drone','vigie','station','citoyen','ia','agent_forestier');
CREATE TYPE priority_level AS ENUM ('basse','moyenne','haute','critique');
CREATE TYPE mission_status AS ENUM ('proposee','validee','en_cours','terminee','annulee','rejetee');
CREATE TYPE resource_status AS ENUM ('operationnel','disponible','en_mission','maintenance','hors_service','hors_ligne');
CREATE TYPE station_type AS ENUM ('onm_fixe','mobile','locale');
CREATE TYPE user_role AS ENUM ('admin_national','responsable_wilaya','operateur_centre','agent_forestier',
  'responsable_drones','observateur_vigie','analyste_sig','expert_scientifique');
CREATE TYPE fire_status AS ENUM ('actif','maitrise','eteint');
CREATE TYPE perimeter_source AS ENUM ('drone','satellite','gps_terrain','import_fichier','saisie_manuelle');

-- ---------- Référentiel administratif ----------
CREATE TABLE wilayas (
  code        SMALLINT PRIMARY KEY,
  nom_fr      TEXT NOT NULL,
  nom_ar      TEXT NOT NULL,
  chef_lieu   geometry(Point,4326) NOT NULL,          -- position approximative du chef-lieu
  geom        geometry(MultiPolygon,4326),             -- limites officielles : à importer (NULL sinon)
  geom_source TEXT
);
CREATE INDEX wilayas_geom_idx ON wilayas USING gist (geom);
CREATE INDEX wilayas_cl_idx ON wilayas USING gist (chef_lieu);

CREATE TABLE communes (
  id          SERIAL PRIMARY KEY,
  code        TEXT UNIQUE,
  wilaya_code SMALLINT REFERENCES wilayas(code),
  nom_fr      TEXT NOT NULL,
  nom_ar      TEXT,
  geom        geometry(MultiPolygon,4326)
);
CREATE INDEX communes_geom_idx ON communes USING gist (geom);

-- Rattachement d'un point à une wilaya : limites officielles si importées,
-- sinon chef-lieu le plus proche (approximation signalée par is_approx).
CREATE OR REPLACE FUNCTION fn_wilaya_for_point(p geometry, OUT code SMALLINT, OUT is_approx BOOLEAN)
LANGUAGE plpgsql STABLE AS $$
BEGIN
  SELECT w.code INTO code FROM wilayas w WHERE w.geom IS NOT NULL AND ST_Intersects(w.geom, p) LIMIT 1;
  IF code IS NOT NULL THEN is_approx := false; RETURN; END IF;
  SELECT w.code INTO code FROM wilayas w ORDER BY w.chef_lieu <-> p LIMIT 1;
  is_approx := true;
END $$;

-- ---------- Couches thématiques ----------
CREATE TABLE forest_massifs (
  id          SERIAL PRIMARY KEY,
  nom         TEXT NOT NULL,
  wilaya_code SMALLINT REFERENCES wilayas(code),
  essence_dominante TEXT,
  geom        geometry(MultiPolygon,4326) NOT NULL,
  source      TEXT,
  is_demo     BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX forest_massifs_geom_idx ON forest_massifs USING gist (geom);

CREATE TABLE sensitive_sites (
  id        SERIAL PRIMARY KEY,
  nom       TEXT NOT NULL,
  categorie TEXT NOT NULL,          -- habitations, école, hôpital, ligne électrique, dépôt…
  geom      geometry(Geometry,4326) NOT NULL,
  is_demo   BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX sensitive_sites_geom_idx ON sensitive_sites USING gist (geom);

CREATE TABLE restricted_airspace (
  id        SERIAL PRIMARY KEY,
  nom       TEXT NOT NULL,
  motif     TEXT,
  plafond_m INTEGER,
  geom      geometry(MultiPolygon,4326) NOT NULL,
  is_demo   BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX restricted_airspace_geom_idx ON restricted_airspace USING gist (geom);

CREATE TABLE water_points (
  id SERIAL PRIMARY KEY, nom TEXT NOT NULL, type TEXT, capacite_m3 NUMERIC,
  geom geometry(Point,4326) NOT NULL, is_demo BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX water_points_geom_idx ON water_points USING gist (geom);

-- ---------- Utilisateurs, audit ----------
CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  role          user_role NOT NULL,
  wilaya_code   SMALLINT REFERENCES wilayas(code),
  active        BOOLEAN NOT NULL DEFAULT true,
  is_demo       BOOLEAN NOT NULL DEFAULT false,
  last_login_at TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id          BIGSERIAL PRIMARY KEY,
  user_id     UUID REFERENCES users(id),
  action      TEXT NOT NULL,
  entity_type TEXT,
  entity_id   TEXT,
  details     JSONB,
  ip          TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_entity_idx ON audit_log (entity_type, entity_id);
CREATE INDEX audit_log_created_idx ON audit_log (created_at DESC);

-- ---------- Paramétrage (pondérations, seuils) ----------
CREATE TABLE app_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  description TEXT,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- Stations météorologiques ----------
CREATE TABLE weather_stations (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code          TEXT NOT NULL UNIQUE,
  nom           TEXT NOT NULL,
  organisme     TEXT NOT NULL,
  type          station_type NOT NULL,
  geom          geometry(Point,4326) NOT NULL,
  wilaya_code   SMALLINT REFERENCES wilayas(code),
  commune       TEXT,
  altitude_m    NUMERIC,
  status        resource_status NOT NULL DEFAULT 'operationnel',
  last_seen_at  TIMESTAMPTZ,
  acquisition_mode TEXT NOT NULL DEFAULT 'saisie_manuelle', -- api, csv, excel, iot, saisie_manuelle
  is_demo       BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX weather_stations_geom_idx ON weather_stations USING gist (geom);

-- Historique des positions (stations mobiles déplacées)
CREATE TABLE station_positions (
  id         BIGSERIAL PRIMARY KEY,
  station_id UUID NOT NULL REFERENCES weather_stations(id) ON DELETE CASCADE,
  geom       geometry(Point,4326) NOT NULL,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_to   TIMESTAMPTZ,
  moved_by   UUID REFERENCES users(id),
  comment    TEXT
);

CREATE TABLE weather_observations (
  id            BIGSERIAL PRIMARY KEY,
  station_id    UUID NOT NULL REFERENCES weather_stations(id) ON DELETE CASCADE,
  observed_at   TIMESTAMPTZ NOT NULL,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at  TIMESTAMPTZ,
  temperature_c NUMERIC,
  humidity_pct  NUMERIC,
  wind_speed_kmh NUMERIC,
  wind_dir_deg  NUMERIC,
  gust_kmh      NUMERIC,
  precip_mm     NUMERIC,
  pressure_hpa  NUMERIC,
  solar_rad_wm2 NUMERIC,
  soil_moisture_pct NUMERIC,
  quality_flag  TEXT NOT NULL DEFAULT 'ok',   -- ok, suspect, rejete
  quality_notes JSONB,
  source        TEXT NOT NULL,                 -- api, csv, iot, saisie_manuelle, demo…
  is_demo       BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (station_id, observed_at)
);
CREATE INDEX weather_obs_time_idx ON weather_observations (observed_at DESC);

-- ---------- Postes de vigie ----------
CREATE TABLE lookout_posts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code          TEXT NOT NULL UNIQUE,
  nom           TEXT NOT NULL,
  wilaya_code   SMALLINT REFERENCES wilayas(code),
  commune       TEXT,
  geom          geometry(Point,4326) NOT NULL,
  altitude_m    NUMERIC,
  visibility_radius_km NUMERIC NOT NULL DEFAULT 15,
  organisme     TEXT NOT NULL,
  personnel     TEXT,
  status        resource_status NOT NULL DEFAULT 'operationnel',
  comm_means    TEXT,
  is_demo       BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX lookout_posts_geom_idx ON lookout_posts USING gist (geom);

-- ---------- Caméras ----------
CREATE TABLE cameras (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code          TEXT NOT NULL UNIQUE,
  nom           TEXT NOT NULL,
  camera_type   TEXT NOT NULL CHECK (camera_type IN ('visible','thermique','bispectrale')),
  geom          geometry(Point,4326) NOT NULL,
  azimuth_deg   NUMERIC NOT NULL DEFAULT 0,
  fov_deg       NUMERIC NOT NULL DEFAULT 60,
  range_km      NUMERIC NOT NULL DEFAULT 10,
  resolution    TEXT,
  stream_protocol TEXT,           -- rtsp, onvif, http_snapshot…
  stream_url    TEXT,             -- accès restreint (jamais exposé publiquement)
  stream_available BOOLEAN NOT NULL DEFAULT false,
  status        resource_status NOT NULL DEFAULT 'operationnel',
  organisme     TEXT NOT NULL,
  wilaya_code   SMALLINT REFERENCES wilayas(code),
  is_demo       BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX cameras_geom_idx ON cameras USING gist (geom);

-- ---------- Drones ----------
CREATE TABLE drones (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code          TEXT NOT NULL UNIQUE,
  organisme     TEXT NOT NULL,
  drone_type    TEXT NOT NULL,          -- multirotor, voilure_fixe, vtol
  modele        TEXT,
  endurance_min INTEGER NOT NULL,
  max_range_km  NUMERIC NOT NULL,       -- rayon d'action aller simple
  cruise_speed_kmh NUMERIC NOT NULL DEFAULT 50,
  has_visible_cam BOOLEAN NOT NULL DEFAULT true,
  has_thermal_cam BOOLEAN NOT NULL DEFAULT false,
  payload       JSONB,
  geom          geometry(Point,4326) NOT NULL,   -- position actuelle
  home_geom     geometry(Point,4326) NOT NULL,   -- base de départ
  battery_pct   NUMERIC NOT NULL DEFAULT 100,
  status        resource_status NOT NULL DEFAULT 'disponible',
  operator_name TEXT,
  wilaya_code   SMALLINT REFERENCES wilayas(code),
  is_demo       BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX drones_geom_idx ON drones USING gist (geom);

-- ---------- Détections satellitaires ----------
CREATE TABLE satellite_detections (
  id            BIGSERIAL PRIMARY KEY,
  source        TEXT NOT NULL,           -- FIRMS_VIIRS_SNPP_NRT, FIRMS_MODIS_NRT, fichier, demo…
  external_id   TEXT NOT NULL,           -- clé déterministe (idempotence)
  satellite     TEXT,
  sensor        TEXT,
  observed_at   TIMESTAMPTZ NOT NULL,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  geom          geometry(Point,4326) NOT NULL,
  confidence    TEXT,                    -- l/n/h (VIIRS) ou 0-100 (MODIS)
  confidence_norm NUMERIC,               -- normalisé 0..1
  brightness_k  NUMERIC,
  frp_mw        NUMERIC,
  pixel_size_m  NUMERIC,
  daynight      TEXT,
  in_forest     BOOLEAN,
  alert_id      UUID,
  is_demo       BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (source, external_id)
);
CREATE INDEX sat_det_geom_idx ON satellite_detections USING gist (geom);
CREATE INDEX sat_det_time_idx ON satellite_detections (observed_at DESC);

-- ---------- Alertes (événements consolidés) ----------
CREATE SEQUENCE alert_code_seq;
CREATE TABLE alerts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code            TEXT NOT NULL UNIQUE,
  status          alert_status NOT NULL DEFAULT 'nouvelle',
  geom            geometry(Point,4326) NOT NULL,       -- position consolidée (pondérée par la précision)
  location_uncertainty_m NUMERIC,
  wilaya_code     SMALLINT REFERENCES wilayas(code),
  wilaya_is_approx BOOLEAN NOT NULL DEFAULT true,
  description     TEXT,
  first_observed_at TIMESTAMPTZ NOT NULL,
  last_observed_at  TIMESTAMPTZ NOT NULL,
  priority_score  NUMERIC NOT NULL DEFAULT 0,
  priority_level  priority_level NOT NULL DEFAULT 'basse',
  score_breakdown JSONB,
  in_forest       BOOLEAN,
  observation_count INTEGER NOT NULL DEFAULT 0,
  source_types    source_type[] NOT NULL DEFAULT '{}',
  assigned_to     UUID REFERENCES users(id),
  fire_id         UUID,
  verified_at     TIMESTAMPTZ,
  verified_by     UUID REFERENCES users(id),
  is_demo         BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX alerts_geom_idx ON alerts USING gist (geom);
CREATE INDEX alerts_status_idx ON alerts (status);
CREATE INDEX alerts_last_obs_idx ON alerts (last_observed_at DESC);

CREATE TABLE alert_observations (
  id            BIGSERIAL PRIMARY KEY,
  alert_id      UUID NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  source_type   source_type NOT NULL,
  source_ref    TEXT,                      -- id de la vigie, caméra, détection, signalement…
  observed_at   TIMESTAMPTZ NOT NULL,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  geom          geometry(Point,4326) NOT NULL,
  location_uncertainty_m NUMERIC NOT NULL,
  confidence    NUMERIC NOT NULL,          -- 0..1, propre à la source
  description   TEXT,
  payload       JSONB,
  created_by    UUID REFERENCES users(id),
  correlation   JSONB,                      -- pourquoi rattachée à cette alerte (distance, délai)
  is_demo       BOOLEAN NOT NULL DEFAULT false,
  idempotency_key TEXT UNIQUE
);
CREATE INDEX alert_obs_alert_idx ON alert_observations (alert_id);
CREATE INDEX alert_obs_geom_idx ON alert_observations USING gist (geom);

CREATE TABLE alert_status_history (
  id          BIGSERIAL PRIMARY KEY,
  alert_id    UUID NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  from_status alert_status,
  to_status   alert_status NOT NULL,
  user_id     UUID REFERENCES users(id),
  comment     TEXT,
  automatic   BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- Règles configurables ----------
CREATE TABLE alert_rules (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  enabled     BOOLEAN NOT NULL DEFAULT true,
  conditions  JSONB NOT NULL,
  actions     JSONB NOT NULL,
  updated_by  UUID REFERENCES users(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE alert_rule_hits (
  id        BIGSERIAL PRIMARY KEY,
  alert_id  UUID NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  rule_id   INTEGER NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  details   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (alert_id, rule_id)
);

-- ---------- Signalements publics ----------
CREATE TABLE public_reports (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference     TEXT NOT NULL UNIQUE,
  geom          geometry(Point,4326) NOT NULL,
  location_method TEXT NOT NULL CHECK (location_method IN ('gps','carte')),
  gps_accuracy_m NUMERIC,
  smoke         BOOLEAN NOT NULL DEFAULT false,
  flames        BOOLEAN NOT NULL DEFAULT false,
  description   TEXT,
  observed_at   TIMESTAMPTZ NOT NULL,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  contact_phone TEXT,                -- donnée personnelle : accès restreint
  photo_path    TEXT,
  lang          TEXT,
  ip_hash       TEXT NOT NULL,       -- empreinte salée, jamais l'IP en clair
  trust_score   NUMERIC NOT NULL,
  trust_details JSONB,
  duplicate_of  UUID REFERENCES public_reports(id),
  alert_id      UUID REFERENCES alerts(id),
  is_demo       BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX public_reports_geom_idx ON public_reports USING gist (geom);
CREATE INDEX public_reports_ip_idx ON public_reports (ip_hash, received_at DESC);

-- ---------- Observations de vigie / caméra (détail source) ----------
CREATE TABLE lookout_observations (
  id           BIGSERIAL PRIMARY KEY,
  lookout_id   UUID NOT NULL REFERENCES lookout_posts(id),
  observed_at  TIMESTAMPTZ NOT NULL,
  smoke        BOOLEAN NOT NULL DEFAULT false,
  flames       BOOLEAN NOT NULL DEFAULT false,
  azimuth_deg  NUMERIC NOT NULL CHECK (azimuth_deg >= 0 AND azimuth_deg < 360),
  distance_km  NUMERIC NOT NULL CHECK (distance_km > 0),
  visibility   TEXT,
  description  TEXT,
  photo_path   TEXT,
  geom         geometry(Point,4326) NOT NULL,   -- position estimée du phénomène
  created_by   UUID REFERENCES users(id),
  alert_id     UUID REFERENCES alerts(id),
  is_demo      BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE camera_detections (
  id           BIGSERIAL PRIMARY KEY,
  camera_id    UUID NOT NULL REFERENCES cameras(id),
  observed_at  TIMESTAMPTZ NOT NULL,
  detection_type TEXT NOT NULL CHECK (detection_type IN ('fumee','flamme','anomalie_thermique')),
  azimuth_deg  NUMERIC,
  distance_km  NUMERIC,
  confidence   NUMERIC NOT NULL,
  method       TEXT NOT NULL DEFAULT 'operateur',  -- operateur | ia
  geom         geometry(Point,4326) NOT NULL,
  alert_id     UUID REFERENCES alerts(id),
  is_demo      BOOLEAN NOT NULL DEFAULT false
);

-- ---------- Missions de vérification ----------
CREATE TABLE verification_missions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id      UUID NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('drone','vigie','camera','equipe')),
  resource_id   TEXT NOT NULL,
  status        mission_status NOT NULL DEFAULT 'proposee',
  proposal      JSONB NOT NULL,         -- distance, durée estimée, contraintes, avertissements
  zone          geometry(Polygon,4326), -- zone de reconnaissance
  route         geometry(LineString,4326),
  proposed_by   UUID REFERENCES users(id),
  proposed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  validated_by  UUID REFERENCES users(id),
  validated_at  TIMESTAMPTZ,
  validation_comment TEXT,
  started_at    TIMESTAMPTZ,
  closed_at     TIMESTAMPTZ,
  result        TEXT CHECK (result IN ('feu_confirme','pas_de_feu','indetermine')),
  result_comment TEXT,
  is_demo       BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX missions_alert_idx ON verification_missions (alert_id);

-- ---------- Incendies et périmètres ----------
CREATE SEQUENCE fire_code_seq;
CREATE TABLE fires (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code            TEXT NOT NULL UNIQUE,
  alert_id        UUID REFERENCES alerts(id),
  status          fire_status NOT NULL DEFAULT 'actif',
  ignition_geom   geometry(Point,4326) NOT NULL,
  first_detected_at TIMESTAMPTZ NOT NULL,
  estimated_ignition_at TIMESTAMPTZ,
  controlled_at   TIMESTAMPTZ,
  extinguished_at TIMESTAMPTZ,
  wilaya_code     SMALLINT REFERENCES wilayas(code),
  commune         TEXT,
  localite        TEXT,
  vegetation_type TEXT,
  cause_probable  TEXT,
  responsible     UUID REFERENCES users(id),
  weather_snapshot JSONB,
  is_historical   BOOLEAN NOT NULL DEFAULT false,
  is_demo         BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX fires_ignition_idx ON fires USING gist (ignition_geom);
ALTER TABLE alerts ADD CONSTRAINT alerts_fire_fk FOREIGN KEY (fire_id) REFERENCES fires(id);

-- Périmètres OBSERVÉS uniquement. Les périmètres simulés sont stockés à part
-- (module de simulation) afin de ne jamais les confondre.
CREATE TABLE fire_perimeters (
  id          BIGSERIAL PRIMARY KEY,
  fire_id     UUID NOT NULL REFERENCES fires(id) ON DELETE CASCADE,
  observed_at TIMESTAMPTZ NOT NULL,
  source      perimeter_source NOT NULL,
  geom        geometry(MultiPolygon,4326) NOT NULL,
  area_ha     NUMERIC GENERATED ALWAYS AS (ST_Area(geom::geography) / 10000.0) STORED,
  is_final    BOOLEAN NOT NULL DEFAULT false,
  comment     TEXT,
  created_by  UUID REFERENCES users(id),
  is_demo     BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX fire_perimeters_geom_idx ON fire_perimeters USING gist (geom);
CREATE INDEX fire_perimeters_fire_idx ON fire_perimeters (fire_id, observed_at);

-- ---------- Notifications ----------
CREATE TABLE notifications (
  id          BIGSERIAL PRIMARY KEY,
  level       TEXT NOT NULL CHECK (level IN ('information','vigilance','alerte','alerte_prioritaire','consigne_officielle')),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  alert_id    UUID REFERENCES alerts(id) ON DELETE CASCADE,
  wilaya_code SMALLINT REFERENCES wilayas(code),
  target_roles user_role[],
  recommended_actions TEXT[],
  channels    TEXT[] NOT NULL DEFAULT '{in_app}',
  delivery    JSONB,               -- état d'envoi par canal
  expires_at  TIMESTAMPTZ,
  is_demo     BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE notification_reads (
  notification_id BIGINT REFERENCES notifications(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, user_id)
);

-- ---------- Moteur de tâches ----------
CREATE TABLE job_runs (
  id          BIGSERIAL PRIMARY KEY,
  job_name    TEXT NOT NULL,
  slot_key    TEXT NOT NULL,           -- créneau de 15 min : garantit l'idempotence
  status      TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','success','partial','failed')),
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  steps       JSONB NOT NULL DEFAULT '[]',
  error       TEXT,
  UNIQUE (job_name, slot_key)
);

CREATE TABLE connector_status (
  name        TEXT PRIMARY KEY,
  configured  BOOLEAN NOT NULL,
  last_success_at TIMESTAMPTZ,
  last_error_at TIMESTAMPTZ,
  last_error  TEXT,
  last_count  INTEGER,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
