-- Sources satellitaires (descriptions et conditions d'utilisation des fournisseurs).
-- Les fréquences d'acquisition et délais annoncés proviennent des documentations officielles (décembre 2026).
INSERT INTO satellite_sources (name, provider, product, collection, description, poll_interval_s, nominal_repeat_min,
    announced_timeliness_min, resolution_m, status_label, licence, attribution) VALUES
('EUMETSAT_MTG_FIR', 'EUMETSAT', 'MTG FCI L2 Active Fire Monitoring (FIR)', 'EO:EUM:DAT:0682',
 'Probabilité de feu par pixel (canal IR-3.8), disque complet, netCDF-4. Fichier ZIP d''environ 1 Mo par scène.',
 120, 10, NULL, 2000, 'pré-opérationnel',
 'Données EUMETSAT – politique de données EUMETSAT (produit « free and unrestricted » dans le Data Store), licence CC BY 4.0.',
 'Contient des données EUMETSAT modifiées (MTG FCI L2 Active Fire Monitoring) – © EUMETSAT.'),
('LSASAF_MTG_FRP', 'LSA_SAF', 'MTG FRP-Pixel (MTFRPPixel, LSA-509)', 'PRODUCTS/MTG/MTFRPPixel',
 'Liste des pixels de feu actif MTG-FCI avec puissance radiative (MW) et incertitude, 1 km, toutes les 10 min. Produit de DÉMONSTRATION : disponibilité non garantie, validation en cours.',
 120, 10, 45, 1000, 'démonstration',
 'CC BY 4.0 (EUMETSAT) – politique d''utilisation de la LSA SAF.',
 'Le produit FRP-Pixel MTG a été fourni par l''EUMETSAT Satellite Application Facility on Land Surface Analysis (LSA SAF ; Trigo et al., 2011).'),
('FIRMS_VIIRS_SNPP_NRT', 'NASA_FIRMS', 'VIIRS 375 m – Suomi NPP (NRT)', 'VIIRS_SNPP_NRT',
 'Anomalies thermiques VIIRS 375 m, satellite polaire (passages environ 2 fois par jour).', 600, NULL, 180, 375, 'opérationnel',
 'Données NASA en accès libre et ouvert (politique de données NASA/ESDIS).',
 'We acknowledge the use of data and/or imagery from NASA''s Fire Information for Resource Management System (FIRMS) (https://earthdata.nasa.gov/firms), part of NASA''s Earth Science Data and Information System (ESDIS).'),
('FIRMS_VIIRS_NOAA20_NRT', 'NASA_FIRMS', 'VIIRS 375 m – NOAA-20 (NRT)', 'VIIRS_NOAA20_NRT',
 'Anomalies thermiques VIIRS 375 m, satellite polaire.', 600, NULL, 180, 375, 'opérationnel',
 'Données NASA en accès libre et ouvert (politique de données NASA/ESDIS).',
 'We acknowledge the use of data and/or imagery from NASA''s Fire Information for Resource Management System (FIRMS) (https://earthdata.nasa.gov/firms), part of NASA''s Earth Science Data and Information System (ESDIS).'),
('FIRMS_VIIRS_NOAA21_NRT', 'NASA_FIRMS', 'VIIRS 375 m – NOAA-21 (NRT)', 'VIIRS_NOAA21_NRT',
 'Anomalies thermiques VIIRS 375 m, satellite polaire.', 600, NULL, 180, 375, 'opérationnel',
 'Données NASA en accès libre et ouvert (politique de données NASA/ESDIS).',
 'We acknowledge the use of data and/or imagery from NASA''s Fire Information for Resource Management System (FIRMS) (https://earthdata.nasa.gov/firms), part of NASA''s Earth Science Data and Information System (ESDIS).'),
('FIRMS_MODIS_NRT', 'NASA_FIRMS', 'MODIS 1 km – Terra/Aqua (NRT)', 'MODIS_NRT',
 'Anomalies thermiques MODIS 1 km (Terra et Aqua, capteurs en fin de vie).', 600, NULL, 180, 1000, 'opérationnel',
 'Données NASA en accès libre et ouvert (politique de données NASA/ESDIS).',
 'We acknowledge the use of data and/or imagery from NASA''s Fire Information for Resource Management System (FIRMS) (https://earthdata.nasa.gov/firms), part of NASA''s Earth Science Data and Information System (ESDIS).')
ON CONFLICT (name) DO UPDATE SET product = EXCLUDED.product, description = EXCLUDED.description, licence = EXCLUDED.licence,
  attribution = EXCLUDED.attribution, status_label = EXCLUDED.status_label, announced_timeliness_min = EXCLUDED.announced_timeliness_min;

INSERT INTO app_settings (key, value, description) VALUES
('satellite_nrt', '{
  "forest_buffer_m": { "EUMETSAT_MTG_FIR": 2000, "LSASAF_MTG_FRP": 1000, "FIRMS": 500 },
  "min_fire_probability_mtg_fir": 50,
  "min_confidence_firms": 0.3,
  "min_confidence_lsasaf": 0.5,
  "geo_pixel_stretch": 1.4,
  "cluster_distance_m": 3000,
  "alert_only_in_forest": true,
  "alert_north_of_lat_outside_forest": null,
  "stale_after_min": { "EUMETSAT_MTG_FIR": 40, "LSASAF_MTG_FRP": 60, "FIRMS": 720 },
  "max_products_per_poll": 12,
  "initial_lookback_min": 60
}', 'Surveillance satellitaire quasi temps réel : filtrage forestier, seuils, retards tolérés')
ON CONFLICT (key) DO NOTHING;

-- Fiabilité a priori des détections MTG (géostationnaire, pixels de 1 à 2 km) pour le score de priorité
UPDATE app_settings SET value = jsonb_set(value, '{source_priors,satellite_mtg}', '0.6') WHERE key = 'scoring' AND NOT (value->'source_priors' ? 'satellite_mtg');

INSERT INTO alert_rules (name, description, conditions, actions)
SELECT 'Géostationnaire + polaire', 'SI une détection MTG et une détection VIIRS ou MODIS concernent le même événement dans un délai de 90 min, ALORS +10 points et demande de vérification.',
       '{"source_groups": [["satellite_mtg"],["satellite_viirs","satellite_modis"]], "within_minutes": 90}',
       '{"priority_boost": 10, "notify_level": "alerte", "request_verification": true}'
WHERE NOT EXISTS (SELECT 1 FROM alert_rules WHERE name = 'Géostationnaire + polaire');

UPDATE alert_rules SET conditions = jsonb_set(conditions, '{source_groups,0}', '["satellite_viirs","satellite_modis","satellite_autre","satellite_mtg"]')
 WHERE name = 'Satellite + vigie en zone forestière' AND NOT (conditions->'source_groups'->0 ? 'satellite_mtg');
