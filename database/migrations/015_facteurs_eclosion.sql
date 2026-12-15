-- v0.15 : catalogue OUVERT de facteurs d'éclosion, calendrier agricole et jours fériés,
-- modèle de probabilité journalière d'éclosion (espace-temps, calibré).

-- Couches importées servant de source aux facteurs (routes, lignes électriques, décharges, campings…)
CREATE TABLE factor_layers (
  id            SERIAL PRIMARY KEY,
  nom           TEXT NOT NULL UNIQUE,
  type_geom     TEXT NOT NULL CHECK (type_geom IN ('points', 'lignes', 'polygones', 'mixte')),
  nb_objets     INTEGER NOT NULL DEFAULT 0,
  source        TEXT,
  licence       TEXT,
  date_donnees  TEXT,
  attributs     TEXT[] NOT NULL DEFAULT '{}',
  is_demo       BOOLEAN NOT NULL DEFAULT false,
  created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE factor_features (
  id        BIGSERIAL PRIMARY KEY,
  layer_id  INTEGER NOT NULL REFERENCES factor_layers(id) ON DELETE CASCADE,
  geom      geometry(Geometry, 4326) NOT NULL,
  attrs     JSONB
);
CREATE INDEX factor_features_geom_idx ON factor_features USING gist (geom);
CREATE INDEX factor_features_layer_idx ON factor_features (layer_id);

-- Facteurs : définition (source + calcul), métadonnées, état du calcul
--   source.type : couche | table | occupation_sol | relief | cote | historique | meteo | calendrier
--   calcul      : distance | densite | part_surface | attribut | valeur | (dynamique : jour)
CREATE TABLE risk_factors (
  id            SERIAL PRIMARY KEY,
  code          TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z][a-z0-9_]{1,40}$'),
  nom           TEXT NOT NULL,
  famille       TEXT NOT NULL CHECK (famille IN ('humain', 'agriculture', 'calendrier', 'vegetation', 'relief', 'meteo', 'historique', 'autre')),
  source        JSONB NOT NULL,
  calcul        TEXT NOT NULL CHECK (calcul IN ('distance', 'densite', 'part_surface', 'attribut', 'valeur', 'jour')),
  params        JSONB NOT NULL DEFAULT '{}',
  dynamique     BOOLEAN NOT NULL DEFAULT false,   -- varie selon le jour (météo, calendrier, historique)
  derive_des_feux BOOLEAN NOT NULL DEFAULT false, -- construit à partir des incendies : risque de fuite
  actif         BOOLEAN NOT NULL DEFAULT true,
  description   TEXT,
  source_donnees TEXT, licence TEXT, date_donnees TEXT, resolution TEXT,
  statut        TEXT NOT NULL DEFAULT 'a_calculer' CHECK (statut IN ('a_calculer', 'en_cours', 'calcule', 'erreur', 'dynamique')),
  erreur        TEXT,
  is_demo       BOOLEAN NOT NULL DEFAULT false,
  created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Valeurs d'un facteur statique sur la grille de modélisation (une ligne par grille)
CREATE TABLE factor_grids (
  factor_id   INTEGER NOT NULL REFERENCES risk_factors(id) ON DELETE CASCADE,
  grid_key    TEXT NOT NULL,           -- pas de la grille, ex. « 0.01 »
  grid        JSONB NOT NULL,
  "values"    REAL[] NOT NULL,         -- NULL hors masque ou sans donnée
  stats       JSONB NOT NULL,
  version     TEXT NOT NULL,           -- empreinte : change si la source ou le calcul change
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (factor_id, grid_key)
);

-- Wilaya de chaque cellule (calendrier agricole par wilaya, nombre attendu de départs par wilaya)
CREATE TABLE model_grid_wilayas (
  grid_key TEXT PRIMARY KEY,
  grid     JSONB NOT NULL,
  wilayas  SMALLINT[] NOT NULL
);

-- Calendrier agricole par wilaya (jour-mois, bornes incluses)
CREATE TABLE agricultural_calendar (
  wilaya_code     SMALLINT PRIMARY KEY REFERENCES wilayas(code),
  moisson_debut   TEXT CHECK (moisson_debut ~ '^\d{2}-\d{2}$'),
  moisson_fin     TEXT CHECK (moisson_fin ~ '^\d{2}-\d{2}$'),
  ecobuage_debut  TEXT CHECK (ecobuage_debut ~ '^\d{2}-\d{2}$'),
  ecobuage_fin    TEXT CHECK (ecobuage_fin ~ '^\d{2}-\d{2}$'),
  note            TEXT,
  updated_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Jours fériés : civils récurrents (MM-JJ) et religieux datés (calendrier lunaire, à saisir chaque année)
CREATE TABLE public_holidays (
  id        SERIAL PRIMARY KEY,
  jour      TEXT NOT NULL CHECK (jour ~ '^(\d{4}-)?\d{2}-\d{2}$'),
  nom       TEXT NOT NULL,
  recurrent BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (jour, nom)
);
INSERT INTO public_holidays (jour, nom, recurrent) VALUES
  ('01-01', 'Jour de l''an', true), ('01-12', 'Yennayer', true), ('05-01', 'Fête du travail', true),
  ('07-05', 'Fête de l''indépendance', true), ('11-01', 'Anniversaire du déclenchement de la Révolution', true)
ON CONFLICT DO NOTHING;

ALTER TABLE ml_models DROP CONSTRAINT IF EXISTS ml_models_kind_check;
ALTER TABLE ml_models ADD CONSTRAINT ml_models_kind_check CHECK (kind IN ('susceptibilite', 'eclosion_journaliere'));
ALTER TABLE risk_maps DROP CONSTRAINT IF EXISTS risk_maps_kind_check;
ALTER TABLE risk_maps ADD CONSTRAINT risk_maps_kind_check CHECK (kind IN ('danger', 'susceptibilite', 'risque', 'danger_prevu', 'eclosion'));

INSERT INTO app_settings (key, value, description) VALUES ('modele_eclosion', '{
  "grille_pas": 0.02,
  "mois_saison": [5, 6, 7, 8, 9, 10],
  "temoins_par_feu": 20,
  "rayon_historique_m": 10000
}', 'Modèle de probabilité journalière d''éclosion : grille, saison, échantillonnage')
ON CONFLICT (key) DO NOTHING;

-- Catalogue initial (modifiable). Les facteurs « couche » s'ajoutent après import des couches.
INSERT INTO risk_factors (code, nom, famille, source, calcul, params, dynamique, derive_des_feux, description, source_donnees, licence) VALUES
 ('dans_massif', 'Dans un massif forestier recensé', 'vegetation', '{"type":"table","table":"forest_massifs"}', 'part_surface', '{"rayon_m":0}', false, false, 'Cellule dans un massif de l''inventaire (0/1)', 'Inventaire forestier', NULL),
 ('distance_massif_km', 'Distance au massif forestier', 'vegetation', '{"type":"table","table":"forest_massifs"}', 'distance', '{}', false, false, NULL, 'Inventaire forestier', NULL),
 ('distance_enjeux_km', 'Distance aux enjeux (habitat, infrastructures)', 'humain', '{"type":"table","table":"sensitive_sites"}', 'distance', '{}', false, false, NULL, 'Référentiel des enjeux', NULL),
 ('densite_enjeux_5km', 'Densité d''enjeux (5 km)', 'humain', '{"type":"table","table":"sensitive_sites"}', 'densite', '{"rayon_m":5000}', false, false, 'Nombre d''enjeux par km² dans un rayon de 5 km', 'Référentiel des enjeux', NULL),
 ('distance_point_eau_km', 'Distance au point d''eau', 'autre', '{"type":"table","table":"water_points"}', 'distance', '{}', false, false, NULL, 'Référentiel des points d''eau', NULL),
 ('distance_cote_km', 'Distance à la côte', 'autre', '{"type":"cote"}', 'distance', '{}', false, false, NULL, 'Trait de côte approximatif', NULL),
 ('part_cultures_3km', 'Part de cultures (3 km)', 'agriculture', '{"type":"occupation_sol","classes":[40]}', 'part_surface', '{"rayon_m":3000}', false, false, 'Interface cultures – forêt (brûlages, moissons)', 'ESA WorldCover 2021', 'CC BY 4.0'),
 ('part_bati_3km', 'Part de bâti (3 km)', 'humain', '{"type":"occupation_sol","classes":[50]}', 'part_surface', '{"rayon_m":3000}', false, false, 'Interface habitat – forêt', 'ESA WorldCover 2021', 'CC BY 4.0'),
 ('part_vegetation_3km', 'Part de forêt et d''arbustes (3 km)', 'vegetation', '{"type":"occupation_sol","classes":[10,20]}', 'part_surface', '{"rayon_m":3000}', false, false, NULL, 'ESA WorldCover 2021', 'CC BY 4.0'),
 ('altitude_m', 'Altitude', 'relief', '{"type":"relief","variable":"altitude"}', 'valeur', '{}', false, false, NULL, 'MNT importé', NULL),
 ('pente_deg', 'Pente', 'relief', '{"type":"relief","variable":"pente"}', 'valeur', '{}', false, false, NULL, 'MNT importé', NULL),
 ('feux_anterieurs', 'Départs de feu antérieurs (rayon réglé)', 'historique', '{"type":"historique"}', 'jour', '{}', true, true, 'Nombre de départs connus AVANT l''année de l''échantillon : jamais l''année même', 'Base historique', NULL),
 ('fwi', 'FWI du jour', 'meteo', '{"type":"meteo","variable":"fwi"}', 'jour', '{}', true, false, 'Observé, ou prévu pour les jours à venir', 'Stations météo', NULL),
 ('isi', 'Indice de propagation initiale (ISI)', 'meteo', '{"type":"meteo","variable":"isi"}', 'jour', '{}', true, false, NULL, 'Stations météo', NULL),
 ('dc', 'Indice de sécheresse (DC)', 'meteo', '{"type":"meteo","variable":"dc"}', 'jour', '{}', true, false, NULL, 'Stations météo', NULL),
 ('jours_sans_pluie', 'Jours consécutifs sans pluie', 'meteo', '{"type":"meteo","variable":"jours_sans_pluie"}', 'jour', '{}', true, false, 'Pluie < 1 mm', 'Stations météo', NULL),
 ('mois', 'Mois', 'calendrier', '{"type":"calendrier","variable":"mois"}', 'jour', '{}', true, false, NULL, NULL, NULL),
 ('fin_de_semaine', 'Vendredi ou samedi', 'calendrier', '{"type":"calendrier","variable":"fin_de_semaine"}', 'jour', '{}', true, false, 'Fréquentation des forêts', NULL, NULL),
 ('jour_ferie', 'Jour férié', 'calendrier', '{"type":"calendrier","variable":"jour_ferie"}', 'jour', '{}', true, false, 'Liste des jours fériés (les fêtes religieuses sont à saisir chaque année)', NULL, NULL),
 ('periode_moisson', 'Période de moisson (wilaya)', 'agriculture', '{"type":"calendrier","variable":"moisson"}', 'jour', '{}', true, false, 'Calendrier agricole saisi par wilaya', NULL, NULL),
 ('periode_ecobuage', 'Période d''écobuage / brûlage des chaumes (wilaya)', 'agriculture', '{"type":"calendrier","variable":"ecobuage"}', 'jour', '{}', true, false, 'Calendrier agricole saisi par wilaya', NULL, NULL)
ON CONFLICT (code) DO NOTHING;
UPDATE risk_factors SET statut = 'dynamique' WHERE dynamique;
