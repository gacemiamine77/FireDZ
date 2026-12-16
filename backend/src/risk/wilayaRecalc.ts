/**
 * « Recalculer ma wilaya » : après avoir fourni ou corrigé ses données, le responsable de wilaya rafraîchit
 * les calculs sans attendre le cycle automatique.
 *
 *  1. facteurs statiques : seules les cellules de SA wilaya sont recalculées puis fusionnées dans la grille nationale ;
 *  2. FWI observé des deux derniers jours, carte de danger du jour ;
 *  3. FWI prévu et cartes de danger prévues (inchangées si les données d'entrée n'ont pas changé) ;
 *  4. cartes de probabilité d'éclosion J0 à J+3.
 *
 * Les cartes restent nationales (même méthode, même modèle, continuité aux limites) ; le modèle, les facteurs du
 * catalogue et leurs pondérations restent du ressort des profils nationaux.
 */
import { computeFwiForecast, generateForecastDangerMaps, localDay } from './forecast';
import { computeFwiRange, generateDangerMap } from './maps';
import { computeFactor } from './factors';
import { one, query } from '../database/pool';
import { getSetting } from '../services/settings';
import { scienceAvailable, SCIENCE_REMOTE } from '../services/science';
import { emit } from '../realtime/io';
import { HttpError } from '../api/http';

type Etape = { nom: string; statut: 'ok' | 'ignore' | 'erreur'; detail?: unknown; ms: number };
const running = new Set<number>();

/** Facteurs à rafraîchir pour une wilaya : ceux nourris par des données fournies par les wilayas. */
async function factorsFor(w: number) {
  return query(
    `SELECT f.id, f.code, f.nom, f.source, EXISTS (SELECT 1 FROM factor_grids fg WHERE fg.factor_id = f.id) calcule_national,
            $1::smallint = ANY(f.wilayas_a_recalculer) en_attente
       FROM risk_factors f
      WHERE f.actif AND NOT f.dynamique
        AND (f.source->>'type' IN ('relief', 'theme', 'table')
             OR (f.source->>'type' = 'couche' AND EXISTS (SELECT 1 FROM factor_layers l WHERE l.id = (f.source->>'layer_id')::int AND l.wilaya_code = $1)))
      ORDER BY f.id`, [w]);
}

export async function recalcState(w: number) {
  const st = await getSetting<{ intervalle_min: number }>('recalcul_wilaya');
  const last = await one(`SELECT * FROM wilaya_recalculs WHERE wilaya_code = $1 ORDER BY started_at DESC LIMIT 1`, [w]);
  const facteurs = await factorsFor(w);
  const next = last && last.statut !== 'en_cours'
    ? new Date(new Date(last.started_at).getTime() + st.intervalle_min * 60_000) : null;
  return {
    wilaya: w,
    dernier: last,
    en_cours: running.has(w),
    prochain_possible: next && next > new Date() ? next.toISOString() : null,
    facteurs: facteurs.map((f) => ({ code: f.code, nom: f.nom, en_attente: f.en_attente, calcule_national: f.calcule_national })),
  };
}

/** Lance le recalcul en tâche de fond ; renvoie l'identifiant du suivi. */
export async function startRecalc(w: number, user: { id: string; fullName?: string }) {
  if (running.has(w)) throw new HttpError(409, 'Un recalcul de cette wilaya est déjà en cours');
  const s = await recalcState(w);
  if (s.prochain_possible) throw new HttpError(429, `Recalcul possible à partir de ${new Date(s.prochain_possible).toLocaleTimeString('fr-DZ', { timeZone: 'Africa/Algiers' })}`);
  const job = await one(`INSERT INTO wilaya_recalculs (wilaya_code, demande_par, demande_par_nom) VALUES ($1,$2,$3) RETURNING id`, [w, user.id, user.fullName ?? null]);
  running.add(w);
  const done = runRecalc(job!.id, w, user.id).finally(() => running.delete(w));
  return { id: job!.id, done };
}

async function runRecalc(jobId: number, w: number, userId: string) {
  const etapes: Etape[] = [];
  const step = async (nom: string, fn: () => Promise<Omit<Etape, 'nom' | 'ms'>>) => {
    const t = Date.now();
    try { etapes.push({ nom, ...(await fn()), ms: Date.now() - t }); } catch (e: any) { etapes.push({ nom, statut: 'erreur', detail: String(e.message ?? e), ms: Date.now() - t }); }
    await query(`UPDATE wilaya_recalculs SET etapes = $2 WHERE id = $1`, [jobId, JSON.stringify(etapes)]);
  };
  const now = new Date();
  const science = await scienceAvailable(SCIENCE_REMOTE ? 75_000 : 3000);

  await step('facteurs', async () => {
    const list = await factorsFor(w);
    if (!list.length) return { statut: 'ignore', detail: 'aucun facteur alimenté par les données des wilayas' };
    const res: any[] = [];
    for (const f of list) {
      if (!f.calcule_national) { res.push({ facteur: f.nom, statut: 'ignore', raison: 'premier calcul national à faire par un profil national' }); continue; }
      if (f.source.type === 'relief' && !science) { res.push({ facteur: f.nom, statut: 'ignore', raison: 'moteur scientifique arrêté' }); continue; }
      const r: any = await computeFactor(f.id, { wilaya: w });
      res.push({ facteur: f.nom, statut: r.statut, ...(r.raison ? { raison: r.raison } : {}), ...(r.erreur ? { erreur: r.erreur } : {}), ...(r.stats?.note ? { note: r.stats.note } : {}) });
    }
    return { statut: res.some((r) => r.statut === 'erreur') ? 'erreur' : res.some((r) => r.statut === 'mis_a_jour') ? 'ok' : 'ignore', detail: res };
  });
  await step('fwi_observe', async () => {
    const r = await computeFwiRange(2, now);
    return { statut: 'ok', detail: r.map((x: any) => ({ jour: x.jour, stations: x.calculees })) };
  });
  await step('carte_danger', async () => {
    const day = (await one(`SELECT max(day)::text d FROM fwi_daily`))?.d;
    if (!day) return { statut: 'ignore', detail: 'aucun FWI calculé' };
    return { statut: 'ok', detail: { carte: await generateDangerMap(day, userId), jour: day } };
  });
  await step('fwi_prevu', async () => {
    const r = await computeFwiForecast(now);
    return { statut: 'ok', detail: { stations: r.stations, jours: r.jours_calcules } };
  });
  await step('cartes_danger_prevues', async () => {
    const r = await generateForecastDangerMaps(now, userId);
    return { statut: r.some((x) => x.carte && !x.inchangee) ? 'ok' : 'ignore', detail: r };
  });
  await step('cartes_eclosion', async () => {
    if (!(await one(`SELECT id FROM ml_models WHERE kind = 'eclosion_journaliere' AND active`))) return { statut: 'ignore', detail: 'aucun modèle d\'éclosion actif' };
    if (!science) return { statut: 'ignore', detail: 'moteur scientifique arrêté' };
    const { occurrenceMaps } = await import('./occurrence');
    const r = await occurrenceMaps(now, { force: true, userId });
    return { statut: r.some((x) => x.ok) ? 'ok' : 'ignore', detail: r.map((x) => ({ jour: x.jour, ok: x.ok, ...(x.raison ? { raison: x.raison } : {}) })) };
  });

  const statut = etapes.every((e) => e.statut !== 'erreur') ? 'termine' : etapes.some((e) => e.statut === 'ok') ? 'partiel' : 'erreur';
  await query(`UPDATE wilaya_recalculs SET statut = $2, finished_at = now() WHERE id = $1`, [jobId, statut]);
  emit('layers:refresh', { kind: 'recalcul_wilaya', wilaya: w, jour: localDay(now) });
  return { statut, etapes };
}
