/**
 * Client du moteur scientifique Python (scientific/service). Si le service est arrêté, les fonctions
 * lèvent ScienceUnavailable : la plateforme reste utilisable et l'interface l'indique clairement.
 */
import { HttpError } from '../api/http';

export const SCIENCE_URL = (process.env.SCIENCE_URL ?? 'http://localhost:8001').trim().replace(/\/+$/, '');
/** Moteur hébergé ailleurs (ex. Render) : il peut être en veille et mettre ~1 min à répondre. */
export const SCIENCE_REMOTE = !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(SCIENCE_URL);

export class ScienceUnavailable extends HttpError {
  constructor(msg: string) {
    super(503, SCIENCE_REMOTE
      ? `Moteur scientifique distant injoignable (${msg}) : il est peut-être en veille ou en redémarrage chez l'hébergeur – réessayer dans une à deux minutes ; sinon vérifier le service et SCIENCE_URL`
      : `Moteur scientifique indisponible (${msg}) : lancer « npm run science » ou vérifier SCIENCE_URL`);
  }
}

export async function science<T = any>(path: string, body?: unknown, timeoutMs = 300_000): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${SCIENCE_URL}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(process.env.SCIENCE_TOKEN ? { 'X-Science-Token': process.env.SCIENCE_TOKEN } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e: any) {
    throw new ScienceUnavailable(e?.cause?.code ?? e?.message ?? 'connexion impossible');
  }
  return parseResponse<T>(res);
}

/** Message lisible quand le moteur répond en erreur : une réponse 5xx VIDE signifie qu'il s'est arrêté en route. */
function errorMessage(status: number, data: any) {
  const detail = data?.detail;
  if (typeof detail === 'string' && detail.trim()) return detail;
  if (Array.isArray(data?.missing)) return `Paramètres manquants : ${data.missing.join(', ')}`;
  if (status >= 500 && (data == null || (typeof data === 'object' && !Object.keys(data).length)))
    return `le moteur scientifique s'est interrompu sans réponse (code ${status}) : redémarrage ou manque de mémoire chez l'hébergeur – réessayer ; si cela se répète, consulter les journaux du service scientifique`;
  return JSON.stringify(detail ?? data);
}

const tokenHeader = (): Record<string, string> => (process.env.SCIENCE_TOKEN ? { 'X-Science-Token': process.env.SCIENCE_TOKEN } : {});

async function parseResponse<T>(res: Response): Promise<T> {
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { detail: text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) }; }
  if (!res.ok) throw new HttpError(res.status === 404 ? 404 : res.status >= 500 ? 502 : 422, errorMessage(res.status, data), data);
  return data as T;
}

/** Envoi d'un fichier du disque, en flux (jamais entièrement en mémoire). */
export async function scienceUploadFile<T = any>(path: string, filePath: string, timeoutMs = 900_000): Promise<T> {
  const { createReadStream } = await import('node:fs');
  const { Readable } = await import('node:stream');
  let res: Response;
  try {
    res = await fetch(`${SCIENCE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', ...tokenHeader() },
      body: Readable.toWeb(createReadStream(filePath)) as any,
      duplex: 'half',
      signal: AbortSignal.timeout(timeoutMs),
    } as RequestInit);
  } catch (e: any) {
    throw new ScienceUnavailable(e?.cause?.code ?? e?.message ?? 'connexion impossible');
  }
  return parseResponse<T>(res);
}

export async function scienceDelete(path: string) {
  try { await fetch(`${SCIENCE_URL}${path}`, { method: 'DELETE', headers: tokenHeader(), signal: AbortSignal.timeout(30_000) }); } catch { /* nettoyage au mieux */ }
}

export async function scienceAvailable(timeoutMs = 3000) {
  return (await scienceProbe(timeoutMs)).ok;
}

/** Test détaillé : la cause exacte aide à corriger (adresse, veille, jeton, construction échouée…). */
export async function scienceProbe(timeoutMs = SCIENCE_REMOTE ? 75_000 : 5000): Promise<{ ok: boolean; erreur: string | null; aide: string | null; duree_ms: number }> {
  const t0 = Date.now();
  const tok = process.env.SCIENCE_TOKEN ? { 'X-Science-Token': process.env.SCIENCE_TOKEN } : undefined;
  try {
    const h = await fetch(`${SCIENCE_URL}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!h.ok) {
      return { ok: false, duree_ms: Date.now() - t0, erreur: `HTTP ${h.status} sur ${SCIENCE_URL}/health`,
        aide: h.status === 404 ? 'Adresse joignable mais ce n\'est pas le moteur scientifique : vérifier SCIENCE_URL (adresse exacte du service Python, sans « / » final).'
          : 'Le service répond avec une erreur : consulter ses journaux (Logs) chez l\'hébergeur.' };
    }
    // Jeton : une route protégée doit répondre autre chose que 401
    const e = await fetch(`${SCIENCE_URL}/engines`, { headers: tok, signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (e?.status === 401) return { ok: false, duree_ms: Date.now() - t0, erreur: 'Jeton refusé (401)',
      aide: 'SCIENCE_TOKEN différent entre la plateforme et le moteur : donner la même valeur aux deux services (Environment), puis redémarrer.' };
    return { ok: true, erreur: null, aide: null, duree_ms: Date.now() - t0 };
  } catch (err: any) {
    const code = err?.cause?.code ?? err?.name ?? '';
    const msg = `${code || err?.message || 'connexion impossible'}`;
    let aide: string;
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') aide = `Nom d'hôte inconnu : l'adresse ${SCIENCE_URL} n'existe pas. Copier l'adresse exacte affichée en haut de la page du service Python (Render → Dashboard).`;
    else if (code === 'TimeoutError' || code === 'AbortError') aide = SCIENCE_REMOTE
      ? `Pas de réponse en ${Math.round(timeoutMs / 1000)} s. Service en veille, en cours de construction ou en échec : ouvrir ${SCIENCE_URL}/health dans le navigateur, attendre 1 à 2 min, puis consulter Events / Logs du service Python.`
      : 'Pas de réponse : le service Python est-il démarré ?';
    else aide = SCIENCE_REMOTE
      ? `Service injoignable : vérifier qu'il est « Live » chez l'hébergeur (sa construction peut avoir échoué : voir ses Logs) et que SCIENCE_URL est exacte.`
      : 'Service Python arrêté. Installer : « npm run science:setup », puis démarrer : « npm run science » (ou « npm run dev » qui le lance avec le reste). Vérifier ensuite : « npm run science:check ».';
    return { ok: false, erreur: msg, aide, duree_ms: Date.now() - t0 };
  }
}
