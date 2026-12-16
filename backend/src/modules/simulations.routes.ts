import { bboxAround, rasterSources } from '../services/rasterStore';
/**
 * Simulations de propagation : préparation des entrées depuis la base, exécution par le moteur Python,
 * stockage (table distincte des périmètres observés), comparaison multi-modèles.
 */
import { FORECAST_SOURCES, forecastNear } from '../risk/forecast';
import { getSetting, invalidateSettings } from '../services/settings';
import { geomCond, isUuid, scopeOf, territoryParam, wilayaCond, decisionWilaya, assertVisible } from '../services/territory';
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError, parse } from '../api/http';
import { one, query } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { science, scienceAvailable, SCIENCE_REMOTE } from '../services/science';

export const simulationsRouter = Router();
simulationsRouter.param('id', territoryParam((id, req) => req.path.startsWith('/fires/')
  ? { sql: `SELECT wilaya_code w FROM fires WHERE id::text = $1`, params: [id] }
  : isUuid(id) ? { sql: `SELECT f.wilaya_code w FROM simulations s JOIN fires f ON f.id = s.fire_id WHERE s.id::text = $1`, params: [id] } : null, 'Incendie ou simulation'));

const inputSchema = z.object({
  models: z.array(z.string()).min(1).max(6),
  horizons_min: z.array(z.number().int().positive().max(24 * 60)).min(1).max(10).default([15, 30, 60, 120, 360]),
  ensemble_members: z.number().int().min(1).max(50).default(10),
  start_from: z.enum(['dernier_perimetre', 'eclosion', 'perimetre']).default('dernier_perimetre'),
  perimeter_id: z.number().int().optional(),
  start_time: z.coerce.date().optional(),
  backtest: z.boolean().default(false),
  weather: z.object({
    wind_speed_kmh: z.number().min(0).max(150).optional(), wind_from_deg: z.number().min(0).max(360).optional(),
    temp_c: z.number().min(-10).max(55).optional(), rh_pct: z.number().min(1).max(100).optional(),
    forecast: z.array(z.object({ at: z.string(), wind_speed_kmh: z.number(), wind_from_deg: z.number() })).max(48).optional(),
  }).default({}),
  moisture: z.object({ d1: z.number().optional(), d10: z.number().optional(), d100: z.number().optional(), herb: z.number().optional(), woody: z.number().optional() }).default({}),
  terrain: z.object({ slope_pct: z.number().min(0).max(150), aspect_deg: z.number().min(0).max(360) }).optional(),
  fuel_override: z.string().optional(),
  wind_adjustment_factor: z.number().min(0.05).max(1).optional(),
  resolution_m: z.number().min(10).max(500).default(50),
  ensemble: z.object({ wind_speed_sd_pct: z.number().min(0).max(100).optional(), wind_dir_sd_deg: z.number().min(0).max(90).optional(), moisture_sd_pts: z.number().min(0).max(10).optional() }).default({}),
});
export type SimulationRequest = z.infer<typeof inputSchema>;

/** Construit les entrées du moteur. Toute valeur prise par défaut est signalée par le moteur dans les hypothèses. */
export async function buildInputs(fireId: string, req: SimulationRequest) {
  const fire = await one(`SELECT f.*, ST_X(ignition_geom) lon, ST_Y(ignition_geom) lat FROM fires f WHERE id = $1`, [fireId]);
  if (!fire) throw new HttpError(404, 'Incendie introuvable');
  const perims = await query(
    `SELECT id, observed_at, source, round(area_ha::numeric,2) area_ha, ST_AsGeoJSON(geom, 7)::json geometry FROM fire_perimeters WHERE fire_id = $1 ORDER BY observed_at`, [fireId]);
  let start: Date;
  let initial: any = null;
  let origin = 'point d\'éclosion';
  if (req.start_from === 'perimetre' && req.perimeter_id) {
    const p = perims.find((x) => x.id === req.perimeter_id);
    if (!p) throw new HttpError(400, 'Périmètre inconnu pour cet incendie');
    start = new Date(p.observed_at); initial = p.geometry; origin = `périmètre observé du ${p.observed_at.toISOString()}`;
  } else if (req.start_from === 'dernier_perimetre' && perims.length) {
    const p = perims[perims.length - 1];
    start = req.start_time ?? new Date(p.observed_at); initial = p.geometry; origin = `dernier périmètre observé (${p.observed_at.toISOString()})`;
  } else {
    start = req.start_time ?? new Date(fire.estimated_ignition_at ?? fire.first_detected_at);
  }

  // Météo : station la plus proche (≤ 50 km), dernière observation valide avant le départ
  const st = await one(
    `SELECT s.id, s.code, s.nom, ST_Distance(s.geom::geography, $1::geography) / 1000 AS km, o.*
       FROM weather_stations s JOIN LATERAL (
         SELECT observed_at, temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg FROM weather_observations o
          WHERE o.station_id = s.id AND o.quality_flag <> 'rejete' AND o.observed_at <= $2 AND o.observed_at > $2::timestamptz - interval '6 hours'
            AND o.wind_speed_kmh IS NOT NULL ORDER BY observed_at DESC LIMIT 1) o ON true
      WHERE ST_DWithin(s.geom::geography, $1::geography, 50000) ORDER BY s.geom <-> $1 LIMIT 1`,
    [`SRID=4326;POINT(${fire.lon} ${fire.lat})`, start]);
  const fwi = st ? await one(`SELECT ffmc FROM fwi_daily WHERE station_id = $1 AND day <= $2::date ORDER BY day DESC LIMIT 1`, [st.id, start]) : null;
  const w = req.weather;
  // Série de vent sur l'horizon (sauf série saisie par l'opérateur) :
  //  1. MESURES de la station de référence, des premières observations utiles (calage) jusqu'à maintenant ;
  //  2. puis PRÉVISIONS horaires (station la plus proche dans le rayon réglé) au-delà de la dernière mesure.
  const maxH = Math.ceil(Math.max(...req.horizons_min) / 60) + 1;
  const before0 = perims.filter((p) => new Date(p.observed_at) < start);
  const seriesFrom = before0.length ? new Date(Math.min(start.getTime(), new Date(before0[0].observed_at).getTime())) : start;
  const seriesTo = new Date(start.getTime() + maxH * 3600_000);
  const obsSeries = !w.forecast && st ? await query(
    `SELECT observed_at, wind_speed_kmh, wind_dir_deg FROM weather_observations
      WHERE station_id = $1 AND quality_flag <> 'rejete' AND wind_speed_kmh IS NOT NULL AND wind_dir_deg IS NOT NULL
        AND observed_at > $2 AND observed_at <= LEAST($3::timestamptz, now()) ORDER BY observed_at`, [st.id, seriesFrom, seriesTo]) : [];
  const lastObs = obsSeries.length ? new Date(obsSeries[obsSeries.length - 1].observed_at) : null;
  const fcFrom = lastObs && lastObs > start ? lastObs : start;
  const fc = w.forecast ? null : await forecastNear(fire.lon, fire.lat, fcFrom, Math.max(1, Math.ceil((seriesTo.getTime() - fcFrom.getTime()) / 3600_000)));
  // Sans observation récente, la première échéance prévue (≤ 1 h après le départ) sert d'état initial, et c'est dit
  const fc0 = !st && fc ? fc.points.find((p) => Date.parse(p.at) - start.getTime() <= 3600_000) : null;
  const fcLabel = fc ? `prévision ${FORECAST_SOURCES[fc.source as keyof typeof FORECAST_SOURCES] ?? fc.source}, station ${fc.station} à ${fc.km.toFixed(1)} km, émise le ${fc.issued_at}` : null;
  const series = w.forecast ? w.forecast.map((p) => ({ ...p, origine: 'saisie' })) : [
    ...obsSeries.map((o) => ({ at: new Date(o.observed_at).toISOString(), wind_speed_kmh: Number(o.wind_speed_kmh), wind_from_deg: Number(o.wind_dir_deg), origine: 'observation' })),
    ...(fc?.points ?? []).map((p) => ({ at: p.at, wind_speed_kmh: p.wind_speed_kmh, wind_from_deg: p.wind_from_deg, origine: 'prevision' })),
  ];
  const nObsAfter = obsSeries.filter((o) => new Date(o.observed_at) > start).length;
  const seriesLabel = w.forecast ? 'saisie opérateur'
    : [nObsAfter ? `vent MESURÉ à la station ${st!.code} (${nObsAfter} mesure(s) jusqu'au ${lastObs!.toISOString()})` : null,
       obsSeries.length > nObsAfter ? `mesures antérieures au départ pour le calage` : null, fcLabel ? `puis ${fcLabel}` : null].filter(Boolean).join(', ') || undefined;
  const weather: any = {
    wind_speed_kmh: w.wind_speed_kmh ?? st?.wind_speed_kmh ?? fc0?.wind_speed_kmh ?? null,
    wind_from_deg: w.wind_from_deg ?? st?.wind_dir_deg ?? fc0?.wind_from_deg ?? null,
    temp_c: w.temp_c ?? st?.temperature_c ?? fc0?.temp_c ?? null,
    rh_pct: w.rh_pct ?? st?.humidity_pct ?? fc0?.rh_pct ?? null,
    ffmc: req.moisture.d1 === undefined && fwi ? fwi.ffmc : undefined,
    forecast: series.length ? series.map(({ origine, ...p }) => p) : undefined,
    forecast_source: seriesLabel,
    source: w.wind_speed_kmh !== undefined ? 'saisie opérateur' : st ? `station ${st.code} à ${Number(st.km).toFixed(1)} km, ${new Date(st.observed_at).toISOString()}` : fc0 ? `${fcLabel} (aucune observation récente : état initial PRÉVU)` : 'aucune',
  };
  // Vent retenu, conservé avec la simulation : sert à détecter un écart avec le vent mesuré ensuite
  const vent = {
    station_ref: st?.code ?? fc?.station ?? null,
    initial: { at: start.toISOString(), kmh: weather.wind_speed_kmh, from: weather.wind_from_deg },
    serie: series.filter((p) => Date.parse(p.at) > start.getTime()).map((p) => ({ at: p.at, kmh: p.wind_speed_kmh, from: p.wind_from_deg, origine: p.origine })),
  };
  const fuels = await query(
    `SELECT nom AS label, concat_ws(' ', essence_dominante, formation) AS vegetation, modele_combustible AS fuel,
            CASE WHEN modele_combustible IS NOT NULL THEN concat('IFN ', COALESCE(annee_inventaire::text, ''), ' – ', COALESCE(source, ''))::text END AS fuel_source,
            ST_AsGeoJSON(geom, 6)::json geometry FROM forest_massifs
      WHERE ST_DWithin(geom::geography, ST_SetSRID(ST_MakePoint($1,$2),4326)::geography, 30000)`, [fire.lon, fire.lat]);
  const fz = await getSetting<any>('combustibles');
  // Relief fourni par les wilayas : rasters couvrant la zone (30 km autour du feu), ceux de la wilaya du feu d'abord, puis les plus fins
  const reliefRasters = req.terrain ? [] : await rasterSources(await query(
    `SELECT d.id, d.nom, d.path, d.stockage, d.kind, d.unite, d.wilaya_code wilaya FROM dem_sources d
      WHERE d.active AND ST_Intersects(d.emprise, ST_Buffer(ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, 30000)::geometry)
      ORDER BY (d.wilaya_code IS NOT DISTINCT FROM $3) DESC, d.wilaya_code IS NULL, d.resolution_m ASC NULLS LAST, d.id DESC`,
    [fire.lon, fire.lat, fire.wilaya_code ?? null]), bboxAround(fire.lon, fire.lat, 30_000));
  const before = perims.filter((p) => new Date(p.observed_at) <= start);
  const after = perims.filter((p) => new Date(p.observed_at) > start);
  return {
    fire, perims,
    engineInputs: {
      start_time: start.toISOString(), horizons_min: req.horizons_min,
      ignition: initial ? null : { lon: fire.lon, lat: fire.lat }, initial_perimeter: initial,
      weather, moisture: req.moisture, terrain: req.terrain ? { ...req.terrain, source: 'saisie opérateur' } : reliefRasters.length ? { rasters: reliefRasters } : null,
      fuels: { outside: fz.defaut_hors_donnees ?? 'A1', landcover: fz.occupation_sol?.actif ? {
        source: fz.occupation_sol.source, correspondance: fz.occupation_sol.correspondance, nom: fz.occupation_sol.nom, attribution: fz.occupation_sol.attribution,
      } : undefined, polygons: fuels.map((f) => ({ geometry: f.geometry, vegetation: f.vegetation, label: f.label, fuel: f.fuel ?? undefined, fuel_source: f.fuel_source ?? undefined })) },
      fuel_override: req.fuel_override || null, wind_adjustment_factor: req.wind_adjustment_factor ?? null,
      resolution_m: req.resolution_m, ensemble: { members: req.ensemble_members, ...req.ensemble },
      calibration_perimeters: before.map((p) => ({ observed_at: new Date(p.observed_at).toISOString(), geometry: p.geometry })),
      observed_validation: req.backtest ? after.map((p) => ({ observed_at: new Date(p.observed_at).toISOString(), geometry: p.geometry })) : [],
    },
    summary: {
      depart: origin, heure_depart: start.toISOString(), station: st ? { code: st.code, nom: st.nom, distance_km: Math.round(st.km * 10) / 10, observee_a: st.observed_at } : null,
      ffmc: fwi?.ffmc ?? null, massifs: fuels.map((f) => `${f.label} (${f.fuel ? `${f.fuel}, modèle fourni par l'inventaire` : f.vegetation ?? '?'})`),
      perimetres_anterieurs: before.length, perimetres_posterieurs: after.length, vent,
      relief: req.terrain ? 'pente uniforme saisie' : reliefRasters.length ? reliefRasters.map((r) => `${r.nom} (${r.kind})`).join(', ') : 'aucun raster : terrain plat',
      combustibles_hors_massifs: fz.occupation_sol?.actif ? `carte d'occupation du sol (${fz.occupation_sol.nom})` : `hypothèse ${fz.defaut_hors_donnees ?? 'A1'}`,
    },
  };
}

simulationsRouter.get('/models', requirePerm('fires.read'), ah(async (_req, res) => {
  if (!(await scienceAvailable(SCIENCE_REMOTE ? 75_000 : 3000))) return res.json({ available: false, models: [], reason: 'Moteur scientifique arrêté (npm run science)' });
  res.json({ available: true, ...(await science('/models')) });
}));

simulationsRouter.get('/fires/:id/inputs', requirePerm('fires.read'), ah(async (req, res) => {
  const b = await buildInputs(req.params.id, inputSchema.parse({ models: ['rothermel_mtt'], ...req.query, backtest: req.query.backtest === 'true' }));
  res.json({ summary: b.summary, weather: b.engineInputs.weather, perimeters: b.perims.map(({ geometry, ...p }) => p) });
}));

export async function runSimulations(fireId: string, body: SimulationRequest, userId: string | null, trigger = 'manuel') {
  const b = await buildInputs(fireId, body);
  const comparisonId = body.models.length > 1 ? crypto.randomUUID() : null;
  const ids: string[] = [];
  for (const modelId of body.models) {
    const sim = await one(
      `INSERT INTO simulations (fire_id, comparison_id, model_id, start_time, horizons_min, ensemble_members, params, inputs_summary, assumptions, trigger, created_by, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'[]',$9,$10,$11) RETURNING id`,
      [fireId, comparisonId, modelId, b.engineInputs.start_time, body.horizons_min, body.ensemble_members, body, b.summary, trigger, userId, b.fire.is_demo]);
    ids.push(sim!.id);
    try {
      const r = await science<any>('/simulate', { model_id: modelId, ...b.engineInputs }, 600_000);
      for (const h of r.horizons) {
        if (h.prevu) await query(
          `INSERT INTO simulated_perimeters (simulation_id, horizon_min, valid_at, kind, geom) VALUES ($1,$2,$3,'prevu', ST_Multi(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($4),4326))))`,
          [sim!.id, h.horizon_min, h.valid_at, JSON.stringify(h.prevu)]);
        for (const e of h.enveloppes ?? []) if (e.geometrie) await query(
          `INSERT INTO simulated_perimeters (simulation_id, horizon_min, valid_at, kind, probability, geom) VALUES ($1,$2,$3,'enveloppe',$4, ST_Multi(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($5),4326))))`,
          [sim!.id, h.horizon_min, h.valid_at, e.probabilite, JSON.stringify(e.geometrie)]);
      }
      const results = { ...r, horizons: r.horizons.map(({ prevu, enveloppes, ...rest }: any) => rest) };
      await query(
        `UPDATE simulations SET status='terminee', finished_at=now(), model_version=$2, model_family=$3, assumptions=$4, warnings=$5, results=$6, metrics=$7, runtime_ms=$8 WHERE id=$1`,
        [sim!.id, r.modele.version, r.modele.family, JSON.stringify(r.hypotheses), JSON.stringify(r.avertissements), results, JSON.stringify(r.validation ?? []), r.duree_calcul_ms]);
    } catch (e: any) {
      await query(`UPDATE simulations SET status='echec', finished_at=now(), error=$2 WHERE id=$1`, [sim!.id, e.message]);
    }
  }
  emit('fire:upsert', { id: fireId, simulations: ids });
  return { simulationIds: ids, comparisonId };
}

simulationsRouter.post('/fires/:id/run', requirePerm('simulations.run'), ah(async (req, res) => {
  const body = parse(inputSchema, req.body);
  const r = await runSimulations(req.params.id, body, req.user!.id);
  await audit(req, 'simulation.run', 'fire', req.params.id, { models: body.models, horizons: body.horizons_min, backtest: body.backtest, ...r });
  res.status(201).json(r);
}));

/** Journal des relances sur événement (changement de vent, nouveau périmètre) et réglages. */
simulationsRouter.get('/fires/:id/evenements', requirePerm('fires.read'), ah(async (req, res) => {
  res.json({
    reglages: await getSetting('propagation_auto'),
    evenements: await query(`SELECT id, kind, decision, detail, simulation_id, created_at FROM propagation_events WHERE fire_id = $1 ORDER BY created_at DESC LIMIT 50`, [req.params.id]),
  });
}));

simulationsRouter.put('/reglages-auto', requirePerm('settings.manage'), ah(async (req, res) => {
  const b = parse(z.object({
    relance_evenement: z.boolean(), ecart_direction_deg: z.number().min(10).max(180), ecart_vitesse_kmh: z.number().min(3).max(100),
    vent_calme_kmh: z.number().min(0).max(30), delai_min_minutes: z.number().min(2).max(240), rayon_station_km: z.number().min(5).max(100),
    recalage_automatique: z.boolean(),
  }), req.body);
  await query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('propagation_auto', $1, now())
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(b)]);
  invalidateSettings();
  await audit(req, 'settings.update', 'app_settings', 'propagation_auto', b);
  res.json(b);
}));

simulationsRouter.get('/fires/:id', requirePerm('fires.read'), ah(async (req, res) => {
  res.json(await query(
    `SELECT s.id, s.comparison_id, s.model_id, s.model_version, s.model_family, s.status, s.start_time, s.horizons_min, s.ensemble_members,
            s.trigger, s.error, s.runtime_ms, s.created_at, s.is_demo, u.full_name created_by_name,
            (SELECT json_agg(json_build_object('h', horizon_min, 'ha', round(area_ha::numeric,1)) ORDER BY horizon_min) FROM simulated_perimeters p WHERE p.simulation_id = s.id AND p.kind = 'prevu') AS areas
       FROM simulations s LEFT JOIN users u ON u.id = s.created_by WHERE s.fire_id = $1 ORDER BY s.created_at DESC LIMIT 60`, [req.params.id]));
}));

// identifiant UUID uniquement : sinon « /validation » (déclarée plus bas) serait pris pour un identifiant
simulationsRouter.get('/:id([0-9a-fA-F-]{36})', requirePerm('fires.read'), ah(async (req, res) => {
  const s = await one(`SELECT * FROM simulations WHERE id = $1`, [req.params.id]);
  if (!s) throw new HttpError(404, 'Simulation introuvable');
  const perims = await query(
    `SELECT horizon_min, valid_at, kind, probability, round(area_ha::numeric,2) area_ha, ST_AsGeoJSON(geom, 6)::json geometry
       FROM simulated_perimeters WHERE simulation_id = $1 ORDER BY kind DESC, horizon_min, probability`, [req.params.id]);
  res.json({ ...s, perimeters: perims });
}));

/** Comparaison : IoU deux à deux par horizon, zones de convergence (tous les modèles) et de divergence. */
simulationsRouter.get('/comparison/:cid', requirePerm('fires.read'), ah(async (req, res) => {
  const sims = await query(`SELECT id, model_id, status, error, results, metrics FROM simulations WHERE comparison_id = $1 ORDER BY model_id`, [req.params.cid]);
  if (!sims.length) throw new HttpError(404, 'Comparaison introuvable');
  const pairs = await query(
    `SELECT a.horizon_min, sa.model_id AS modele_a, sb.model_id AS modele_b,
            round((ST_Area(ST_Intersection(a.geom, b.geom)::geography) / NULLIF(ST_Area(ST_Union(a.geom, b.geom)::geography),0))::numeric, 3) AS iou
       FROM simulated_perimeters a JOIN simulations sa ON sa.id = a.simulation_id
       JOIN simulated_perimeters b ON b.horizon_min = a.horizon_min AND b.kind = 'prevu'
       JOIN simulations sb ON sb.id = b.simulation_id AND sb.comparison_id = sa.comparison_id AND sb.model_id > sa.model_id
      WHERE sa.comparison_id = $1 AND a.kind = 'prevu' ORDER BY a.horizon_min, sa.model_id, sb.model_id`, [req.params.cid]);
  // Zones de convergence (atteintes selon TOUS les modèles) et de divergence, au dernier horizon commun
  const last = await query(
    `SELECT p.id FROM simulated_perimeters p JOIN simulations s ON s.id = p.simulation_id
      WHERE s.comparison_id = $1 AND p.kind = 'prevu'
        AND p.horizon_min = (SELECT max(p2.horizon_min) FROM simulated_perimeters p2 JOIN simulations s2 ON s2.id = p2.simulation_id
                              WHERE s2.comparison_id = $1 AND p2.kind = 'prevu')`, [req.params.cid]);
  let zones = null;
  if (last.length >= 2) {
    const g = (i: number) => `(SELECT geom FROM simulated_perimeters WHERE id = ${Number(last[i].id)})`;
    let inter = g(0);
    for (let i = 1; i < last.length; i++) inter = `ST_Intersection(${inter}, ${g(i)})`;
    zones = await one(
      `WITH x AS (SELECT ${inter} AS i, (SELECT ST_Union(geom) FROM simulated_perimeters WHERE id = ANY($1::bigint[])) AS u)
       SELECT ST_AsGeoJSON(ST_Multi(ST_CollectionExtract(i,3)), 6)::json convergence,
              ST_AsGeoJSON(ST_Multi(ST_CollectionExtract(ST_Difference(u, i),3)), 6)::json divergence,
              round((ST_Area(i::geography)/1e4)::numeric,1) convergence_ha, round((ST_Area(u::geography)/1e4)::numeric,1) union_ha FROM x`,
      [last.map((l) => l.id)]);
  }
  res.json({ simulations: sims.map((s) => ({ id: s.id, model_id: s.model_id, status: s.status, error: s.error, horizons: s.results?.horizons ?? [], validation: s.metrics })), pairwise_iou: pairs, zones });
}));

/** Validation rétrospective d'un modèle sur tous les incendies ayant au moins deux périmètres observés. */
simulationsRouter.post('/models/:id/validate', requirePerm('risk.manage'), ah(async (req, res) => {
  const fires = await query(`SELECT fire_id FROM fire_perimeters GROUP BY fire_id HAVING count(*) >= 2`);
  const payload = [];
  for (const f of fires) {
    const b = await buildInputs(f.fire_id, inputSchema.parse({ models: [req.params.id], start_from: 'eclosion', ensemble_members: 1 }));
    payload.push({ id: b.fire.code, perimeters: b.perims.map((p) => ({ observed_at: new Date(p.observed_at).toISOString(), geometry: p.geometry })), inputs: b.engineInputs });
  }
  const r = await science<any>(`/models/${req.params.id}/validate`, { fires: payload }, 900_000);
  const all = (await one(`SELECT value FROM app_settings WHERE key = 'model_validation'`))?.value ?? {};
  all[req.params.id] = { ...r, date: new Date().toISOString(), incendies: payload.length, detail: undefined, detail_count: r.detail?.length };
  await query(`INSERT INTO app_settings (key, value, description) VALUES ('model_validation', $1, 'Résultats de validation rétrospective des modèles de propagation')
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [all]);
  await audit(req, 'simulation.validate_model', 'model', req.params.id, r.moyennes);
  res.json(r);
}));

simulationsRouter.get('/validation', requirePerm('fires.read'), ah(async (_req, res) => {
  res.json((await one(`SELECT value FROM app_settings WHERE key = 'model_validation'`))?.value ?? {});
}));

