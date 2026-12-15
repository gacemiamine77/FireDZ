-- Paramétrage par défaut (modifiable depuis l'interface Administration).
-- Ces valeurs sont des HYPOTHÈSES DE DÉPART à calibrer avec les données algériennes.
INSERT INTO app_settings (key, value, description) VALUES
('correlation', '{
  "base_radius_m": 3000,
  "max_radius_m": 10000,
  "time_window_min": 180,
  "active_fire_radius_m": 5000
}', 'Fenêtre spatio-temporelle de rapprochement des observations'),
('scoring', '{
  "weights": {
    "source_reliability": 30,
    "independent_sources": 25,
    "location_precision": 10,
    "persistence": 10,
    "forest_proximity": 15,
    "sensitive_sites": 10
  },
  "source_priors": {
    "satellite_viirs": 0.70, "satellite_modis": 0.60, "satellite_autre": 0.55,
    "camera_thermique": 0.80, "camera_visible": 0.65, "drone": 0.95, "vigie": 0.85,
    "station": 0.30, "citoyen": 0.40, "ia": 0.50, "agent_forestier": 0.95
  },
  "prior_strength": 10,
  "forest_distance_full_m": 0,
  "forest_distance_zero_m": 5000,
  "sensitive_distance_zero_m": 3000,
  "level_thresholds": { "moyenne": 30, "haute": 55, "critique": 75 },
  "verification_threshold": 55
}', 'Pondérations du score de priorité (explicable, 0 à 100)'),
('satellite_filter', '{
  "min_confidence": 0.3,
  "alert_if_forest_within_m": 2000,
  "alert_north_of_lat": 34.0
}', 'Filtre des anomalies thermiques : au sud de 34°N, nombreuses torchères gazières → détections conservées mais sans alerte, sauf proximité forestière'),
('stations', '{ "offline_after_min": 180 }', 'Délai sans communication avant passage hors ligne'),
('weather_qc', '{
  "temperature_c": [-15, 55], "humidity_pct": [0, 100], "wind_speed_kmh": [0, 250],
  "wind_dir_deg": [0, 360], "gust_kmh": [0, 300], "precip_mm": [0, 300], "pressure_hpa": [850, 1085],
  "solar_rad_wm2": [0, 1400], "soil_moisture_pct": [0, 100]
}', 'Bornes physiques du contrôle qualité météo')
ON CONFLICT (key) DO NOTHING;

INSERT INTO alert_rules (name, description, conditions, actions) VALUES
('Satellite + vigie en zone forestière',
 'SI une détection thermique satellitaire ET une observation de vigie sont rattachées au même événement en zone forestière dans un délai de 60 min, ALORS +15 points et demande de vérification.',
 '{"source_groups": [["satellite_viirs","satellite_modis","satellite_autre"],["vigie"]], "within_minutes": 60, "in_forest": true}',
 '{"priority_boost": 15, "notify_level": "alerte_prioritaire", "request_verification": true}'),
('Citoyen + caméra thermique',
 'SI un signalement public ET une anomalie de caméra thermique concernent le même secteur, ALORS alerte prioritaire au centre de surveillance.',
 '{"source_groups": [["citoyen"],["camera_thermique"]], "within_minutes": 60}',
 '{"priority_boost": 15, "notify_level": "alerte_prioritaire", "request_verification": true}'),
('Trois sources indépendantes',
 'SI au moins trois types de sources différents décrivent le même événement, ALORS notification d''alerte.',
 '{"min_distinct_sources": 3, "within_minutes": 180}',
 '{"priority_boost": 5, "notify_level": "alerte", "request_verification": true}')
ON CONFLICT DO NOTHING;
