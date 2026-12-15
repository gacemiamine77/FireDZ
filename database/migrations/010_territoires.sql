-- =====================================================================
-- 010 – Compétence territoriale des utilisateurs, territoires des wilayas (contours, voisines),
--       clés d'API territoriales (simulateur / passerelles), missions de suivi d'incendie par drone
-- =====================================================================

-- Territoire de visibilité d'un utilisateur : NULL = valeur par défaut du rôle
--   national        : tout le pays
--   wilaya          : sa wilaya uniquement
--   wilaya_voisines : sa wilaya et les wilayas limitrophes
ALTER TABLE users ADD COLUMN territoire TEXT CHECK (territoire IN ('national', 'wilaya', 'wilaya_voisines'));

-- Contour de chaque wilaya (union de ses communes, ou contour officiel à défaut) et wilayas limitrophes
CREATE TABLE wilaya_territories (
  code       SMALLINT PRIMARY KEY REFERENCES wilayas(code) ON DELETE CASCADE,
  geom       geometry(MultiPolygon, 4326),
  bbox       geometry(Polygon, 4326),
  voisines   SMALLINT[] NOT NULL DEFAULT '{}',
  source     TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX wilaya_territories_geom_idx ON wilaya_territories USING gist (geom);

-- (Re)calcul : à lancer après tout import de communes ou de limites de wilayas
CREATE OR REPLACE FUNCTION refresh_wilaya_territories() RETURNS INTEGER LANGUAGE plpgsql AS $$
DECLARE n INTEGER;
BEGIN
  DELETE FROM wilaya_territories;
  INSERT INTO wilaya_territories (code, geom, source)
  SELECT w.code,
         COALESCE(
           (SELECT ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_Union(ST_MakeValid(ST_SnapToGrid(c.geom, 0.0001)))), 3)) FROM communes c WHERE c.wilaya_code = w.code AND c.geom IS NOT NULL),
           CASE WHEN w.geom IS NOT NULL THEN ST_Multi(w.geom) END),
         CASE WHEN EXISTS (SELECT 1 FROM communes c WHERE c.wilaya_code = w.code AND c.geom IS NOT NULL) THEN 'communes'
              WHEN w.geom IS NOT NULL THEN 'limite_wilaya' ELSE 'chef_lieu' END
    FROM wilayas w;
  UPDATE wilaya_territories SET bbox = ST_Envelope(geom) WHERE geom IS NOT NULL;
  -- Voisines : contours qui se touchent (tolérance ~200 m pour les petits écarts entre sources)
  UPDATE wilaya_territories t SET voisines = COALESCE((
    SELECT array_agg(o.code ORDER BY o.code) FROM wilaya_territories o
     WHERE o.code <> t.code AND o.geom IS NOT NULL AND t.geom IS NOT NULL
       AND o.bbox && ST_Expand(t.bbox, 0.002) AND ST_DWithin(o.geom, t.geom, 0.002)), '{}')
   WHERE t.geom IS NOT NULL;
  -- Sans contour : chefs-lieux à moins de 120 km (approximation signalée par source = 'chef_lieu')
  UPDATE wilaya_territories t SET voisines = COALESCE((
    SELECT array_agg(o.code ORDER BY o.code) FROM wilayas o, wilayas w
     WHERE w.code = t.code AND o.code <> t.code AND ST_DWithin(o.chef_lieu::geography, w.chef_lieu::geography, 120000)), '{}')
   WHERE t.geom IS NULL;
  SELECT count(*) INTO n FROM wilaya_territories;
  RETURN n;
END $$;

-- Clés d'API limitées à un territoire (ex. simulateur ou passerelle d'une wilaya)
ALTER TABLE api_keys ADD COLUMN wilaya_codes SMALLINT[];

-- Missions : vérification d'alerte OU suivi d'un incendie en cours
ALTER TABLE verification_missions ALTER COLUMN alert_id DROP NOT NULL;
ALTER TABLE verification_missions ADD COLUMN fire_id UUID REFERENCES fires(id) ON DELETE CASCADE;
ALTER TABLE verification_missions ADD COLUMN kind TEXT NOT NULL DEFAULT 'verification' CHECK (kind IN ('verification', 'suivi_incendie'));
ALTER TABLE verification_missions ADD COLUMN wilaya_code SMALLINT REFERENCES wilayas(code);
ALTER TABLE verification_missions ADD COLUMN executor_status TEXT;        -- état déclaré par le drone / simulateur
ALTER TABLE verification_missions ADD COLUMN executor_updated_at TIMESTAMPTZ;
ALTER TABLE verification_missions ADD CONSTRAINT missions_target_chk CHECK (alert_id IS NOT NULL OR fire_id IS NOT NULL);
CREATE INDEX missions_fire_idx ON verification_missions (fire_id);
UPDATE verification_missions m SET wilaya_code = a.wilaya_code FROM alerts a WHERE a.id = m.alert_id;

-- Wilaya d'une mission renseignée automatiquement (alerte ou incendie) : sert au filtrage territorial
CREATE OR REPLACE FUNCTION fn_mission_wilaya() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.wilaya_code IS NULL THEN
    NEW.wilaya_code := COALESCE((SELECT wilaya_code FROM alerts WHERE id = NEW.alert_id), (SELECT wilaya_code FROM fires WHERE id = NEW.fire_id));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER missions_wilaya_trg BEFORE INSERT ON verification_missions FOR EACH ROW EXECUTE FUNCTION fn_mission_wilaya();
