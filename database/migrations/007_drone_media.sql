-- =====================================================================
-- 007 – Images des drones : photos à la demande, flux vidéo (images successives), données simulées
--   Les demandes de photo sont des demandes de PRISE DE VUE adressées à la passerelle du drone :
--   aucune commande de vol n'est émise par la plateforme.
--   Toute donnée issue d'un simulateur est marquée simulated = true et affichée « SIMULÉ ».
-- =====================================================================

ALTER TABLE drones ADD COLUMN last_telemetry_simulated BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE drone_photo_requests (
  id           SERIAL PRIMARY KEY,
  drone_id     UUID NOT NULL REFERENCES drones(id) ON DELETE CASCADE,
  mission_id   UUID REFERENCES verification_missions(id) ON DELETE SET NULL,
  thermal      BOOLEAN NOT NULL DEFAULT false,
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'en_attente' CHECK (status IN ('en_attente', 'transmise', 'recue', 'expiree', 'annulee')),
  requested_by UUID REFERENCES users(id),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,              -- remise à la passerelle
  fulfilled_at TIMESTAMPTZ,              -- photo reçue
  expires_at   TIMESTAMPTZ NOT NULL DEFAULT now() + interval '10 minutes'
);
CREATE INDEX drone_photo_requests_pending_idx ON drone_photo_requests (drone_id) WHERE status IN ('en_attente', 'transmise');

CREATE TABLE drone_media (
  id          BIGSERIAL PRIMARY KEY,
  drone_id    UUID NOT NULL REFERENCES drones(id) ON DELETE CASCADE,
  mission_id  UUID REFERENCES verification_missions(id) ON DELETE SET NULL,
  request_id  INTEGER REFERENCES drone_photo_requests(id) ON DELETE SET NULL,
  path        TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size_bytes  INTEGER,
  thermal     BOOLEAN NOT NULL DEFAULT false,
  simulated   BOOLEAN NOT NULL DEFAULT false,
  taken_at    TIMESTAMPTZ NOT NULL,
  geom        geometry(Point,4326),
  alt_m       NUMERIC,
  heading_deg NUMERIC,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX drone_media_drone_idx ON drone_media (drone_id, taken_at DESC);
