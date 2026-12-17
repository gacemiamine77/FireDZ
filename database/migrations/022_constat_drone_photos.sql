-- v0.24 : constat du télépilote validé par la wilaya, photos conservées dans la base
--
-- Après un vol de VÉRIFICATION par drone, le télépilote ne confirme plus l'alerte lui-même : il rend un CONSTAT
-- (feu vu / pas de feu / indéterminé) avec ses photos. Le responsable de wilaya ou l'opérateur du centre
-- (permission alerts.update_status) regarde les images dans le dossier de l'alerte et décide : confirmer,
-- infirmer, ou demander une nouvelle vérification. Une personne qui a elle-même ce droit (ex. le responsable de
-- wilaya qui pilote) décide directement en saisissant le résultat.

ALTER TABLE verification_missions
  ADD COLUMN constat_statut     TEXT CHECK (constat_statut IN ('a_valider', 'valide', 'ecarte')),
  ADD COLUMN constat_decision   TEXT CHECK (constat_decision IN ('confirmer', 'infirmer', 'reverifier')),
  ADD COLUMN constat_valide_par UUID REFERENCES users(id),
  ADD COLUMN constat_valide_at  TIMESTAMPTZ,
  ADD COLUMN constat_motif      TEXT,
  ADD COLUMN derniere_notif_photo TIMESTAMPTZ;                -- limite les notifications « nouvelles photos »

CREATE INDEX IF NOT EXISTS missions_constat_idx ON verification_missions (constat_statut) WHERE constat_statut = 'a_valider';

-- Copie des photos dans la base : le disque du serveur est effacé à chaque redémarrage sur Render
-- (et l'offre gratuite redémarre après 15 min d'inactivité). Sans cette copie, les preuves d'une décision disparaîtraient.
CREATE TABLE media_blobs (
  id          BIGSERIAL PRIMARY KEY,
  mime        TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL,
  data        BYTEA NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE drone_media ADD COLUMN blob_id BIGINT REFERENCES media_blobs(id) ON DELETE SET NULL;
ALTER TABLE media_files ADD COLUMN blob_id BIGINT REFERENCES media_blobs(id) ON DELETE SET NULL;
ALTER TABLE drone_media ALTER COLUMN path DROP NOT NULL;
ALTER TABLE media_files ALTER COLUMN path DROP NOT NULL;

INSERT INTO app_settings (key, value, description) VALUES
 ('stockage_medias', '{"quota_mo": 150, "taille_max_mo": 3}',
  'Copie des photos (drones, applications) dans la base, pour qu''elles survivent au redémarrage du serveur. '
  'Au-delà du quota, les nouvelles photos restent sur le disque du serveur seulement (perdues au redémarrage). '
  'Offre gratuite Neon : 1 Go pour TOUTE la base.')
ON CONFLICT (key) DO NOTHING;
