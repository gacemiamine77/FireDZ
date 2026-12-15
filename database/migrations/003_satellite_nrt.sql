-- =====================================================================
-- 003 – Surveillance satellitaire quasi temps réel :
-- MTG-FCI (EUMETSAT FIR, LSA SAF FRP-Pixel), NASA FIRMS (VIIRS, MODIS).
-- Chaque fichier/produit reçu est tracé avec ses horodatages pour mesurer les délais RÉELS :
--   acquisition (capteur) → publication (fournisseur) → réception (plateforme) → traitement → alerte.
-- La fréquence d'acquisition (10 min pour MTG) n'est PAS un délai de détection.
-- =====================================================================

ALTER TYPE source_type ADD VALUE IF NOT EXISTS 'satellite_mtg';

CREATE TABLE satellite_sources (
  name              TEXT PRIMARY KEY,           -- ex. EUMETSAT_MTG_FIR
  provider          TEXT NOT NULL,              -- EUMETSAT | LSA_SAF | NASA_FIRMS
  product           TEXT NOT NULL,
  collection        TEXT,                       -- identifiant fournisseur (collection Data Store, source FIRMS…)
  description       TEXT,
  enabled           BOOLEAN NOT NULL DEFAULT true,
  poll_interval_s   INTEGER NOT NULL,           -- fréquence d'interrogation de la plateforme
  nominal_repeat_min NUMERIC,                   -- fréquence d'acquisition nominale du capteur (≠ délai)
  announced_timeliness_min NUMERIC,             -- délai de mise à disposition annoncé par le fournisseur
  resolution_m      NUMERIC,
  status_label      TEXT,                       -- opérationnel, pré-opérationnel, démonstration
  licence           TEXT NOT NULL,
  attribution       TEXT NOT NULL,
  cursor_published_at TIMESTAMPTZ,              -- curseur : date de publication du dernier produit traité
  cursor_sensing_at TIMESTAMPTZ,                -- curseur : date d'acquisition du dernier produit traité
  last_poll_at      TIMESTAMPTZ,
  last_success_at   TIMESTAMPTZ,
  last_error_at     TIMESTAMPTZ,
  last_error        TEXT,
  consecutive_errors INTEGER NOT NULL DEFAULT 0,
  availability      JSONB,                      -- résultat du dernier contrôle de disponibilité
  availability_checked_at TIMESTAMPTZ,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE satellite_products (
  id              BIGSERIAL PRIMARY KEY,
  source          TEXT NOT NULL REFERENCES satellite_sources(name),
  product_id      TEXT NOT NULL,                -- identifiant fournisseur (nom de fichier, id Data Store…)
  file_name       TEXT,
  sensing_start   TIMESTAMPTZ,
  sensing_end     TIMESTAMPTZ,
  published_at    TIMESTAMPTZ,                  -- mise à disposition par le fournisseur (si connue)
  discovered_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  downloaded_at   TIMESTAMPTZ,
  processed_at    TIMESTAMPTZ,
  status          TEXT NOT NULL DEFAULT 'decouvert'
                  CHECK (status IN ('decouvert','telecharge','traite','echec','ignore')),
  size_bytes      BIGINT,
  detections_total INTEGER,
  detections_algeria INTEGER,
  detections_forest INTEGER,
  alerts_touched  INTEGER,
  quality         JSONB,                        -- complétude, ponctualité, etc. fournies par le produit
  error           TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  is_demo         BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (source, product_id)
);
CREATE INDEX satellite_products_sensing_idx ON satellite_products (source, sensing_end DESC);

ALTER TABLE satellite_detections
  ADD COLUMN product_ref       BIGINT REFERENCES satellite_products(id),
  ADD COLUMN source_name       TEXT,
  ADD COLUMN published_at      TIMESTAMPTZ,
  ADD COLUMN processed_at      TIMESTAMPTZ,
  ADD COLUMN forest_distance_m NUMERIC,
  ADD COLUMN fire_probability  NUMERIC,      -- MTG FIR (0–100)
  ADD COLUMN frp_uncertainty_mw NUMERIC,
  ADD COLUMN pixel_count       INTEGER,      -- pixels regroupés dans la détection (scènes géostationnaires)
  ADD COLUMN footprint         geometry(Polygon,4326),
  ADD COLUMN delay_publication_s INTEGER,    -- publication fournisseur − acquisition
  ADD COLUMN delay_reception_s   INTEGER,    -- réception plateforme − acquisition
  ADD COLUMN delay_processing_s  INTEGER,    -- traitement terminé − acquisition
  ADD COLUMN alert_decision    TEXT;         -- alerte, hors_foret, hors_algerie, confiance_faible…
CREATE INDEX sat_det_source_time_idx ON satellite_detections (source_name, observed_at DESC);

-- Identifiants des fournisseurs, chiffrés (AES-256-GCM) ; jamais renvoyés en clair par l'API.
CREATE TABLE api_credentials (
  provider     TEXT PRIMARY KEY,               -- EUMETSAT | LSA_SAF | NASA_FIRMS
  secret       JSONB NOT NULL,                 -- { iv, tag, data } chiffré
  hint         TEXT,                           -- 4 derniers caractères, pour affichage
  updated_by   UUID REFERENCES users(id),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_test_at TIMESTAMPTZ,
  last_test_ok BOOLEAN,
  last_test_message TEXT
);
