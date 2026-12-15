-- v0.14 : sauvegardes complètes de la base (fichiers JSON compressés) avant réinitialisation ou restauration.
CREATE TABLE backups (
  id          SERIAL PRIMARY KEY,
  fichier     TEXT NOT NULL UNIQUE,
  taille      BIGINT NOT NULL,
  sha256      TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('manuelle', 'avant_reinitialisation', 'avant_restauration')),
  tables      JSONB NOT NULL,           -- { table: nombre de lignes }
  migrations  TEXT[] NOT NULL,          -- version du schéma : une sauvegarde ne se restaure que sur le même schéma
  note        TEXT,
  created_by  UUID,                     -- sans clé étrangère : la table survit aux restaurations et réinitialisations
  created_by_name TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
