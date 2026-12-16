import { Router } from 'express';
import { z } from 'zod';
import { NATIONAL_GRID } from '@fdz/shared';
import { ah, HttpError, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { science } from '../services/science';
import { scopeOf } from '../services/territory';
import { computeFwiRange, generateDangerMap, generateRiskMap, isoDay, NOON_UTC_HOUR, zonalStats } from '../risk/maps';

export const riskRouter = Router();

// ----------------- FWI -----------------
riskRouter.get('/fwi', requirePerm('resources.read'), ah(async (req, res) => {
  const day = req.query.day ? String(req.query.day) : (await one(`SELECT max(day)::text d FROM fwi_daily`))?.d;
  res.json({ day, stations: day ? await query(
    `SELECT s.code, s.nom, s.type, ST_X(s.geom) lon, ST_Y(s.geom) lat, f.*
       FROM fwi_daily f JOIN weather_stations s ON s.id = f.station_id WHERE f.day = $1 ORDER BY f.fwi DESC`, [day]) : [] });
}));

riskRouter.post('/fwi/compute', requirePerm('risk.manage'), ah(async (req, res) => {
  const { days } = parse(z.object({ days: z.number().int().min(1).max(60).default(7) }), req.body ?? {});
  const r = await computeFwiRange(days);
  await audit(req, 'risk.fwi_compute', 'fwi', null, { days });
  res.json(r);
}));

/**
 * « Pourquoi pas de FWI ? » – pour chaque station, ce qui manque au calcul du jour :
 * observation proche de midi (11 UTC ± 3 h) avec température, humidité et vent ; pluie 24 h ; FWI observé ;
 * prévisions reçues et FWI prévu (qui part du FWI observé : une station SANS observation n'a pas de FWI prévu).
 */
riskRouter.get('/fwi/diagnostic', requirePerm('alerts.read'), ah(async (req, res) => {
  const { localDay } = await import('../risk/forecast');
  const q = parse(z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }), req.query);
  const day = q.day ?? localDay(new Date());
  const noon = `${day}T${String(NOON_UTC_HOUR).padStart(2, '0')}:00:00Z`;
  const scope = await scopeOf(req);
  const rows = await query(
    `SELECT s.id, s.code, s.nom, s.type, s.wmo_id, s.status, s.wilaya_code, s.is_demo,
            (SELECT max(observed_at) FROM weather_observations o WHERE o.station_id = s.id) derniere_obs,
            (SELECT count(*)::int FROM weather_observations o WHERE o.station_id = s.id AND o.observed_at > now() - interval '72 hours') obs_72h,
            (SELECT max(observed_at) FROM synop_reports r WHERE r.station_id = s.id) dernier_synop,
            m.observed_at midi_at, m.temperature_c, m.humidity_pct, m.wind_speed_kmh, m.quality_flag midi_flag,
            (SELECT json_build_object('mm', COALESCE(sum(precip_mm), 0), 'mesures', count(precip_mm)) FROM weather_observations o
              WHERE o.station_id = s.id AND quality_flag <> 'rejete' AND observed_at > $2::timestamptz - interval '24 hours' AND observed_at <= $2::timestamptz) pluie,
            f.fwi, f.startup, f.day::text fwi_jour, (f.inputs->>'heures_pluie')::int = 0 pluie_inconnue,
            (SELECT max(day)::text FROM fwi_daily x WHERE x.station_id = s.id) dernier_fwi,
            (SELECT json_agg(DISTINCT source) FROM weather_forecasts w WHERE w.station_id = s.id AND w.valid_at > now()) sources_prevision,
            (SELECT count(*)::int FROM fwi_forecast p WHERE p.station_id = s.id AND p.valid_day > $1::date) fwi_prevus
       FROM weather_stations s
       LEFT JOIN LATERAL (SELECT observed_at, temperature_c, humidity_pct, wind_speed_kmh, quality_flag FROM weather_observations o
                           WHERE o.station_id = s.id AND quality_flag <> 'rejete'
                             AND observed_at BETWEEN $2::timestamptz - interval '3 hours' AND $2::timestamptz + interval '3 hours'
                           ORDER BY (temperature_c IS NOT NULL AND humidity_pct IS NOT NULL AND wind_speed_kmh IS NOT NULL) DESC,
                                    abs(extract(epoch FROM observed_at - $2::timestamptz)) LIMIT 1) m ON true
       LEFT JOIN fwi_daily f ON f.station_id = s.id AND f.day = $1::date
      WHERE ($3::int[] IS NULL OR s.wilaya_code = ANY($3::int[]))
      ORDER BY (f.fwi IS NULL) DESC, s.code`, [day, noon, scope ?? null]);
  const out = rows.map((r) => {
    const manque: string[] = [];
    let raison: string;
    if (r.status === 'hors_service') raison = 'station hors service : ignorée';
    else if (r.fwi != null) {
      raison = r.startup ? 'FWI calculé (codes de démarrage : DMC et DC sous-estimés les premières semaines)' : 'FWI calculé';
      if (r.pluie_inconnue) raison += ' ; ATTENTION pluie des 24 h inconnue, comptée 0 : FWI possiblement surestimé';
    }
    else if (!r.derniere_obs) {
      raison = (r.sources_prevision ?? []).length
        ? 'aucune observation : cette station ne reçoit que des PRÉVISIONS – le FWI (et donc le FWI prévu) demande des mesures'
        : 'aucune observation reçue';
      if (r.wmo_id && !r.dernier_synop) raison += ` ; numéro OMM ${r.wmo_id} renseigné mais aucun message SYNOP reçu (récupération SYNOP à lancer ou en erreur)`;
      else if (!r.wmo_id && r.type === 'onm_fixe') raison += ' ; station ONM sans numéro OMM : pas de récupération SYNOP possible';
    } else if (!r.midi_at) raison = `pas d'observation entre 08 h et 14 h UTC le ${day} (dernière : ${new Date(r.derniere_obs).toISOString().slice(0, 16).replace('T', ' ')} UTC)`;
    else {
      if (r.temperature_c == null) manque.push('température');
      if (r.humidity_pct == null) manque.push('humidité');
      if (r.wind_speed_kmh == null) manque.push('vent');
      raison = manque.length ? `observation de ${new Date(r.midi_at).toISOString().slice(11, 16)} UTC incomplète : ${manque.join(', ')} manquant(s)` : 'données réunies : FWI pas encore calculé (« Calculer le FWI » ou prochain cycle)';
    }
    return {
      code: r.code, nom: r.nom, wmo_id: r.wmo_id, wilaya_code: r.wilaya_code, statut: r.status, is_demo: r.is_demo,
      derniere_observation: r.derniere_obs, observations_72h: r.obs_72h, dernier_synop: r.dernier_synop,
      midi: r.midi_at ? { a: r.midi_at, temperature_c: r.temperature_c, humidity_pct: r.humidity_pct, wind_speed_kmh: r.wind_speed_kmh, qualite: r.midi_flag } : null,
      pluie_24h: Number(r.pluie.mesures) ? Number(r.pluie.mm) : null,
      fwi: r.fwi == null ? null : Math.round(Number(r.fwi) * 10) / 10, dernier_fwi: r.dernier_fwi,
      sources_prevision: r.sources_prevision ?? [], fwi_prevus: r.fwi_prevus, raison,
    };
  });
  const avecFwi = out.filter((x) => x.fwi != null).length;
  res.json({
    jour: day, midi_utc: noon, stations: out, avec_fwi: avecFwi,
    carte: avecFwi >= 3 ? 'au moins 3 stations : carte de danger possible' : `${avecFwi} station(s) avec FWI : il en faut au moins 3 pour une carte (interpolation)`,
  });
}));

// ----------------- Cartes -----------------
riskRouter.get('/maps', requirePerm('alerts.read'), ah(async (req, res) => {
  res.json(await query(
    `SELECT r.id, r.kind, r.valid_date, r.valid_from, r.valid_to, r.classes, r.metadata, r.model_id, r.is_demo, r.created_at,
            m.algorithm, m.version FROM risk_maps r LEFT JOIN ml_models m ON m.id = r.model_id
      WHERE ($1::text IS NULL OR r.kind = $1) ORDER BY r.created_at DESC LIMIT 50`, [req.query.kind ? String(req.query.kind) : null]));
}));

riskRouter.get('/maps/latest', requirePerm('alerts.read'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT DISTINCT ON (kind, COALESCE(lead_days, 0)) id, kind, lead_days, base_date, valid_date, classes, metadata, is_demo FROM risk_maps
      WHERE (kind <> 'danger_prevu' OR base_date = (SELECT max(base_date) FROM risk_maps WHERE kind = 'danger_prevu'))
        AND (kind <> 'eclosion' OR (lead_days >= 0 AND base_date = (SELECT max(base_date) FROM risk_maps WHERE kind = 'eclosion')))
      ORDER BY kind, COALESCE(lead_days, 0), created_at DESC`));
}));

riskRouter.get('/maps/:id', requirePerm('alerts.read'), ah(async (req, res) => {
  const m = await one(`SELECT * FROM risk_maps WHERE id = $1`, [req.params.id]);
  if (!m) throw new HttpError(404, 'Carte introuvable');
  res.json(m);
}));

riskRouter.get('/maps/:id/zonal', requirePerm('alerts.read'), ah(async (req, res) => {
  const level = parse(z.enum(['wilaya', 'massif', 'commune']), req.query.level ?? 'wilaya');
  res.json(await zonalStats(Number(req.params.id), level));
}));

riskRouter.post('/danger/generate', requirePerm('risk.manage'), ah(async (req, res) => {
  const { day } = parse(z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }), req.body ?? {});
  const d = day ?? (await one(`SELECT max(day)::text d FROM fwi_daily`))?.d;
  if (!d) throw new HttpError(409, 'Aucun FWI calculé : lancer d\'abord le calcul du FWI');
  try {
    const id = await generateDangerMap(d, req.user!.id);
    await audit(req, 'risk.danger_generate', 'risk_map', String(id), { day: d });
    emit('layers:refresh', { kind: 'danger' });
    res.status(201).json({ id });
  } catch (e: any) { throw new HttpError(409, e.message); }
}));

riskRouter.post('/risk/generate', requirePerm('risk.manage'), ah(async (req, res) => {
  try {
    const id = await generateRiskMap(req.user!.id);
    await audit(req, 'risk.risk_generate', 'risk_map', String(id));
    emit('layers:refresh', { kind: 'risque' });
    res.status(201).json({ id });
  } catch (e: any) { throw new HttpError(409, e.message); }
}));

// ----------------- Susceptibilité (apprentissage automatique) -----------------
export async function susceptibilityPayload() {
  const [forests, sensitive, water, fires, danger] = await Promise.all([
    query(`SELECT ST_AsGeoJSON(geom)::json geometry FROM forest_massifs`),
    query(`SELECT ST_X(ST_Centroid(geom)) lon, ST_Y(ST_Centroid(geom)) lat FROM sensitive_sites`),
    query(`SELECT ST_X(geom) lon, ST_Y(geom) lat FROM water_points`),
    query(`SELECT ST_X(ignition_geom) lon, ST_Y(ignition_geom) lat, EXTRACT(YEAR FROM first_detected_at)::int AS year, is_demo
             FROM fires WHERE confirmation_status <> 'non_confirme'`),
    one(`SELECT "values", valid_date, is_demo FROM risk_maps WHERE kind = 'danger' ORDER BY valid_date DESC, id DESC LIMIT 1`),
  ]);
  return {
    payload: {
      forests, sensitive: sensitive.map((s) => [s.lon, s.lat]), water: water.map((w) => [w.lon, w.lat]),
      fires: fires.map((f) => ({ lon: f.lon, lat: f.lat, year: f.year })),
      ...(danger ? { fwi_grid: danger.values, fwi_note: `FWI interpolé du ${isoDay(danger.valid_date)} (un seul jour : pas une climatologie)` } : {}),
    },
    isDemo: fires.length > 0 && fires.every((f) => f.is_demo),
    nFires: fires.length,
  };
}

riskRouter.post('/susceptibility/train', requirePerm('risk.manage'), ah(async (req, res) => {
  const { algorithms } = parse(z.object({ algorithms: z.array(z.enum(['logreg', 'random_forest', 'xgboost', 'lightgbm'])).min(1).default(['logreg', 'random_forest', 'xgboost', 'lightgbm']) }), req.body ?? {});
  const { payload, isDemo, nFires } = await susceptibilityPayload();
  const out = await science<any>('/risk/susceptibility/train', { ...payload, algorithms }, 900_000);
  const result = await tx(async (c) => {
    const ids: Record<string, number> = {};
    await c.query(`UPDATE ml_models SET active = false WHERE kind = 'susceptibilite'`);
    for (const m of out.models) {
      const r = await one(
        `INSERT INTO ml_models (kind, algorithm, version, features, missing_features, metrics, importance, params, artifact, training_summary, active, trained_by, is_demo)
         VALUES ('susceptibilite',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [m.algorithm, new Date().toISOString().slice(0, 19), out.features, out.missing_features, m.metrics, m.importance, m.params, m.artifact,
         { ...out.summary, incendies: nFires }, m.algorithm === out.best_algorithm, req.user!.id, isDemo], c);
      ids[m.algorithm] = r!.id;
    }
    const vals = out.grid_values as (number | null)[];
    const sorted = vals.filter((v): v is number => v !== null).sort((a, b) => a - b);
    const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
    const best = out.models.find((m: any) => m.algorithm === out.best_algorithm);
    const map = await one(
      `INSERT INTO risk_maps (kind, valid_date, grid, "values", classes, metadata, model_id, created_by, is_demo)
       VALUES ('susceptibilite', current_date, $1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [NATIONAL_GRID, vals,
       { breaks: [q(0.4), q(0.7), q(0.85), q(0.95)], labels: ['Très faible', 'Faible', 'Modéré', 'Élevé', 'Très élevé'],
         method: 'quantiles 40/70/85/95 % (classes RELATIVES)', calibrated: false, unit: 'score du modèle' },
       { titre: `Susceptibilité à l'éclosion – ${out.best_algorithm}`,
         methode: `Modèle retenu : ${out.best_algorithm} (meilleure AUC en validation spatiale par blocs de 1°)`,
         resolution: `${NATIONAL_GRID.step}°`, variables: out.features, variables_manquantes: out.missing_features,
         validation: best.metrics, resume: out.summary,
         limites: ['Scores relatifs non calibrés : ne pas lire comme des probabilités.',
           `${out.missing_features.length} variables du cahier des charges indisponibles (topographie, indices satellitaires, réseau routier, population…).`,
           isDemo ? 'Entraîné sur des incendies historiques FICTIFS de démonstration : aucune valeur scientifique.' : null].filter(Boolean) },
       ids[out.best_algorithm], req.user!.id, isDemo], c);
    return { modelIds: ids, mapId: map!.id };
  });
  await audit(req, 'risk.susceptibility_train', 'ml_model', String(result.modelIds[out.best_algorithm]), { algorithms, best: out.best_algorithm });
  emit('layers:refresh', { kind: 'susceptibilite' });
  res.status(201).json({ ...result, best: out.best_algorithm, summary: out.summary });
}));

riskRouter.get('/models', requirePerm('alerts.read'), ah(async (_req, res) => {
  res.json(await query(`SELECT m.*, u.full_name trained_by_name FROM ml_models m LEFT JOIN users u ON u.id = m.trained_by ORDER BY trained_at DESC, id DESC LIMIT 40`));
}));

/** Active un autre modèle exporté : il est rechargé et la carte de susceptibilité recalculée. */
riskRouter.post('/models/:id/activate', requirePerm('risk.manage'), ah(async (req, res) => {
  const m = await one(`SELECT * FROM ml_models WHERE id = $1`, [req.params.id]);
  if (!m) throw new HttpError(404, 'Modèle introuvable');
  const { payload } = await susceptibilityPayload();
  const pred = await science<any>('/risk/susceptibility/predict', { ...payload, artifact: m.artifact });
  const vals = pred.grid_values as (number | null)[];
  const sorted = vals.filter((v): v is number => v !== null).sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const id = await tx(async (c) => {
    await c.query(`UPDATE ml_models SET active = (id = $1) WHERE kind = 'susceptibilite'`, [m.id]);
    const r = await one(
      `INSERT INTO risk_maps (kind, valid_date, grid, "values", classes, metadata, model_id, created_by, is_demo)
       VALUES ('susceptibilite', current_date, $1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [NATIONAL_GRID, vals, { breaks: [q(0.4), q(0.7), q(0.85), q(0.95)], labels: ['Très faible', 'Faible', 'Modéré', 'Élevé', 'Très élevé'], method: 'quantiles 40/70/85/95 %', calibrated: false },
       { titre: `Susceptibilité – ${m.algorithm} (modèle rechargé)`, methode: `Modèle exporté ${m.artifact}`, variables: m.features,
         variables_manquantes: m.missing_features, validation: m.metrics, limites: ['Scores relatifs non calibrés.'] },
       m.id, req.user!.id, m.is_demo], c);
    return r!.id;
  });
  await audit(req, 'risk.model_activate', 'ml_model', String(m.id));
  res.json({ mapId: id });
}));
