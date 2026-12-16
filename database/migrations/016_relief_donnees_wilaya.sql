-- v0.16 : relief fourni par chaque wilaya (MNT, pente, exposition) et données à la charge de l'administrateur de wilaya.

-- Rasters de relief : nature, unité, wilaya responsable (NULL = couverture nationale)
ALTER TABLE dem_sources ADD COLUMN kind TEXT NOT NULL DEFAULT 'mnt' CHECK (kind IN ('mnt', 'pente', 'exposition'));
ALTER TABLE dem_sources ADD COLUMN unite TEXT CHECK (unite IN ('degres', 'pourcent'));
ALTER TABLE dem_sources ADD COLUMN wilaya_code SMALLINT REFERENCES wilayas(code);
CREATE INDEX dem_sources_emprise_idx ON dem_sources USING gist (emprise);

-- Couches sources des facteurs : thème commun (chaque wilaya fournit la sienne) et wilaya responsable
ALTER TABLE factor_layers ADD COLUMN theme TEXT;
ALTER TABLE factor_layers ADD COLUMN wilaya_code SMALLINT REFERENCES wilayas(code);
ALTER TABLE factor_layers DROP CONSTRAINT factor_layers_nom_key;
CREATE UNIQUE INDEX factor_layers_nom_wilaya ON factor_layers (nom, COALESCE(wilaya_code, 0));

-- Facteurs : exposition, et facteurs « par thème » alimentés par les couches des wilayas
INSERT INTO risk_factors (code, nom, famille, source, calcul, params, description, source_donnees) VALUES
 ('exposition_nord', 'Exposition nord–sud', 'relief', '{"type":"relief","variable":"exposition_nord"}', 'valeur', '{}', '+1 versant nord, −1 versant sud (plus sec), 0 terrain plat', 'Rasters des wilayas'),
 ('exposition_est', 'Exposition est–ouest', 'relief', '{"type":"relief","variable":"exposition_est"}', 'valeur', '{}', '+1 versant est, −1 versant ouest', 'Rasters des wilayas'),
 ('distance_routes_km', 'Distance aux routes et pistes', 'humain', '{"type":"theme","theme":"routes"}', 'distance', '{}', 'Couches « routes » fournies par les wilayas', 'Wilayas'),
 ('densite_routes_2km', 'Densité de routes et pistes (2 km)', 'humain', '{"type":"theme","theme":"routes"}', 'densite', '{"rayon_m":2000}', 'km de voies par km²', 'Wilayas'),
 ('distance_lignes_electriques_km', 'Distance aux lignes électriques', 'humain', '{"type":"theme","theme":"lignes_electriques"}', 'distance', '{}', NULL, 'Wilayas'),
 ('distance_decharges_km', 'Distance aux décharges', 'humain', '{"type":"theme","theme":"decharges"}', 'distance', '{}', NULL, 'Wilayas')
ON CONFLICT (code) DO NOTHING;
UPDATE risk_factors SET source_donnees = 'Rasters des wilayas', description = COALESCE(description, 'Mosaïque des rasters fournis par les wilayas') WHERE code IN ('altitude_m', 'pente_deg');
