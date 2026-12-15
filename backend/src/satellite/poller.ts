/**
 * Ordonnanceur quasi temps réel, indépendant du cycle opérationnel de 15 min.
 * Toutes les SATELLITE_TICK_SECONDS (60 s), chaque source activée dont l'intervalle d'interrogation est écoulé
 * est « réservée » par une mise à jour atomique (sûr avec plusieurs instances), puis interrogée.
 * Interroger toutes les 2 min un produit acquis toutes les 10 min réduit l'attente côté plateforme ; cela ne
 * change rien au délai de mise à disposition par le fournisseur, mesuré et affiché séparément.
 */
import { config } from '../config';
import { one, query } from '../database/pool';
import { emit } from '../realtime/io';
import { getCredentials, recordTest, type Provider } from './credentials';
import * as src from './sources';
import { testEumetsat } from './eumetsat';
import { testLsasaf } from './lsasaf';
import { ProviderError } from './http';

export const PROVIDER_OF: Record<string, Provider> = {
  EUMETSAT_MTG_FIR: 'EUMETSAT',
  LSASAF_MTG_FRP: 'LSA_SAF',
};
export const providerOf = (name: string): Provider => PROVIDER_OF[name] ?? 'NASA_FIRMS';

function pollerFor(name: string): () => Promise<any> {
  if (name === 'EUMETSAT_MTG_FIR') return src.pollEumetsatFir;
  if (name === 'LSASAF_MTG_FRP') return src.pollLsasafFrp;
  if (name.startsWith('FIRMS_')) return () => src.pollFirms(name);
  throw new Error(`Source inconnue : ${name}`);
}

function availabilityFor(name: string): () => Promise<any> {
  if (name === 'EUMETSAT_MTG_FIR') return src.availabilityEumetsatFir;
  if (name === 'LSASAF_MTG_FRP') return src.availabilityLsasaf;
  return () => src.availabilityFirms(name);
}

export async function testProvider(p: Provider) {
  try {
    const msg = p === 'EUMETSAT' ? await testEumetsat() : p === 'LSA_SAF' ? await testLsasaf() : await src.testFirms();
    await recordTest(p, true, msg);
    return { ok: true, message: msg };
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    await recordTest(p, false, msg);
    return { ok: false, message: msg };
  }
}

const running = new Set<string>();

/** Interroge une source (réservation atomique sauf si force). */
export async function pollSource(name: string, force = false) {
  if (running.has(name)) return { status: 'en_cours' };
  const claim = await one(
    `UPDATE satellite_sources SET last_poll_at = now()
      WHERE name = $1 AND ($2::boolean OR (enabled AND (last_poll_at IS NULL OR last_poll_at < now() - make_interval(secs => GREATEST(poll_interval_s - 5, 10)))))
      RETURNING name`, [name, force]);
  if (!claim) return { status: 'pas_encore' };
  if (!(await getCredentials(providerOf(name)))) {
    await query(`UPDATE satellite_sources SET last_error = 'Identifiants non configurés', updated_at = now() WHERE name = $1`, [name]);
    return { status: 'non_configure' };
  }
  running.add(name);
  try {
    const r = await pollerFor(name)();
    await query(`UPDATE satellite_sources SET last_success_at = now(), consecutive_errors = 0, last_error = NULL, updated_at = now() WHERE name = $1`, [name]);
    await query(`INSERT INTO connector_status (name, configured, last_success_at, last_count) VALUES ($1,true,now(),$2)
                 ON CONFLICT (name) DO UPDATE SET configured=true, last_success_at=now(), last_count=$2, updated_at=now()`, [name, r?.nouvelles ?? 0]);
    if (r?.nouvelles || r?.produits) emit('satellite:poll', { source: name, ...r });
    return { status: 'ok', ...r };
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    await query(`UPDATE satellite_sources SET last_error_at = now(), last_error = $2, consecutive_errors = consecutive_errors + 1, updated_at = now() WHERE name = $1`, [name, msg]);
    await query(`INSERT INTO connector_status (name, configured, last_error_at, last_error) VALUES ($1,true,now(),$2)
                 ON CONFLICT (name) DO UPDATE SET last_error_at=now(), last_error=$2, updated_at=now()`, [name, msg]);
    emit('satellite:poll', { source: name, erreur: msg });
    return { status: 'erreur', message: msg, reessayable: e instanceof ProviderError ? e.retryable : undefined };
  } finally {
    running.delete(name);
  }
}

/** Contrôle de disponibilité du produit chez le fournisseur (dernier produit publié, âge, délai de publication). */
export async function checkAvailability(name: string) {
  if (!(await getCredentials(providerOf(name)))) return { disponible: null, message: 'Identifiants non configurés' };
  let res: any;
  try {
    res = await availabilityFor(name)();
  } catch (e: any) {
    res = { disponible: false, erreur: String(e?.message ?? e).slice(0, 300) };
  }
  await query(`UPDATE satellite_sources SET availability = $2, availability_checked_at = now() WHERE name = $1`, [name, JSON.stringify(res)]);
  return res;
}

async function tick() {
  const sources = await query(`SELECT name, availability_checked_at FROM satellite_sources WHERE enabled ORDER BY name`);
  for (const s of sources) {
    await pollSource(s.name).catch((e) => console.error(`[satellite] ${s.name}:`, e.message));
    if (!s.availability_checked_at || Date.now() - new Date(s.availability_checked_at).getTime() > 30 * 60_000)
      await checkAvailability(s.name).catch(() => undefined);
  }
}

let timer: NodeJS.Timeout | null = null;
let busy = false;

export function startSatellitePoller() {
  if (!config.satellite.pollerEnabled || timer) return;
  const loop = async () => {
    if (busy) return;
    busy = true;
    try { await tick(); } catch (e: any) { console.error('[satellite] tick :', e.message); } finally { busy = false; }
  };
  timer = setInterval(loop, config.satellite.tickSeconds * 1000);
  setTimeout(loop, 5000);
  console.log(`[satellite] surveillance quasi temps réel active (vérification toutes les ${config.satellite.tickSeconds} s)`);
}

export function stopSatellitePoller() {
  if (timer) clearInterval(timer);
  timer = null;
}
