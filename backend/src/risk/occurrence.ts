/**
 * Probabilité journalière d'éclosion : préparation des données pour le moteur, apprentissage, cartes du jour.
 * Les facteurs statiques viennent des grilles précalculées (factors.ts), les facteurs du jour sont calculés
 * par le moteur à partir des FWI par station (observés, ou PRÉVUS pour les jours à venir), du calendrier
 * (jours fériés, calendrier agricole par wilaya) et de l'historique des départs.
 */
import { RISK_CLASS_LABELS, type GridDef } from '@fdz/shared';
import { one, query } from '../database/pool';
import { science } from '../services/science';
import { getSetting } from '../services/settings';
import { cellOf, currentGrid, gridKey, gridWilayas, maskCells } from './factors';
import { addDays, localDay } from './forecast';

export interface TrainOptions { facteurs?: string[]; comparer?: string[]; algorithms?: string[]; mois_saison?: number[]; temoins_par_feu?: number; annees?: [number, number] }

async function selectedFactors(codes?: string[]) {
  const rows = await query(`SELECT id, code, nom, source, calcul, dynamique, derive_des_feux, statut FROM risk_factors WHERE actif ORDER BY id`);
  return codes?.length ? rows.filter((r) => codes.includes(r.code)) : rows;
}

/** Grilles des facteurs statiques ; erreur explicite si l'un n'est pas calculé pour la grille courante. */
async function staticGrids(g: GridDef, factors: any[]) {
  const out: Record<string, (number | null)[]> = {};
  const missing: string[] = [];
  for (const f of factors.filter((x) => !x.dynamique)) {
    const r = await one(`SELECT "values" FROM factor_grids WHERE factor_id = $1 AND grid_key = $2`, [f.id, gridKey(g)]);
    if (!r || f.statut !== 'calcule') missing.push(`${f.nom} (${f.statut === 'erreur' ? 'erreur de calcul' : 'non calculé'})`);
    else out[f.code] = r.values;
  }
  return { out, missing };
}

/** FWI, ISI, DC et jours sans pluie par station et par jour (observés ; prévus en complément si demandé). */
async function meteo(from: string, to: string, withForecast = false) {
  const stations = await query(`SELECT id, ST_X(geom) lon, ST_Y(geom) lat FROM weather_stations ORDER BY id`);
  const pos = new Map(stations.map((s, i) => [s.id, i]));
  const rows = await query(
    `SELECT station_id, day::text d, fwi, isi, dc, rain_24h_mm r FROM fwi_daily WHERE day BETWEEN $1::date - 60 AND $2 ORDER BY station_id, day`, [from, to]);
  const fc = withForecast ? await query(
    `SELECT station_id, valid_day::text d, fwi, isi, dc, rain_24h_mm r FROM fwi_forecast WHERE valid_day BETWEEN $1 AND $2 ORDER BY station_id, valid_day`, [from, to]) : [];
  const jours: Record<string, any[]> = {};
  const sources: Record<string, 'observe' | 'prevu'> = {};
  const byStation = new Map<string, any[]>();
  for (const r of [...rows.map((x) => ({ ...x, prevu: false })), ...fc.map((x) => ({ ...x, prevu: true }))]) {
    if (!byStation.has(r.station_id)) byStation.set(r.station_id, []);
    byStation.get(r.station_id)!.push(r);
  }
  for (const [sid, list] of byStation) {
    list.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : a.prevu ? 1 : -1));
    let dry: number | null = null, prev: string | null = null;
    const seen = new Set<string>();
    for (const r of list) {
      if (seen.has(r.d)) continue; // l'observé passe avant la prévision
      seen.add(r.d);
      const contiguous = prev !== null && addDays(prev, 1) === r.d;
      dry = r.r == null ? null : Number(r.r) >= 1 ? 0 : contiguous && dry !== null ? dry + 1 : null;
      prev = r.d;
      if (r.d < from) continue;
      (jours[r.d] ??= []).push([pos.get(sid), num(r.fwi), num(r.isi), num(r.dc), dry]);
      if (!sources[r.d] || !r.prevu) sources[r.d] = r.prevu ? 'prevu' : 'observe';
    }
  }
  return { stations: stations.map((s) => [Number(s.lon), Number(s.lat)]), jours, sources };
}
const num = (v: any) => (v == null ? null : Number(v));

async function calendar() {
  const fer = await query(`SELECT jour FROM public_holidays`);
  const agri = await query(`SELECT * FROM agricultural_calendar`);
  return {
    feries: fer.map((f) => f.jour),
    agricole: Object.fromEntries(agri.map((a) => [a.wilaya_code, { moisson_debut: a.moisson_debut, moisson_fin: a.moisson_fin, ecobuage_debut: a.ecobuage_debut, ecobuage_fin: a.ecobuage_fin }])),
  };
}

async function firesOnGrid(g: GridDef, before?: string) {
  const rows = await query(
    `SELECT ST_X(ignition_geom) lon, ST_Y(ignition_geom) lat, (COALESCE(estimated_ignition_at, first_detected_at) AT TIME ZONE 'Africa/Algiers')::date::text d, is_demo
       FROM fires WHERE confirmation_status <> 'non_confirme' AND ignition_geom IS NOT NULL ${before ? `AND COALESCE(estimated_ignition_at, first_detected_at) < $1` : ''}`,
    before ? [before] : []);
  const out = rows.map((r) => ({ idx: cellOf(g, Number(r.lon), Number(r.lat)), date: r.d, demo: r.is_demo })).filter((f) => f.idx >= 0);
  return { fires: out, isDemo: rows.length > 0 && rows.every((r) => r.is_demo) };
}

export async function trainOccurrence(o: TrainOptions, userId: string | null) {
  const st = await getSetting<any>('modele_eclosion');
  const g = await currentGrid();
  const factors = await selectedFactors(o.facteurs);
  if (!factors.length) throw new Error('Aucun facteur actif sélectionné');
  const { out: statiques, missing } = await staticGrids(g, factors);
  if (missing.length) throw new Error(`Facteurs à calculer d'abord (onglet Facteurs) : ${missing.join(', ')}`);
  const { fires, isDemo } = await firesOnGrid(g);
  const mask = maskCells(g);
  const years = fires.map((f) => Number(f.date.slice(0, 4)));
  const y0 = o.annees?.[0] ?? Math.min(...years), y1 = o.annees?.[1] ?? Math.max(...years);
  const inYears = fires.filter((f) => { const y = Number(f.date.slice(0, 4)); return y >= y0 && y <= y1; });
  const met = factors.some((f) => f.dynamique && f.source.type === 'meteo') ? await meteo(`${y0}-01-01`, `${y1}-12-31`) : { stations: [], jours: {}, sources: {} };
  const payload = {
    grid: g, cellules: mask.idx, statiques, dynamiques: factors.filter((f) => f.dynamique).map((f) => ({ code: f.code, source: f.source })),
    derives_des_feux: factors.filter((f) => f.derive_des_feux).map((f) => ({ code: f.code })),
    fires: inYears.map(({ idx, date }) => ({ idx, date })), mois_saison: o.mois_saison ?? st.mois_saison, temoins_par_feu: o.temoins_par_feu ?? st.temoins_par_feu,
    rayon_historique_m: st.rayon_historique_m, meteo: { stations: met.stations, jours: met.jours }, calendrier: await calendar(), wilayas: await gridWilayas(g),
    algorithms: o.algorithms ?? ['logreg', 'random_forest', 'xgboost', 'lightgbm'], comparer: o.comparer ?? [],
  };
  const r = await science<any>('/risk/occurrence/train', payload, 1_800_000);
  const versions = Object.fromEntries(await Promise.all(Object.keys(statiques).map(async (code) => {
    const v = await one(`SELECT fg.version FROM factor_grids fg JOIN risk_factors f ON f.id = fg.factor_id WHERE f.code = $1 AND fg.grid_key = $2`, [code, gridKey(g)]);
    return [code, v?.version];
  })));
  const best = r.models.find((m: any) => m.algorithm === r.best_algorithm);
  const model = await one(
    `INSERT INTO ml_models (kind, algorithm, version, features, missing_features, metrics, importance, params, artifact, training_summary, active, trained_by, is_demo)
     VALUES ('eclosion_journaliere',$1,$2,$3,$4,$5,$6,$7,$8,$9,false,$10,$11) RETURNING id`,
    [r.best_algorithm, new Date().toISOString().slice(0, 19), r.features, Object.keys(r.ecartes ?? {}), {
      ...best.metrics, tous_les_modeles: r.models.map((m: any) => ({ algorithm: m.algorithm, metrics: m.metrics })),
      permutation: r.permutation, comparaison: r.comparaison, colinearite: r.colinearite, fuites: r.fuites,
    }, r.importance, { grille: g, versions_facteurs: versions, base_rate: r.base_rate, calibration: r.calibration },
     r.artifact, { ...r.summary, ecartes: r.ecartes, avertissements: r.avertissements, notes: r.notes, departs_disponibles: fires.length }, userId, isDemo]);
  return { modelId: model!.id, ...r };
}

/** Produit la carte de probabilité d'éclosion pour un jour (observé ou prévu). */
export async function occurrenceMap(day: string, userId: string | null = null, modelId?: number) {
  const m = modelId ? await one(`SELECT * FROM ml_models WHERE id = $1 AND kind = 'eclosion_journaliere'`, [modelId])
    : await one(`SELECT * FROM ml_models WHERE kind = 'eclosion_journaliere' AND active ORDER BY id DESC LIMIT 1`);
  if (!m) return { ok: false, raison: 'aucun modèle d\'éclosion actif' };
  const g: GridDef = m.params.grille;
  const months: number[] = m.training_summary?.mois ?? [];
  if (months.length && !months.includes(Number(day.slice(5, 7)))) {
    return { ok: false, raison: `jour hors de la saison d'apprentissage (mois ${months.join(', ')}) : le modèle n'a rien appris pour cette période` };
  }
  const factors = await query(`SELECT id, code, nom, source, dynamique, statut FROM risk_factors WHERE code = ANY($1)`, [m.features]);
  const { out: statiques, missing } = await staticGrids(g, factors);
  if (missing.length) return { ok: false, raison: `grilles manquantes : ${missing.join(', ')}` };
  const nowVersions = await query(`SELECT f.code, fg.version FROM factor_grids fg JOIN risk_factors f ON f.id = fg.factor_id WHERE f.code = ANY($1) AND fg.grid_key = $2`, [Object.keys(statiques), gridKey(g)]);
  const changed = nowVersions.filter((v) => m.params.versions_facteurs?.[v.code] && m.params.versions_facteurs[v.code] !== v.version).map((v) => v.code);
  const met = await meteo(day, day, true);
  const { fires } = await firesOnGrid(g, `${day.slice(0, 4)}-01-01`);
  const today = localDay();
  const lead = Math.round((Date.parse(day) - Date.parse(today)) / 86400_000);
  const r = await science<any>('/risk/occurrence/predict', {
    artifact: m.artifact, jour: day, grid: g, cellules: maskCells(g).idx, statiques,
    dynamiques: factors.filter((f) => f.dynamique).map((f) => ({ code: f.code, source: f.source })),
    meteo: { stations: met.stations, jours: met.jours }, calendrier: await calendar(), wilayas: await gridWilayas(g),
    fires: fires.map(({ idx, date }) => ({ idx, date })), rayon_historique_m: (await getSetting<any>('modele_eclosion')).rayon_historique_m,
  }, 600_000);
  if (!r.ok) return { ok: false, raison: `données du jour insuffisantes : ${Object.keys(r.manque).join(', ')}` };
  const base = Number(r.base_rate);
  const meteoSrc = met.sources[day] ?? null;
  const wil = await query(`SELECT code, nom_fr FROM wilayas`);
  const names = new Map(wil.map((w) => [w.code, w.nom_fr]));
  await query(`DELETE FROM risk_maps WHERE kind = 'eclosion' AND valid_date = $1 AND base_date = $2`, [day, today]);
  const map = await one(
    `INSERT INTO risk_maps (kind, valid_date, valid_from, valid_to, grid, "values", classes, metadata, model_id, created_by, is_demo, lead_days, base_date)
     VALUES ('eclosion', $1, $1::date, $1::date + 1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [day, g, r.values, {
      breaks: [0.5, 1, 2, 5].map((k) => k * base), labels: RISK_CLASS_LABELS, unit: 'probabilité / cellule / jour',
      method: `rapport à la probabilité moyenne d'un jour de saison (${base.toExponential(2)}) : ×0,5 / ×1 / ×2 / ×5`, calibrated: true,
    }, {
      titre: `Probabilité d'éclosion ${lead === 0 ? 'du jour' : lead > 0 ? `PRÉVUE J+${lead}` : '– REJEU d\'un jour passé'} (${day})`,
      methode: `Modèle ${m.algorithm} calibré (cas-témoins, correction de prévalence) ; facteurs : ${m.features.join(', ')}`,
      meteo: meteoSrc === 'prevu' ? 'FWI PRÉVU' : meteoSrc === 'observe' ? 'FWI observé' : 'sans facteur météo',
      attendus_total: r.attendus_total,
      attendus_wilaya: Object.entries(r.attendus_wilaya).map(([w, v]) => ({ code: Number(w), nom: names.get(Number(w)), attendus: v })).sort((a: any, b: any) => b.attendus - a.attendus),
      imputees: r.imputees, resolution: `${g.step}°`, modele: m.id,
      limites: [
        'Probabilité calibrée sur les départs CONNUS : les départs non enregistrés ne sont pas représentés.',
        lead > 0 ? 'Jour à venir : facteurs météo PRÉVUS, incertitude croissante.' : null,
        changed.length ? `Facteurs recalculés depuis l'apprentissage (${changed.join(', ')}) : réentraîner le modèle.` : null,
        m.is_demo ? 'Modèle entraîné sur des incendies FICTIFS de démonstration : aucune valeur opérationnelle.' : null,
      ].filter(Boolean),
    }, m.id, userId, m.is_demo, lead, today]);
  return { ok: true, carte: map!.id, attendus_total: r.attendus_total };
}

/** Cartes d'aujourd'hui à J+3 (cycle planifié). */
export async function occurrenceMaps(now = new Date(), opts: { force?: boolean; userId?: string | null } = {}) {
  const today = localDay(now);
  const out: any[] = [];
  for (let k = 0; k <= 3; k++) {
    const d = addDays(today, k);
    const recent = await one(`SELECT id FROM risk_maps WHERE kind = 'eclosion' AND valid_date = $1 AND base_date = $2 AND created_at > now() - interval '3 hours'`, [d, today]);
    if (recent && !opts.force) { out.push({ jour: d, ok: true, carte: recent.id, inchangee: true }); continue; }
    try { out.push({ jour: d, ...(await occurrenceMap(d, opts.userId ?? null)) }); } catch (e: any) { out.push({ jour: d, ok: false, raison: e.message }); }
    if (out[0]?.raison === 'aucun modèle d\'éclosion actif') break;
  }
  return out;
}
