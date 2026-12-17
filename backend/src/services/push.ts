/**
 * Notifications push mobiles via le service Expo (qui s'appuie sur Firebase Cloud Messaging pour Android).
 * Désactivé tant que EXPO_PUSH_ENABLED n'est pas « true » : l'envoi est alors marqué « non_configure »
 * et les applications utilisent le mécanisme alternatif (interrogation périodique de /api/public/notices).
 */
import { query } from '../database/pool';

const ENABLED = process.env.EXPO_PUSH_ENABLED === 'true';
const ACCESS_TOKEN = process.env.EXPO_ACCESS_TOKEN ?? '';

export interface PushTarget { audience: 'public' | 'personnel'; wilayaCode?: number | null; commune?: string | null; roles?: string[] | null }

export async function selectTokens(t: PushTarget) {
  if (t.audience === 'public') {
    // Un téléphone citoyen suit une ou plusieurs wilayas (choisies par l'utilisateur) ; sans choix, il reçoit tout.
    return query(`SELECT token, lang FROM push_tokens WHERE profile = 'citizen'
                    AND ($1::smallint IS NULL OR (wilaya_code IS NULL AND (wilaya_codes IS NULL OR cardinality(wilaya_codes) = 0))
                         OR wilaya_code = $1 OR $1 = ANY (wilaya_codes))
                    AND ($2::text IS NULL OR commune IS NULL OR lower(commune) = lower($2))`, [t.wilayaCode ?? null, t.commune ?? null]);
  }
  return query(`SELECT p.token, p.lang FROM push_tokens p JOIN users u ON u.id = p.user_id
                 WHERE u.active AND ($1::text[] IS NULL OR u.role::text = ANY($1))
                   AND ($2::smallint IS NULL OR u.wilaya_code IS NULL OR u.wilaya_code = $2)`, [t.roles ?? null, t.wilayaCode ?? null]);
}

type PushMsg = { title: string; body: string; title_ar?: string | null; body_ar?: string | null; data?: Record<string, unknown> };

/** Envoi à plusieurs cibles (ex. toutes les wilayas d'une zone) sans doublon de destinataire. */
export async function sendPushMulti(targets: PushTarget[], msg: PushMsg) {
  const seen = new Map<string, any>();
  for (const t of targets) for (const k of await selectTokens(t)) seen.set(k.token, k);
  return sendToTokens([...seen.values()], msg);
}

/** Envoi aux téléphones de comptes précis (ex. le télépilote d'une mission). */
export async function sendPushToUsers(userIds: string[], msg: PushMsg) {
  if (!userIds.length) return { canal: 'push', statut: 'sans_destinataire', destinataires: 0 };
  return sendToTokens(await query(`SELECT p.token, p.lang FROM push_tokens p JOIN users u ON u.id = p.user_id WHERE u.active AND p.user_id = ANY($1::uuid[])`, [userIds]), msg);
}

export async function sendPush(target: PushTarget, msg: PushMsg) {
  return sendToTokens(await selectTokens(target), msg);
}

async function sendToTokens(tokens: { token: string; lang: string }[], msg: PushMsg) {
  if (!ENABLED) return { canal: 'push', statut: 'non_configure', destinataires: tokens.length };
  let ok = 0, ko = 0;
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100).map((t) => ({
      to: t.token, sound: 'default', priority: 'high', channelId: 'alertes',
      title: t.lang === 'ar' && msg.title_ar ? msg.title_ar : msg.title,
      body: t.lang === 'ar' && msg.body_ar ? msg.body_ar : msg.body, data: msg.data ?? {},
    }));
    try {
      const r = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(ACCESS_TOKEN ? { Authorization: `Bearer ${ACCESS_TOKEN}` } : {}) },
        body: JSON.stringify(chunk), signal: AbortSignal.timeout(20_000),
      });
      const j: any = await r.json();
      for (const t of j.data ?? []) (t.status === 'ok' ? ok++ : ko++);
    } catch { ko += chunk.length; }
  }
  return { canal: 'push', statut: ko ? (ok ? 'partiel' : 'echec') : 'envoye', destinataires: tokens.length, ok, echecs: ko };
}
