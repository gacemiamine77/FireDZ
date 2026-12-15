import { Router } from 'express';
import { z } from 'zod';
import { NATIONAL_GRID } from '@fdz/shared';
import { ah, HttpError, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { science } from '../services/science';
import { computeFwiRange, generateDangerMap, generateRiskMap, isoDay, zonalStats } from '../risk/maps';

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
