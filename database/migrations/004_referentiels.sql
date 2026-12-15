-- =====================================================================
-- 004 – Référentiels géographiques réels et visibilité des vigies
--   * frontière nationale, provenance et licence des limites administratives
--   * traçabilité des imports de référentiels (massifs, enjeux, points d'eau…)
--   * modèles numériques de terrain (MNT) et champs de vision calculés des vigies
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS unaccent;

CREATE TABLE national_boundary (
  id       SERIAL PRIMARY KEY,
  nom      TEXT NOT NULL,
  geom     geometry(MultiPolygon,4326) NOT NULL,
  source   TEXT NOT NULL,
  licence  TEXT NOT NULL,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX national_boundary_geom_idx ON national_boundary USING gist (geom);

ALTER TABLE wilayas ADD COLUMN geom_licence TEXT;
ALTER TABLE communes
  ADD COLUMN source TEXT,
  ADD COLUMN licence TEXT,
  ADD COLUMN wilaya_is_approx BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN nom_normalise TEXT;
CREATE INDEX communes_nom_idx ON communes (nom_normalise);

ALTER TABLE sensitive_sites ADD COLUMN source TEXT, ADD COLUMN import_id INTEGER;
ALTER TABLE water_points ADD COLUMN source TEXT, ADD COLUMN import_id INTEGER;
ALTER TABLE forest_massifs ADD COLUMN import_id INTEGER, ADD COLUMN surface_ha NUMERIC;

CREATE TABLE reference_imports (
  id         SERIAL PRIMARY KEY,
  layer      TEXT NOT NULL,           -- forests | sensitive | water | communes | wilayas
  filename   TEXT NOT NULL,
  format     TEXT NOT NULL,
  mode       TEXT NOT NULL,           -- ajout | remplacer_demo | remplacer_tout
  dry_run    BOOLEAN NOT NULL,
  report     JSONB NOT NULL,
  source     TEXT,
  licence    TEXT,
  user_id    UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Modèles numériques de terrain : le fichier GeoTIFF reste sur disque, ses métadonnées en base.
CREATE TABLE dem_sources (
  id          SERIAL PRIMARY KEY,
  nom         TEXT NOT NULL,
  path        TEXT NOT NULL,
  emprise     geometry(Polygon,4326) NOT NULL,
  resolution_m NUMERIC,
  crs         TEXT,
  source      TEXT,
  licence     TEXT,
  active      BOOLEAN NOT NULL DEFAULT true,
  uploaded_by UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE lookout_posts
  ADD COLUMN viewshed          geometry(MultiPolygon,4326),
  ADD COLUMN viewshed_area_km2 NUMERIC,
  ADD COLUMN viewshed_params   JSONB,
  ADD COLUMN viewshed_dem_id   INTEGER REFERENCES dem_sources(id) ON DELETE SET NULL,
  ADD COLUMN viewshed_computed_at TIMESTAMPTZ;
