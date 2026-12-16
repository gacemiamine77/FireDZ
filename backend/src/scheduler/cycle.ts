/**
 * Cycle opérationnel planifié (15 min par défaut).
 * Idempotence : chaque cycle est identifié par son créneau (slot_key) ; une contrainte UNIQUE
 * empêche toute double exécution, y compris après redémarrage ou avec plusieurs instances.
 * Chaque étape est isolée : l'échec d'une source n'interrompt pas les autres.
 */
import { fetchOpenMeteo } from '../integrations/openMeteo';
import { computeFwiForecast, generateForecastDangerMaps } from '../risk/forecast';
import { config } from '../config';
import { one, query } from '../database/pool';
import { emit } from '../realtime/io';
import { getSetting } from '../services/settings';
import { recomputeAlert } from '../alerts/engine';
import { tx } from '../database/pool';
import { fillDemoWeather, fillDemoForecasts } from '../services/demoWeather';
import { computeFwiRange, generateDangerMap, generateRiskMap } from '../risk/maps';
import { scienceAvailable, SCIENCE_REMOTE } from '../services/science';
import { autoSimulate } from '../services/propagationAuto';
import { broadcastNotifications, createNotification } from '../services/notifications';

type Step = { name: string; status: 'ok' | 'skipped' | 'error'; detail?: unknown; ms: number };

export function slotKey(d: Date, minutes: number) {
  const slot = Math.floor(d.getTime() / (minutes * 60000)) * minutes * 60000;
  return new Date(slot).toISOString();
}

export async function connector(name: string, configured: boolean, fn: () => Promise<any>) {
  if (!configured) {
    await query(`INSERT INTO connector_status (name, configured) VALUES ($1,false)
                 ON CONFLICT (name) DO UPDATE SET configured=false, updated_at=now()`, [name]);
    return { status: 'skipped' as const, detail: 'non configuré' };
  }
  try {
    const r = await fn();
    await query(`INSERT INTO connector_status (name, configured, last_success_at, last_count) VALUES ($1,true,now(),$2)
                 ON CONFLICT (name) DO UPDATE SET configured=true, last_success_at=now(), last_count=$2, updated_at=now()`,
      [name, r?.nouvelles ?? null]);
    return { status: 'ok' as const, detail: r };
  } catch (e: any) {
    await query(`INSERT INTO connector_status (name, configured, last_error_at, last_error) VALUES ($1,true,now(),$2)
                 ON CONFLICT (name) DO UPDATE SET last_error_at=now(), last_error=$2, updated_at=now()`, [name, String(e.message ?? e)]);
    return { status: 'error' as const, detail: String(e.message ?? e) };
  }
}

export async function runCycle(now = new Date(), force = false) {
  const key = force ? `manual:${now.toISOString()}` : slotKey(now, config.scheduler.intervalMinutes);
  const run = await one(`INSERT INTO job_runs (job_name, slot_key) VALUES ('cycle_operationnel', $1) ON CONFLICT DO NOTHING RETURNING id`, [key]);
  if (!run) return { skipped: true, slot: key };
  const steps: Step[] = [];
  const step = async (name: string, fn: () => Promise<{ status: Step['status']; detail?: unknown }>) => {
    const t = Date.now();
    try {
      const r = await fn();
      steps.push({ name, ...r, ms: Date.now() - t });
    } catch (e: any) {
      steps.push({ name, status: 'error', detail: String(e.message ?? e), ms: Date.now() - t });
    }
    await query('UPDATE job_runs SET steps = $2 WHERE id = $1', [run.id, JSON.stringify(steps)]);
  };

  await step('meteo_onm', async () => connector('ONM', !!config.onm.url, async () => { throw new Error('Connecteur ONM : API non documentée, adaptateur à implémenter'); }));
  await step('meteo_demo', async () => {
    if (!config.demoMode) return { status: 'skipped', detail: 'DEMO_MODE=false' };
    return { status: 'ok', detail: { observations_synthetiques: await fillDemoWeather(6, now), previsions_synthetiques: await fillDemoForecasts(now) } };
  });
  // Détections satellitaires : traitées en continu par l'ordonnanceur quasi temps réel (satellite/poller.ts), hors de ce cycle.
  await step('stations_hors_ligne', async () => {
    const { offline_after_min } = await getSetting('stations');
    const rows = await query(
      `UPDATE weather_stations SET status = 'hors_ligne'
        WHERE status = 'operationnel' AND (last_seen_at IS NULL OR last_seen_at < now() - make_interval(mins => $1))
        RETURNING code, is_demo`, [offline_after_min]);
    if (rows.length) {
      const n = await createNotification({ level: 'vigilance', title: `${rows.length} station(s) météo hors ligne`, body: rows.map((r) => r.code).join(', '), isDemo: rows.every((r) => r.is_demo) });
      broadcastNotifications([n]);
    }
    return { status: 'ok', detail: { passees_hors_ligne: rows.length } };
  });
  await step('rescoring_alertes_ouvertes', async () => {
    const open = await query(`SELECT id FROM alerts WHERE status IN ('nouvelle','attente_verification','en_verification') AND last_observed_at > now() - interval '48 hours'`);
    for (const a of open) { const notes = await tx((c) => recomputeAlert(a.id, c)); broadcastNotifications(notes); }
    return { status: 'ok', detail: { alertes: open.length } };
  });
  // Observations des stations synoptiques (messages SYNOP), avant le calcul du FWI
  await step('observations_synop', async () => {
    const st = await getSetting<any>('observations_synop');
    const last = await one(`SELECT last_success_at FROM connector_status WHERE name = 'SYNOP'`);
    if (st.actif && last?.last_success_at && now.getTime() - new Date(last.last_success_at).getTime() < st.intervalle_h * 3600_000 - 60_000) {
      return { status: 'skipped', detail: `dernière récupération il y a moins de ${st.intervalle_h} h` };
    }
    const { fetchSynop } = await import('../integrations/synop');
    return connector('SYNOP', !!st.actif, () => fetchSynop(now));
  });
  let newDanger = false;
  await step('fwi_journalier', async () => {
    const r = await computeFwiRange(2, now);
    return { status: 'ok', detail: r.map((x) => ({ jour: x.jour, stations: x.calculees, sans_obs: x.sans_observation.length })) };
  });
  await step('carte_danger', async () => {
    const day = (await one(`SELECT max(day)::text d FROM fwi_daily`))?.d;
    if (!day) return { status: 'skipped', detail: 'aucun FWI' };
    const ex = await one(`SELECT id FROM risk_maps WHERE kind = 'danger' AND valid_date = $1`, [day]);
    if (ex) return { status: 'skipped', detail: `carte du ${day} déjà produite` };
    const id = await generateDangerMap(day, null);
    newDanger = true;
    return { status: 'ok', detail: { carte: id, jour: day } };
  });
  // Prévisions : source ouverte (si activée et échéance de rafraîchissement atteinte), puis FWI prévu et cartes J+1…J+n
  await step('previsions_open_meteo', async () => {
    const fs = await getSetting<any>('meteo_previsions');
    const last = await one(`SELECT last_success_at FROM connector_status WHERE name = 'Open-Meteo'`);
    if (fs.open_meteo.actif && last?.last_success_at && now.getTime() - new Date(last.last_success_at).getTime() < fs.open_meteo.intervalle_h * 3600_000 - 60_000) {
      return { status: 'skipped', detail: `dernière récupération il y a moins de ${fs.open_meteo.intervalle_h} h` };
    }
    return connector('Open-Meteo', !!fs.open_meteo.actif, () => fetchOpenMeteo(now));
  });
  await step('fwi_prevu', async () => {
    const r = await computeFwiForecast(now);
    return { status: 'ok', detail: { stations: r.stations, jours: r.jours_calcules, sans_ancrage: r.sans_ancrage.length, incompletes: r.incompletes.length } };
  });
  await step('cartes_danger_prevues', async () => {
    const r = await generateForecastDangerMaps(now);
    return { status: r.some((x) => x.carte && !x.inchangee) ? 'ok' : 'skipped', detail: r };
  });
  await step('cartes_eclosion', async () => {
    const active = await one(`SELECT id FROM ml_models WHERE kind = 'eclosion_journaliere' AND active`);
    if (!active) return { status: 'skipped', detail: 'aucun modèle d\'éclosion actif' };
    if (!(await scienceAvailable(SCIENCE_REMOTE ? 75_000 : 3000))) return { status: 'skipped', detail: 'moteur scientifique arrêté' };
    const { occurrenceMaps } = await import('../risk/occurrence');
    const r = await occurrenceMaps(now);
    return { status: r.some((x) => x.ok && !x.inchangee) ? 'ok' : 'skipped', detail: r };
  });
  // Bulletin de danger pour la population : préparé automatiquement, diffusé SEULEMENT après validation humaine
  await step('bulletin_danger', async () => {
    const st = await getSetting<any>('risk_bulletins');
    if (!st.generation_automatique) return { status: 'skipped', detail: 'génération automatique désactivée' };
    const { generateBulletin } = await import('../population/bulletins');
    const r = await generateBulletin().catch((e) => ({ erreur: e.message }));
    if ('erreur' in r) return { status: 'skipped', detail: r.erreur };
    return { status: r.deja ? 'skipped' : 'ok', detail: r.deja ? 'bulletin déjà préparé pour cette carte' : { bulletin: r.id, statut: 'attente_validation' } };
  });
  await step('carte_risque', async () => {
    if (!newDanger) return { status: 'skipped', detail: 'pas de nouvelle carte de danger' };
    const sus = await one(`SELECT 1 FROM ml_models WHERE active AND kind = 'susceptibilite'`);
    if (!sus) return { status: 'skipped', detail: 'aucun modèle de susceptibilité actif' };
    return { status: 'ok', detail: { carte: await generateRiskMap(null) } };
  });
  await step('simulations', async () => {
    if (!(await scienceAvailable(SCIENCE_REMOTE ? 75_000 : 3000))) return { status: 'skipped', detail: 'moteur scientifique arrêté' };
    const fires = await query(
      `SELECT f.id, f.code FROM fires f WHERE f.status = 'actif' AND NOT f.is_historical
          AND NOT EXISTS (SELECT 1 FROM simulations s WHERE s.fire_id = f.id AND s.trigger IN ('automatique', 'evenement') AND s.created_at > now() - interval '55 minutes')`);
    const done = [];
    for (const f of fires) done.push({ feu: f.code, ...(await autoSimulate(f.id, 'automatique', undefined, now)) });
    return { status: 'ok', detail: done };
  });
  await step('diffusion', async () => { emit('layers:refresh', { at: new Date().toISOString() }); return { status: 'ok' }; });

  const status = steps.some((s) => s.status === 'error') ? 'partial' : 'success';
  await query(`UPDATE job_runs SET status = $2, finished_at = now() WHERE id = $1`, [run.id, status]);
  return { skipped: false, slot: key, status, steps };
}

let timer: NodeJS.Timeout | null = null;

export function startScheduler() {
  if (!config.scheduler.enabled) return;
  // Reprise après interruption : les cycles « running » trop anciens sont marqués en échec.
  query(`UPDATE job_runs SET status='failed', error='Interrompu (redémarrage)', finished_at=now()
          WHERE status='running' AND started_at < now() - interval '30 minutes'`).catch(() => {});
  const tick = () => runCycle().catch((e) => console.error('[scheduler]', e));
  setTimeout(tick, 5_000);
  timer = setInterval(tick, 60_000); // vérifie chaque minute ; un seul cycle par créneau grâce à slot_key
  console.log(`[scheduler] cycle toutes les ${config.scheduler.intervalMinutes} min`);
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
}
