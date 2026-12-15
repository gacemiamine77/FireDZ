-- v0.12 : relances de la simulation de propagation sur événement (changement de vent observé, nouveau périmètre).
-- Chaque événement examiné est journalisé, qu'il déclenche ou non une relance (traçabilité de la décision).
CREATE TABLE propagation_events (
  id            BIGSERIAL PRIMARY KEY,
  fire_id       UUID NOT NULL REFERENCES fires(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('vent', 'perimetre')),
  decision      TEXT NOT NULL CHECK (decision IN ('relance', 'ecart_faible', 'trop_recent', 'moteur_indisponible', 'deja_en_cours', 'echec')),
  detail        JSONB NOT NULL,
  simulation_id UUID REFERENCES simulations(id) ON DELETE SET NULL,
  is_demo       BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX propagation_events_fire_idx ON propagation_events (fire_id, created_at DESC);

INSERT INTO app_settings (key, value, description) VALUES ('propagation_auto', '{
  "relance_evenement": true,
  "ecart_direction_deg": 45,
  "ecart_vitesse_kmh": 15,
  "vent_calme_kmh": 5,
  "delai_min_minutes": 10,
  "rayon_station_km": 50,
  "recalage_automatique": true
}', 'Relance automatique des simulations de propagation sur changement de vent observé ou nouveau périmètre')
ON CONFLICT (key) DO NOTHING;
