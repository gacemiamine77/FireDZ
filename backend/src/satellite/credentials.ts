/**
 * Gestion des identifiants des fournisseurs de données satellitaires.
 *  - Priorité aux variables d'environnement (recommandé en production : coffre de secrets, fichier .env protégé).
 *  - À défaut, identifiants saisis par un administrateur, chiffrés en base (AES-256-GCM, clé CREDENTIALS_KEY).
 *  - Les secrets ne sont JAMAIS renvoyés par l'API : seuls l'origine et les 4 derniers caractères sont exposés.
 */
import crypto from 'node:crypto';
import { config } from '../config';
import { one, query } from '../database/pool';

export type Provider = 'EUMETSAT' | 'LSA_SAF' | 'NASA_FIRMS';
export const PROVIDERS: Provider[] = ['EUMETSAT', 'LSA_SAF', 'NASA_FIRMS'];

export const PROVIDER_FIELDS: Record<Provider, { fields: string[]; labels: Record<string, string>; inscription: string }> = {
  EUMETSAT: {
    fields: ['consumerKey', 'consumerSecret'],
    labels: { consumerKey: 'Consumer key', consumerSecret: 'Consumer secret' },
    inscription: 'Compte EUMETSAT (eoportal) puis clés API : https://api.eumetsat.int/api-key/',
  },
  LSA_SAF: {
    fields: ['username', 'password'],
    labels: { username: 'Identifiant', password: 'Mot de passe' },
    inscription: 'Enregistrement sur le portail LSA SAF : https://lsa-saf.eumetsat.int/ (accès au serveur de données).',
  },
  NASA_FIRMS: {
    fields: ['mapKey'],
    labels: { mapKey: 'MAP_KEY' },
    inscription: 'MAP_KEY gratuite : https://firms.modaps.eosdis.nasa.gov/api/map_key/',
  },
};

type Secret = Record<string, string>;

function envSecret(p: Provider): Secret | null {
  if (p === 'EUMETSAT' && config.eumetsat.consumerKey && config.eumetsat.consumerSecret)
    return { consumerKey: config.eumetsat.consumerKey, consumerSecret: config.eumetsat.consumerSecret };
  if (p === 'LSA_SAF' && config.lsasaf.username && config.lsasaf.password)
    return { username: config.lsasaf.username, password: config.lsasaf.password };
  if (p === 'NASA_FIRMS' && config.firms.mapKey) return { mapKey: config.firms.mapKey };
  return null;
}

function key(): Buffer {
  if (!config.credentialsKey || config.credentialsKey.length < 16)
    throw new Error('CREDENTIALS_KEY absente ou trop courte (≥ 16 caractères) : stockage chiffré des identifiants impossible. Utiliser les variables d\'environnement.');
  return crypto.createHash('sha256').update(config.credentialsKey).digest();
}

export function encrypt(obj: Secret) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function decrypt(enc: { iv: string; tag: string; data: string }): Secret {
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(enc.iv, 'base64'));
  d.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(enc.data, 'base64')), d.final()]).toString('utf8'));
}

/** Identifiants effectifs (environnement puis base). Usage interne uniquement. */
export async function getCredentials(p: Provider): Promise<Secret | null> {
  const e = envSecret(p);
  if (e) return e;
  const row = await one('SELECT secret FROM api_credentials WHERE provider = $1', [p]);
  if (!row) return null;
  try {
    return decrypt(row.secret);
  } catch {
    return null; // clé changée ou donnée corrompue : considéré comme non configuré
  }
}

export async function setCredentials(p: Provider, values: Secret, userId: string | null) {
  const f = PROVIDER_FIELDS[p];
  const clean: Secret = {};
  for (const k of f.fields) {
    const v = String(values[k] ?? '').trim();
    if (!v) throw new Error(`Champ requis : ${f.labels[k]}`);
    clean[k] = v;
  }
  const last = clean[f.fields[f.fields.length - 1]];
  await query(
    `INSERT INTO api_credentials (provider, secret, hint, updated_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (provider) DO UPDATE SET secret=EXCLUDED.secret, hint=EXCLUDED.hint, updated_by=EXCLUDED.updated_by, updated_at=now(),
       last_test_at=NULL, last_test_ok=NULL, last_test_message=NULL`,
    [p, JSON.stringify(encrypt(clean)), `…${last.slice(-4)}`, userId],
  );
}

export async function deleteCredentials(p: Provider) {
  await query('DELETE FROM api_credentials WHERE provider = $1', [p]);
}

export async function recordTest(p: Provider, ok: boolean, message: string) {
  await query(
    `INSERT INTO api_credentials (provider, secret, hint, last_test_at, last_test_ok, last_test_message)
     VALUES ($1, '{}'::jsonb, NULL, now(), $2, $3)
     ON CONFLICT (provider) DO UPDATE SET last_test_at=now(), last_test_ok=$2, last_test_message=$3`,
    [p, ok, message.slice(0, 500)],
  );
}

/** État public (sans secret) des identifiants. */
export async function credentialsStatus() {
  const rows = await query('SELECT provider, hint, updated_at, last_test_at, last_test_ok, last_test_message, secret FROM api_credentials');
  return PROVIDERS.map((p) => {
    const r = rows.find((x) => x.provider === p);
    const env = envSecret(p);
    const stored = !!r && r.secret && Object.keys(r.secret).length > 0;
    const last = env ? env[PROVIDER_FIELDS[p].fields.at(-1)!] : null;
    return {
      provider: p,
      origine: env ? 'environnement' : stored ? 'base_chiffree' : 'absent',
      configure: !!env || stored,
      indice: env ? `…${last!.slice(-4)}` : stored ? r.hint : null,
      modifie_le: stored ? r.updated_at : null,
      dernier_test: r?.last_test_at ? { le: r.last_test_at, ok: r.last_test_ok, message: r.last_test_message } : null,
      champs: PROVIDER_FIELDS[p].fields.map((k) => ({ cle: k, libelle: PROVIDER_FIELDS[p].labels[k] })),
      inscription: PROVIDER_FIELDS[p].inscription,
      stockage_interface_possible: config.credentialsKey.length >= 16,
    };
  });
}
