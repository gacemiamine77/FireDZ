-- v0.19 : observations des stations synoptiques (messages SYNOP du réseau de l'OMM)
-- Numéro OMM (5 chiffres, ex. 60520 = Sidi Bel Abbès) : lien entre la station et ses messages SYNOP.
ALTER TABLE weather_stations ADD COLUMN wmo_id TEXT CHECK (wmo_id ~ '^[0-9]{5}$');
CREATE UNIQUE INDEX weather_stations_wmo_idx ON weather_stations (wmo_id) WHERE wmo_id IS NOT NULL;
UPDATE weather_stations SET wmo_id = code WHERE code ~ '^[0-9]{5}$' AND NOT is_demo;

-- Messages bruts conservés (traçabilité : chaque observation SYNOP renvoie à son message d'origine)
CREATE TABLE synop_reports (
  station_id  UUID NOT NULL REFERENCES weather_stations(id) ON DELETE CASCADE,
  observed_at TIMESTAMPTZ NOT NULL,
  raw         TEXT NOT NULL,
  decoded     JSONB NOT NULL,
  provenance  TEXT NOT NULL,                     -- 'ogimet', 'import' …
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (station_id, observed_at)
);

INSERT INTO app_settings (key, value, description) VALUES
 ('observations_synop',
  '{"actif": false, "url": "https://www.ogimet.com/cgi-bin/getsynop", "intervalle_h": 3, "fenetre_h": 30}',
  'Récupération des messages SYNOP (observations des stations du réseau OMM, ex. ONM) : service, fréquence, fenêtre de reprise')
ON CONFLICT (key) DO NOTHING;
