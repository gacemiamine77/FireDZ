-- =====================================================================
-- 008 – Signalements citoyens : direction (boussole) et distance estimée du feu
--   geom reste la position de l'OBSERVATEUR ; la position ESTIMÉE du feu et la ligne de visée sont stockées à part.
--   Deux lignes de visée qui se croisent (deux témoins, ou un témoin et une vigie) donnent une triangulation.
-- =====================================================================
ALTER TABLE public_reports
  ADD COLUMN bearing_deg             NUMERIC CHECK (bearing_deg >= 0 AND bearing_deg < 360),
  ADD COLUMN bearing_method          TEXT CHECK (bearing_method IN ('boussole', 'manuel')),
  ADD COLUMN compass_accuracy        TEXT CHECK (compass_accuracy IN ('bonne', 'moyenne', 'faible', 'inconnue')),
  ADD COLUMN distance_class          TEXT CHECK (distance_class IN ('moins_500m', '500m_2km', '2_5km', '5_10km', 'plus_10km', 'precise', 'inconnue')),
  ADD COLUMN distance_m              NUMERIC,
  ADD COLUMN distance_min_m          NUMERIC,
  ADD COLUMN distance_max_m          NUMERIC,
  ADD COLUMN sighting_line           geometry(LineString,4326),
  ADD COLUMN estimated_geom          geometry(Point,4326),
  ADD COLUMN estimated_uncertainty_m NUMERIC,
  ADD COLUMN estimation_method       TEXT CHECK (estimation_method IN ('direction_distance', 'triangulation')),
  ADD COLUMN triangulated_with       TEXT;
CREATE INDEX public_reports_sighting_idx ON public_reports USING gist (sighting_line);
