-- =====================================================================
-- 005 – Information de la population
--   * bulletins de danger d'incendie par wilaya (validés avant diffusion)
--   * ordres de mise en sécurité : se préparer, évacuer, se confiner, fin d'alerte
--     avec zone, itinéraires d'évacuation désignés et points de rassemblement
--   * abonnement des téléphones à plusieurs wilayas (aucune position stockée)
-- =====================================================================

CREATE TYPE safety_instruction AS ENUM ('se_preparer', 'evacuer', 'se_confiner', 'fin_alerte');

CREATE TABLE assembly_points (
  id          SERIAL PRIMARY KEY,
  nom         TEXT NOT NULL,
  nom_ar      TEXT,
  type        TEXT NOT NULL DEFAULT 'point_rassemblement' CHECK (type IN ('point_rassemblement', 'centre_accueil', 'abri')),
  geom        geometry(Point,4326) NOT NULL,
  capacite    INTEGER,
  adresse     TEXT,
  telephone   TEXT,
  wilaya_code SMALLINT REFERENCES wilayas(code),
  actif       BOOLEAN NOT NULL DEFAULT true,
  source      TEXT,
  is_demo     BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX assembly_points_geom_idx ON assembly_points USING gist (geom);

CREATE TABLE safety_orders (
  id            SERIAL PRIMARY KEY,
  reference     TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL DEFAULT 'brouillon'
                CHECK (status IN ('brouillon', 'attente_validation', 'publiee', 'levee', 'rejetee')),
  instruction   safety_instruction NOT NULL,
  title         TEXT NOT NULL,
  title_ar      TEXT,
  message       TEXT NOT NULL,
  message_ar    TEXT,
  zone          geometry(MultiPolygon,4326) NOT NULL,
  wilaya_codes  SMALLINT[] NOT NULL DEFAULT '{}',
  communes      TEXT[] NOT NULL DEFAULT '{}',
  alert_id      UUID REFERENCES alerts(id),
  fire_id       UUID REFERENCES fires(id),
  checks        JSONB NOT NULL DEFAULT '[]',     -- contrôles automatiques (itinéraire traversant le feu, etc.)
  created_by    UUID REFERENCES users(id),
  submitted_at  TIMESTAMPTZ,
  approved_by   UUID REFERENCES users(id),
  approved_at   TIMESTAMPTZ,
  lifted_by     UUID REFERENCES users(id),
  lifted_at     TIMESTAMPTZ,
  rejection_reason TEXT,
  expires_at    TIMESTAMPTZ,
  notice_id     BIGINT REFERENCES notifications(id),
  delivery      JSONB,
  is_demo       BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX safety_orders_zone_idx ON safety_orders USING gist (zone);
CREATE INDEX safety_orders_status_idx ON safety_orders (status);

CREATE TABLE safety_routes (
  id          SERIAL PRIMARY KEY,
  order_id    INTEGER NOT NULL REFERENCES safety_orders(id) ON DELETE CASCADE,
  nom         TEXT NOT NULL,
  nom_ar      TEXT,
  consignes   TEXT,
  consignes_ar TEXT,
  geom        geometry(LineString,4326) NOT NULL,
  assembly_point_id INTEGER REFERENCES assembly_points(id),
  ordre       SMALLINT NOT NULL DEFAULT 1
);

CREATE TABLE safety_order_points (
  order_id          INTEGER NOT NULL REFERENCES safety_orders(id) ON DELETE CASCADE,
  assembly_point_id INTEGER NOT NULL REFERENCES assembly_points(id),
  PRIMARY KEY (order_id, assembly_point_id)
);

CREATE TABLE risk_bulletins (
  id           SERIAL PRIMARY KEY,
  valid_date   DATE NOT NULL,
  map_id       BIGINT REFERENCES risk_maps(id) ON DELETE SET NULL,
  status       TEXT NOT NULL DEFAULT 'attente_validation'
               CHECK (status IN ('attente_validation', 'publiee', 'rejetee', 'retiree', 'remplacee')),
  niveaux      JSONB NOT NULL,                 -- [{code, nom, niveau (0–4), fwi_p90, fwi_max, cellules}]
  methode      TEXT NOT NULL,
  generated_by TEXT NOT NULL DEFAULT 'systeme',
  approved_by  UUID REFERENCES users(id),
  approved_at  TIMESTAMPTZ,
  rejection_reason TEXT,
  delivery     JSONB,
  is_demo      BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (valid_date, map_id)
);

ALTER TABLE push_tokens ADD COLUMN wilaya_codes SMALLINT[];
ALTER TABLE notifications ADD COLUMN safety_order_id INTEGER REFERENCES safety_orders(id), ADD COLUMN bulletin_id INTEGER REFERENCES risk_bulletins(id);
