-- v0.23 : ordres de mission drone et rôle de télépilote
--
-- Un ORDRE DE MISSION est demandé par le responsable de wilaya (ou le centre) au responsable des drones :
--   * reconnaissance d'une zone forestière (surveillance, sans alerte),
--   * vérification d'une alerte,
--   * suivi d'un incendie.
-- Le demandeur décrit l'objectif (zone ou cible, priorité, créneau, consignes) SANS choisir l'appareil.
-- Le responsable des drones l'affecte à un drone et à un télépilote après avoir confirmé autorisations,
-- météo et déconfliction aérienne (statut « validee »), ou le refuse avec un motif (« rejetee »).
-- Le télépilote décide du décollage, pilote, puis saisit le résultat dans l'application Drones.
-- La plateforme n'envoie aucune commande de vol.

ALTER TYPE mission_status ADD VALUE IF NOT EXISTS 'demandee' BEFORE 'proposee';
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'telepilote';

-- Mission de reconnaissance : ni alerte ni incendie, une zone
ALTER TABLE verification_missions DROP CONSTRAINT IF EXISTS verification_missions_kind_check;
ALTER TABLE verification_missions ADD CONSTRAINT verification_missions_kind_check
  CHECK (kind IN ('verification', 'suivi_incendie', 'reconnaissance'));
ALTER TABLE verification_missions DROP CONSTRAINT IF EXISTS missions_target_chk;
ALTER TABLE verification_missions ADD CONSTRAINT missions_target_chk
  CHECK (alert_id IS NOT NULL OR fire_id IS NOT NULL OR (kind = 'reconnaissance' AND zone IS NOT NULL));

-- Ordre pas encore affecté : pas de moyen choisi
ALTER TABLE verification_missions ALTER COLUMN resource_type DROP NOT NULL;
ALTER TABLE verification_missions ALTER COLUMN resource_id DROP NOT NULL;
ALTER TABLE verification_missions ADD CONSTRAINT missions_resource_chk
  CHECK (resource_id IS NOT NULL OR status::text IN ('demandee', 'rejetee', 'annulee'));

-- Résultats d'une reconnaissance
ALTER TABLE verification_missions DROP CONSTRAINT IF EXISTS verification_missions_result_check;
ALTER TABLE verification_missions ADD CONSTRAINT verification_missions_result_check
  CHECK (result IN ('feu_confirme', 'pas_de_feu', 'indetermine', 'rien_a_signaler', 'feu_detecte'));

ALTER TABLE verification_missions
  ADD COLUMN is_ordre        BOOLEAN NOT NULL DEFAULT false,      -- demandé par ordre de mission (sans moyen choisi)
  ADD COLUMN titre           TEXT,                                -- objet de l'ordre (ex. « Reconnaissance massif de Yakouren »)
  ADD COLUMN priorite        TEXT NOT NULL DEFAULT 'normale' CHECK (priorite IN ('normale', 'urgente')),
  ADD COLUMN creneau_debut   TIMESTAMPTZ,                         -- créneau souhaité par le demandeur
  ADD COLUMN creneau_fin     TIMESTAMPTZ,
  ADD COLUMN instructions    TEXT,                                -- consignes du demandeur
  ADD COLUMN massif_id       INTEGER,                              -- massif visé (reconnaissance), pour mémoire
  ADD COLUMN telepilote_nom  TEXT,                                -- télépilote désigné (compte ou nom saisi)
  ADD COLUMN telepilote_contact TEXT,
  ADD COLUMN assigned_by     UUID REFERENCES users(id),
  ADD COLUMN assigned_at     TIMESTAMPTZ,
  ADD COLUMN constat         TEXT,                                -- compte rendu du télépilote
  ADD COLUMN constat_geom    geometry(Point, 4326),               -- position d'un départ de feu repéré
  ADD COLUMN alerte_signalee_id UUID REFERENCES alerts(id) ON DELETE SET NULL; -- alerte issue d'un départ de feu repéré en reconnaissance

ALTER TABLE verification_missions ADD CONSTRAINT missions_creneau_chk
  CHECK (creneau_fin IS NULL OR creneau_debut IS NULL OR creneau_fin > creneau_debut);

CREATE INDEX IF NOT EXISTS missions_status_idx ON verification_missions (status, wilaya_code);
CREATE INDEX IF NOT EXISTS missions_assigned_idx ON verification_missions (assigned_to) WHERE assigned_to IS NOT NULL;

-- Wilaya d'une reconnaissance : celle qui contient le centre de la zone
CREATE OR REPLACE FUNCTION fn_mission_wilaya() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.wilaya_code IS NULL THEN
    NEW.wilaya_code := COALESCE(
      (SELECT wilaya_code FROM alerts WHERE id = NEW.alert_id),
      (SELECT wilaya_code FROM fires WHERE id = NEW.fire_id),
      CASE WHEN NEW.zone IS NOT NULL THEN (fn_wilaya_for_point(ST_PointOnSurface(NEW.zone))).code END);
  END IF;
  RETURN NEW;
END $$;
