-- v0.17 : recalcul déclenché par le responsable de wilaya
-- Wilayas dont les données ont changé depuis le dernier calcul du facteur (le facteur reste utilisable
-- pour les cartes : seules les cellules de ces wilayas sont à mettre à jour).
ALTER TABLE risk_factors ADD COLUMN wilayas_a_recalculer SMALLINT[] NOT NULL DEFAULT '{}';

CREATE TABLE wilaya_recalculs (
  id          BIGSERIAL PRIMARY KEY,
  wilaya_code SMALLINT NOT NULL REFERENCES wilayas(code),
  demande_par UUID,
  demande_par_nom TEXT,
  statut      TEXT NOT NULL DEFAULT 'en_cours' CHECK (statut IN ('en_cours', 'termine', 'partiel', 'erreur')),
  etapes      JSONB NOT NULL DEFAULT '[]',
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX wilaya_recalculs_w_idx ON wilaya_recalculs (wilaya_code, started_at DESC);

INSERT INTO app_settings (key, value, description) VALUES
 ('recalcul_wilaya', '{"intervalle_min": 10}', 'Délai minimal entre deux recalculs demandés pour une même wilaya (minutes)')
ON CONFLICT (key) DO NOTHING;
