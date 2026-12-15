/**
 * Simulations de propagation automatiques :
 *  - relance périodique (cycle planifié) ;
 *  - relance sur ÉVÉNEMENT : vent mesuré qui s'écarte nettement du vent utilisé par la dernière simulation,
 *    ou nouveau périmètre observé.
 * Chaque événement examiné est journalisé (propagation_events) avec la décision prise, relance ou non.
 * Les résultats restent des SIMULATIONS : aucune n'est présentée comme surface brûlée.
 */
import { one, query } from '../database/pool';
import { emit } from '../realtime/io';
import { runSimulations } from '../modules/simulations.routes';
import { broadcastNotifications, createNotification } from './notifications';
import { scienceAvailable, SCIENCE_REMOTE } from './science';
import { getSetting } from './settings';

export interface PropagationAutoSettings {
  relance_evenement: boolean;
  ecart_direction_deg: number;
  ecart_vitesse_kmh: number;
  vent_calme_kmh: number;
  delai_min_minutes: number;
  rayon_station_km: number;
  recalage_automatique: boolean;
}

/** Écart angulaire (0–180°) entre deux directions. */
export const angleDiff = (a: number, b: number) => Math.abs((((a - b) % 360) + 540) % 360 - 180);

/** Vent que la simulation supposait à l'instant t : dernière valeur de la série ≤ t, sinon l'état initial. */
export function expectedWind(vent: any, t: Date): { kmh: number; from: number; origine: string } | null {
  if (!vent?.initial || vent.initial.kmh == null || vent.initial.from == null) return null;
  let cur = { kmh: Number(vent.initial.kmh), from: Number(vent.initial.from), origine: 'état initial' };
  for (const p of vent.serie ?? []) {
    if (Date.parse(p.at) > t.getTime()) break;
    cur = { kmh: Number(p.kmh), from: Number(p.from), origine: p.origine === 'observation' ? 'mesure' : p.origine === 'saisie' ? 'saisie opérateur' : 'prévision' };
  }
  return cur;
}

/** Décide si un vent mesuré justifie une relance (fonction pure, testée). */
export function windShiftDecision(expected: { kmh: number; from: number } | null, obs: { kmh: number; from: number | null }, s: PropagationAutoSettings) {
  if (!expected) return { relancer: false, raison: 'vent de la simulation inconnu' };
  const dv = obs.kmh - expected.kmh;
  const parts: string[] = [];
  if (Math.abs(dv) >= s.ecart_vitesse_kmh) parts.push(`vitesse ${Math.round(expected.kmh)} → ${Math.round(obs.kmh)} km/h`);
  // la direction n'a de sens que si le vent n'est pas calme
  if (obs.from != null && Math.max(obs.kmh, expected.kmh) >= s.vent_calme_kmh && Math.min(obs.kmh, expected.kmh) >= s.vent_calme_kmh) {
    const da = angleDiff(obs.from, expected.from);
    if (da >= s.ecart_direction_deg) parts.push(`direction ${Math.round(expected.from)}° → ${Math.round(obs.from)}° (écart ${Math.round(da)}°)`);
  }
  return parts.length ? { relancer: true, raison: parts.join(', ') } : { relancer: false, raison: 'écart sous les seuils' };
}

const running = new Set<string>();

/**
 * Lance la simulation automatique d'un incendie : depuis le dernier périmètre observé (ou l'éclosion),
 * horizons +1 h, +2 h, +6 h ; modèle hybride calé en plus si au moins 2 périmètres observés.
 */
export async function autoSimulate(fireId: string, trigger: 'automatique' | 'evenement', reason?: string, now = new Date()) {
  const f = await one(
    `SELECT f.id, f.code, f.is_demo, f.wilaya_code, (SELECT max(observed_at) FROM fire_perimeters p WHERE p.fire_id = f.id) last_perim,
            (SELECT count(*)::int FROM fire_perimeters p WHERE p.fire_id = f.id) n_perim
       FROM fires f WHERE f.id = $1`, [fireId]);
  if (!f) return null;
  const since = f.last_perim ? Math.max(0, Math.round((now.getTime() - new Date(f.last_perim).getTime()) / 60000)) : 0;
  if (since > 24 * 60) return { ignore: 'périmètre de plus de 24 h' };
  const st = await getSetting<PropagationAutoSettings>('propagation_auto');
  const models = ['rothermel_mtt', ...(st.recalage_automatique && f.n_perim >= 2 ? ['hybride_calibre'] : [])];
  const horizons = [since + 60, since + 120, since + 360];
  const r = await runSimulations(f.id, {
    models, horizons_min: horizons, ensemble_members: 5, start_from: f.last_perim ? 'dernier_perimetre' : 'eclosion',
    backtest: false, weather: {}, moisture: {}, resolution_m: 60, ensemble: {},
  } as any, null, trigger);
  const simId = r.simulationIds[0];
  // Enjeux dans la zone potentiellement atteinte à +2 h (simulation de base)
  const exposed = await query(
    `SELECT DISTINCT s.nom, s.categorie FROM simulated_perimeters p JOIN sensitive_sites s ON ST_Intersects(p.geom, s.geom)
      WHERE p.simulation_id = $1 AND p.horizon_min = $2`, [simId, since + 120]);
  if (exposed.length || trigger === 'evenement') {
    const n = await createNotification({
      level: exposed.length ? 'alerte' : 'vigilance', wilayaCode: f.wilaya_code,
      title: trigger === 'evenement'
        ? `${f.code} – simulation relancée (${reason ?? 'événement'})${exposed.length ? ` : ${exposed.length} enjeu(x) sous 2 h` : ''}`
        : `${f.code} – enjeux potentiellement atteints sous 2 h (simulation)`,
      body: `${exposed.length ? `${exposed.length} enjeu(x) dans la zone potentiellement atteignable : ${exposed.slice(0, 5).map((e) => e.nom).join(', ')}. ` : 'Aucun enjeu recensé dans la zone potentiellement atteignable à +2 h. '}Résultat de SIMULATION, à confirmer par les observations.`,
      recommendedActions: ['Consulter la nouvelle simulation et ses hypothèses', 'Vérifier sur le terrain'], isDemo: f.is_demo,
    });
    broadcastNotifications([n]);
  }
  return { simulation: simId, modeles: models, enjeux: exposed.length };
}

async function logEvent(fireId: string, kind: 'vent' | 'perimetre', decision: string, detail: any, simulationId: string | null = null) {
  await query(
    `INSERT INTO propagation_events (fire_id, kind, decision, detail, simulation_id, is_demo) VALUES ($1,$2,$3,$4,$5,(SELECT is_demo FROM fires WHERE id = $1))`,
    [fireId, kind, decision, detail, simulationId]);
  emit('fire:upsert', { id: fireId, propagation_event: decision });
}

/** Lance la relance en arrière-plan (sans bloquer la requête qui a apporté l'événement). */
function relaunch(fireId: string, kind: 'vent' | 'perimetre', detail: any) {
  if (running.has(fireId)) return logEvent(fireId, kind, 'deja_en_cours', detail);
  running.add(fireId);
  const p = (async () => {
    try {
      if (!(await scienceAvailable(SCIENCE_REMOTE ? 75_000 : 3000))) return await logEvent(fireId, kind, 'moteur_indisponible', detail);
      const r = await autoSimulate(fireId, 'evenement', detail.raison);
      await logEvent(fireId, kind, 'relance', { ...detail, ...(r ?? {}) }, (r as any)?.simulation ?? null);
    } catch (e: any) {
      await logEvent(fireId, kind, 'echec', { ...detail, erreur: String(e.message ?? e) }).catch(() => undefined);
    } finally { running.delete(fireId); }
  })();
  pending.add(p); p.finally(() => pending.delete(p));
  return p;
}
const pending = new Set<Promise<unknown>>();
/** Pour les tests : attend la fin des relances en arrière-plan. */
export const settlePropagation = () => Promise.allSettled([...pending]);

async function tooRecent(fireId: string, minutes: number) {
  const last = await one(`SELECT created_at FROM simulations WHERE fire_id = $1 AND status <> 'echec' ORDER BY created_at DESC LIMIT 1`, [fireId]);
  return last && Date.now() - new Date(last.created_at).getTime() < minutes * 60_000 ? last.created_at : null;
}

/**
 * Appelé à chaque observation météo enregistrée (saisie, CSV, station automatique).
 * Pour chaque incendie actif dont cette station est la station de référence (ou la plus proche, à défaut),
 * compare le vent mesuré au vent supposé par la dernière simulation à cette heure.
 */
export async function onWeatherObservation(stationId: string, observedAt: Date, v: { wind_speed_kmh?: number | null; wind_dir_deg?: number | null }) {
  if (v.wind_speed_kmh == null) return;
  if (Date.now() - observedAt.getTime() > 2 * 3600_000) return; // mesure ancienne (import d'historique) : pas de relance
  const st = await getSetting<PropagationAutoSettings>('propagation_auto');
  if (!st.relance_evenement) return;
  const fires = await query(
    `SELECT f.id, f.code, s.code station, ST_Distance(s.geom::geography, f.ignition_geom::geography) / 1000 km,
            (SELECT json_build_object('id', x.id, 'created_at', x.created_at, 'vent', x.inputs_summary->'vent')
               FROM simulations x WHERE x.fire_id = f.id AND x.status <> 'echec' ORDER BY x.created_at DESC LIMIT 1) sim
       FROM fires f JOIN weather_stations s ON s.id = $1
      WHERE f.status = 'actif' AND NOT f.is_historical AND ST_DWithin(s.geom::geography, f.ignition_geom::geography, $2)`,
    [stationId, st.rayon_station_km * 1000]);
  for (const f of fires) {
    if (!f.sim) continue; // aucune simulation encore : le cycle planifié s'en charge
    const ref = f.sim.vent?.station_ref;
    if (ref && ref !== f.station) continue; // une autre station sert de référence à ce feu
    const exp = expectedWind(f.sim.vent, observedAt);
    const d = windShiftDecision(exp, { kmh: Number(v.wind_speed_kmh), from: v.wind_dir_deg == null ? null : Number(v.wind_dir_deg) }, st);
    const detail = {
      station: f.station, distance_km: Math.round(f.km * 10) / 10, mesure: { at: observedAt.toISOString(), kmh: v.wind_speed_kmh, from: v.wind_dir_deg },
      suppose: exp, simulation_precedente: f.sim.id, raison: d.raison,
    };
    if (!d.relancer) {
      // on ne journalise que les écarts notables pour ne pas noyer le journal (une mesure toutes les 10 min)
      continue;
    }
    const recent = await tooRecent(f.id, st.delai_min_minutes);
    if (recent) { await logEvent(f.id, 'vent', 'trop_recent', { ...detail, derniere_simulation: recent }); continue; }
    await relaunch(f.id, 'vent', { ...detail, raison: `changement de vent : ${d.raison}` });
  }
}

/** Appelé à chaque nouveau périmètre observé (terrain, drone, satellite, saisie). */
export async function onNewPerimeter(fireId: string, observedAt: Date, source: string) {
  const st = await getSetting<PropagationAutoSettings>('propagation_auto');
  if (!st.relance_evenement) return;
  const f = await one(`SELECT status, is_historical FROM fires WHERE id = $1`, [fireId]);
  if (!f || f.status !== 'actif' || f.is_historical) return;
  if (Date.now() - observedAt.getTime() > 24 * 3600_000) return;
  const detail = { perimetre: { observe_a: observedAt.toISOString(), source }, raison: `nouveau périmètre observé (${source})` };
  const recent = await tooRecent(fireId, 2); // anti-rafale : plusieurs périmètres saisis d'affilée
  if (recent) return logEvent(fireId, 'perimetre', 'trop_recent', { ...detail, derniere_simulation: recent });
  return relaunch(fireId, 'perimetre', detail);
}
