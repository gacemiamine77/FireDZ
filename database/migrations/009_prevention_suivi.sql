-- =====================================================================
-- 009 – Prévention (moyens de lutte, plans de prépositionnement) et suivi des incendies en cours
--   Les plans de déploiement sont des PROPOSITIONS calculées : ils ne modifient la position des moyens
--   qu'après validation par une personne habilitée. Aucun vol de drone n'est déclenché par un plan.
-- =====================================================================

-- Moyens de lutte (et patrouilles de vérification au sol)
CREATE TABLE intervention_units (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code           TEXT NOT NULL UNIQUE,
  nom            TEXT NOT NULL,
  type           TEXT NOT NULL CHECK (type IN ('ccf','colonne_mobile','premiere_intervention','patrouille','helicoptere','avion_bombardier','engin')),
  organisme      TEXT NOT NULL,
  effectif       INTEGER,
  capacite_eau_l INTEGER,
  vitesse_kmh    NUMERIC,              -- vitesse moyenne de déplacement (sol : sur route ; aérien : croisière)
  base_geom      geometry(Point,4326) NOT NULL,
  base_nom       TEXT,
  position_geom  geometry(Point,4326) NOT NULL,
  statut         TEXT NOT NULL DEFAULT 'disponible' CHECK (statut IN ('disponible','prepositionne','engage','indisponible')),
  wilaya_code    SMALLINT REFERENCES wilayas(code),
  telephone      TEXT,
  commentaire    TEXT,
  plan_id        UUID,                 -- plan de prépositionnement en vigueur (si prépositionné)
  fire_id        UUID REFERENCES fires(id) ON DELETE SET NULL,  -- incendie sur lequel le moyen est engagé
  position_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_demo        BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX intervention_units_pos_idx ON intervention_units USING gist (position_geom);
CREATE INDEX intervention_units_base_idx ON intervention_units USING gist (base_geom);

-- Plans de prépositionnement (proposés par calcul, validés par une autorité)
CREATE TABLE deployment_plans (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference     TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL DEFAULT 'proposition' CHECK (status IN ('proposition','actif','clos','rejete')),
  risk_map_id   INTEGER REFERENCES risk_maps(id) ON DELETE SET NULL,
  map_kind      TEXT,
  map_date      DATE,
  wilaya_code   SMALLINT REFERENCES wilayas(code),   -- NULL = national
  params        JSONB NOT NULL,
  summary       JSONB NOT NULL,
  proposed_by   UUID REFERENCES users(id),
  proposed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by    UUID REFERENCES users(id),
  decided_at    TIMESTAMPTZ,
  decision_comment TEXT,
  closed_at     TIMESTAMPTZ,
  is_demo       BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE deployment_items (
  id            BIGSERIAL PRIMARY KEY,
  plan_id       UUID NOT NULL REFERENCES deployment_plans(id) ON DELETE CASCADE,
  role          TEXT NOT NULL CHECK (role IN ('lutte','verification')),
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('unite','drone')),
  resource_id   TEXT NOT NULL,
  resource_code TEXT NOT NULL,
  resource_label TEXT,
  action        TEXT NOT NULL CHECK (action IN ('prepositionner','maintenir_base','patrouille')),
  from_geom     geometry(Point,4326),
  target_geom   geometry(Point,4326) NOT NULL,
  zone          geometry(Polygon,4326),            -- zone couverte (délai cible) ou zone de patrouille
  distance_km   NUMERIC,
  details       JSONB NOT NULL
);
CREATE INDEX deployment_items_plan_idx ON deployment_items (plan_id);

ALTER TABLE intervention_units ADD CONSTRAINT intervention_units_plan_fk FOREIGN KEY (plan_id) REFERENCES deployment_plans(id) ON DELETE SET NULL;

-- Historique d'engagement des moyens sur les incendies
CREATE TABLE fire_engagements (
  id           BIGSERIAL PRIMARY KEY,
  fire_id      UUID NOT NULL REFERENCES fires(id) ON DELETE CASCADE,
  unit_id      UUID NOT NULL REFERENCES intervention_units(id) ON DELETE CASCADE,
  engaged_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at  TIMESTAMPTZ,
  engaged_by   UUID REFERENCES users(id),
  released_by  UUID REFERENCES users(id),
  mission      TEXT,
  comment      TEXT
);
CREATE INDEX fire_engagements_fire_idx ON fire_engagements (fire_id);
CREATE UNIQUE INDEX fire_engagements_open_idx ON fire_engagements (unit_id) WHERE released_at IS NULL;

-- Paramètres d'aide à la décision (modifiables par l'administrateur)
INSERT INTO app_settings (key, value, description) VALUES ('prevention', '{
  "classe_minimale": 3,
  "delai_cible_min": 20,
  "facteur_detour": 1.4,
  "rayon_enjeux_km": 3,
  "deplacement_max_km": 60,
  "vitesse_defaut_kmh": {"ccf": 50, "colonne_mobile": 45, "premiere_intervention": 55, "patrouille": 50, "helicoptere": 200, "avion_bombardier": 300, "engin": 25},
  "poids_classe": {"3": 1, "4": 2},
  "poids_enjeu": 0.5,
  "facteur_hors_foret": 0.3,
  "facteur_non_surveille": 1.3,
  "facteur_delai_depasse": 1.2
}', 'Prévention : seuils, délai d''intervention cible, vitesses par défaut et pondérations de l''indice de priorisation (non calibré)')
ON CONFLICT (key) DO NOTHING;
