-- v0.18 : rasters de relief rangés DANS la base (PostGIS raster), en tuiles compactes.
-- Hébergement sans disque permanent (Render) et moteur scientifique séparé : un fichier sur le disque de la
-- plateforme serait perdu au redémarrage et illisible par le moteur. Neon et PostgreSQL proposent postgis_raster.
CREATE EXTENSION IF NOT EXISTS postgis_raster;

ALTER TABLE dem_sources ALTER COLUMN path DROP NOT NULL;
ALTER TABLE dem_sources ADD COLUMN stockage TEXT NOT NULL DEFAULT 'fichier' CHECK (stockage IN ('fichier', 'base'));
ALTER TABLE dem_sources ADD COLUMN echelle DOUBLE PRECISION;            -- valeur réelle = entier stocké × echelle
ALTER TABLE dem_sources ADD COLUMN octets BIGINT;                        -- taille des tuiles (avant compression de la base)
ALTER TABLE dem_sources ADD COLUMN nb_tuiles INT;
ALTER TABLE dem_sources ADD COLUMN crs_origine TEXT;
ALTER TABLE dem_sources ADD COLUMN valeurs JSONB;                        -- min / max (unités physiques)

CREATE TABLE dem_tiles (
  id     BIGSERIAL PRIMARY KEY,
  dem_id INT NOT NULL REFERENCES dem_sources(id) ON DELETE CASCADE,
  rast   raster NOT NULL
);
CREATE INDEX dem_tiles_dem_idx ON dem_tiles (dem_id);
CREATE INDEX dem_tiles_emprise_idx ON dem_tiles USING gist (ST_ConvexHull(rast));

INSERT INTO app_settings (key, value, description) VALUES
 ('stockage_rasters', '{"quota_mo": 300}',
  'Place maximale des rasters de relief dans la base (Mo). Offre gratuite Neon : 1 Go pour TOUTE la base – au-delà, les écritures échouent (alertes comprises).')
ON CONFLICT (key) DO NOTHING;
