/**
 * Probabilité journalière d'éclosion : catalogue ouvert de facteurs, couches sources, calendrier,
 * apprentissage, modèles et cartes.  Monté sur /api/eclosion.
 */
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { ah, HttpError, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { requireAnyPerm, requirePerm } from '../middleware/auth';
import { dataScope, targetWilaya } from '../services/dataScope';
import { recalcState, startRecalc } from '../risk/wilayaRecalc';
import { scopeOf } from '../services/territory';
import { emit } from '../realtime/io';
import { audit } from '../services/audit';
import { getSetting, invalidateSettings } from '../services/settings';
import { decisionWilaya } from '../services/territory';
import { computeFactor, currentGrid, gridKey, markFactorsStale, SOURCE_TABLES } from '../risk/factors';
import { occurrenceMap, occurrenceMaps, trainOccurrence } from '../risk/occurrence';
import { readFile } from './history.routes';

export const occurrenceRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });
const running = new Set<number>();

// --------------------------------------------------------------- facteurs
occurrenceRouter.get('/facteurs', requirePerm('alerts.read'), ah(async (_req, res) => {
  const g = await currentGrid();
  res.json({
    grille: g, reglages: await getSetting('modele_eclosion'), tables: SOURCE_TABLES,
    facteurs: await query(
      `SELECT f.*, fg.stats, fg.computed_at, fl.nom AS couche FROM risk_factors f
         LEFT JOIN factor_grids fg ON fg.factor_id = f.id AND fg.grid_key = $1
         LEFT JOIN factor_layers fl ON fl.id = (f.source->>'layer_id')::int ORDER BY f.famille, f.id`, [gridKey(g)]),
    couches: await query(`SELECT l.*, w.nom_fr wilaya FROM factor_layers l LEFT JOIN wilayas w ON w.code = l.wilaya_code ORDER BY l.theme NULLS LAST, l.wilaya_code, l.id DESC`),
    themes: (await query(`SELECT DISTINCT theme FROM (SELECT theme FROM factor_layers UNION SELECT source->>'theme' FROM risk_factors WHERE source->>'type' = 'theme') t WHERE theme IS NOT NULL ORDER BY 1`)).map((r) => r.theme),
  });
}));

const SourceZ = z.discriminatedUnion('type', [
  z.object({ type: z.literal('couche'), layer_id: z.number().int() }),
  z.object({ type: z.literal('theme'), theme: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/) }),
  z.object({ type: z.literal('table'), table: z.enum(Object.keys(SOURCE_TABLES) as [string, ...string[]]) }),
  z.object({ type: z.literal('cote') }),
  z.object({ type: z.literal('occupation_sol'), classes: z.array(z.number().int()).min(1) }),
  z.object({ type: z.literal('relief'), variable: z.enum(['altitude', 'pente', 'exposition_nord', 'exposition_est']) }),
  z.object({ type: z.literal('meteo'), variable: z.enum(['fwi', 'isi', 'dc', 'jours_sans_pluie']) }),
  z.object({ type: z.literal('calendrier'), variable: z.enum(['mois', 'fin_de_semaine', 'jour_ferie', 'moisson', 'ecobuage']) }),
  z.object({ type: z.literal('historique') }),
]);
const FactorZ = z.object({
  code: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/, 'code : minuscules, chiffres, _'), nom: z.string().min(2).max(120),
  famille: z.enum(['humain', 'agriculture', 'calendrier', 'vegetation', 'relief', 'meteo', 'historique', 'autre']),
  source: SourceZ, calcul: z.enum(['distance', 'densite', 'part_surface', 'attribut', 'valeur', 'jour']),
  params: z.object({ rayon_m: z.number().min(0).max(50000).optional(), champ: z.string().max(60).optional() }).default({}),
  derive_des_feux: z.boolean().default(false), actif: z.boolean().default(true), description: z.string().max(500).optional(),
  source_donnees: z.string().max(200).optional(), licence: z.string().max(120).optional(), date_donnees: z.string().max(40).optional(),
});

function checkCoherence(b: z.infer<typeof FactorZ>) {
  const dyn = ['meteo', 'calendrier', 'historique'].includes(b.source.type);
  if (dyn !== (b.calcul === 'jour')) throw new HttpError(400, 'Les facteurs météo, calendrier et historique utilisent le calcul « jour », et eux seuls');
  if (b.source.type === 'occupation_sol' && b.calcul !== 'part_surface') throw new HttpError(400, 'Occupation du sol : calcul « part de surface »');
  if (b.source.type === 'relief' && b.calcul !== 'valeur') throw new HttpError(400, 'Relief : calcul « valeur »');
  if (b.calcul === 'attribut' && (!['couche', 'theme'].includes(b.source.type) || !b.params.champ)) throw new HttpError(400, 'Attribut : couche importée (ou thème) et nom du champ requis');
  if (b.source.type === 'cote' && b.calcul !== 'distance') throw new HttpError(400, 'Côte : calcul « distance »');
  return dyn;
}

occurrenceRouter.post('/facteurs', requirePerm('risk.manage'), ah(async (req, res) => {
  const b = parse(FactorZ, req.body);
  const dyn = checkCoherence(b);
  if (b.source.type === 'couche' && !(await one(`SELECT 1 FROM factor_layers WHERE id = $1`, [b.source.layer_id]))) throw new HttpError(400, 'Couche inconnue');
  if (await one(`SELECT 1 FROM risk_factors WHERE code = $1`, [b.code])) throw new HttpError(409, `Le code « ${b.code} » existe déjà`);
  const r = await one(
    `INSERT INTO risk_factors (code, nom, famille, source, calcul, params, dynamique, derive_des_feux, actif, description, source_donnees, licence, date_donnees, statut, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [b.code, b.nom, b.famille, b.source, b.calcul, b.params, dyn, b.derive_des_feux, b.actif, b.description ?? null, b.source_donnees ?? null,
     b.licence ?? null, b.date_donnees ?? null, dyn ? 'dynamique' : 'a_calculer', req.user!.id]);
  await audit(req, 'eclosion.factor_create', 'risk_factors', String(r!.id), b);
  res.status(201).json(r);
}));

occurrenceRouter.put('/facteurs/:id', requirePerm('risk.manage'), ah(async (req, res) => {
  const b = parse(FactorZ, req.body);
  const dyn = checkCoherence(b);
  const old = await one(`SELECT * FROM risk_factors WHERE id = $1`, [req.params.id]);
  if (!old) throw new HttpError(404, 'Facteur introuvable');
  const recompute = JSON.stringify([old.source, old.calcul, old.params]) !== JSON.stringify([b.source, b.calcul, b.params]);
  const r = await one(
    `UPDATE risk_factors SET code=$2, nom=$3, famille=$4, source=$5, calcul=$6, params=$7, dynamique=$8, derive_des_feux=$9, actif=$10, description=$11,
        source_donnees=$12, licence=$13, date_donnees=$14, statut = CASE WHEN $8 THEN 'dynamique' WHEN $15 THEN 'a_calculer' ELSE statut END, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [req.params.id, b.code, b.nom, b.famille, b.source, b.calcul, b.params, dyn, b.derive_des_feux, b.actif, b.description ?? null,
     b.source_donnees ?? null, b.licence ?? null, b.date_donnees ?? null, recompute]);
  await audit(req, 'eclosion.factor_update', 'risk_factors', req.params.id, b);
  res.json(r);
}));

occurrenceRouter.delete('/facteurs/:id', requirePerm('risk.manage'), ah(async (req, res) => {
  await query(`DELETE FROM risk_factors WHERE id = $1`, [req.params.id]);
  await audit(req, 'eclosion.factor_delete', 'risk_factors', req.params.id, {});
  res.status(204).end();
}));

function launch(id: number) {
  if (running.has(id)) return false;
  running.add(id);
  computeFactor(id).finally(() => { running.delete(id); emit('layers:refresh', { facteur: id }); });
  return true;
}
occurrenceRouter.post('/facteurs/:id/calculer', requirePerm('risk.manage'), ah(async (req, res) => {
  const f = await one(`SELECT id, dynamique FROM risk_factors WHERE id = $1`, [req.params.id]);
  if (!f) throw new HttpError(404, 'Facteur introuvable');
  if (f.dynamique) throw new HttpError(400, 'Facteur du jour : calculé à chaque échantillon, rien à précalculer');
  if (req.query.attendre === '1') return res.json(await computeFactor(f.id));
  res.status(202).json({ lance: launch(f.id) });
}));
occurrenceRouter.post('/facteurs/calculer-tout', requirePerm('risk.manage'), ah(async (_req, res) => {
  const rows = await query(`SELECT id FROM risk_factors WHERE actif AND NOT dynamique AND statut <> 'calcule'`);
  for (const r of rows) launch(r.id);
  res.status(202).json({ lances: rows.length });
}));
occurrenceRouter.get('/facteurs/:id/grille', requirePerm('alerts.read'), ah(async (req, res) => {
  const g = await currentGrid();
  const r = await one(`SELECT grid, "values", stats, computed_at FROM factor_grids WHERE factor_id = $1 AND grid_key = $2`, [req.params.id, gridKey(g)]);
  if (!r) throw new HttpError(404, 'Facteur non calculé pour la grille courante');
  res.json(r);
}));

// --------------------------------------------------------------- couches sources
occurrenceRouter.post('/couches', requireAnyPerm('risk.manage', 'referentiels.wilaya'), upload.single('file'), ah(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Fichier manquant (GeoJSON, KML, Shapefile zippé, CSV avec latitude/longitude)');
  const b = parse(z.object({ nom: z.string().min(2).max(120), theme: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/, 'thème : minuscules, chiffres, _').optional(),
    wilaya_code: z.coerce.number().int().min(1).max(58).optional(), remplacer: z.preprocess((v) => v === true || v === 'true', z.boolean()).default(false),
    source: z.string().max(200).optional(), licence: z.string().max(120).optional(), date_donnees: z.string().max(40).optional() }), req.body);
  const scope = dataScope(req, 'risk.manage');
  const wilaya = targetWilaya(scope, b.wilaya_code);
  const { records } = await readFile(req.file);
  const feats = records.filter((r) => r.geometry);
  if (!feats.length) throw new HttpError(400, 'Aucune géométrie lisible dans le fichier');
  const kinds = new Set(feats.map((f) => String(f.geometry.type).replace('Multi', '')));
  const type = kinds.size > 1 ? 'mixte' : kinds.has('Point') ? 'points' : kinds.has('LineString') ? 'lignes' : 'polygones';
  const attrs = [...new Set(feats.flatMap((f) => Object.keys(f.props ?? {})))].slice(0, 50);
  let replaced = 0;
  const layer = await tx(async (c) => {
    if (b.remplacer && b.theme) {
      // remplace la couche précédente du même thème pour la même wilaya
      const old = await c.query(`SELECT id FROM factor_layers WHERE theme = $1 AND wilaya_code IS NOT DISTINCT FROM $2`, [b.theme, wilaya]);
      for (const o of old.rows) {
        const used = await c.query(`SELECT 1 FROM risk_factors WHERE source->>'type' = 'couche' AND (source->>'layer_id')::int = $1`, [o.id]);
        if (used.rowCount) throw new HttpError(409, `La couche ${o.id} est utilisée directement par un facteur : la supprimer à la main`);
        await c.query(`DELETE FROM factor_layers WHERE id = $1`, [o.id]);
        replaced++;
      }
    }
    const l = await c.query(
      `INSERT INTO factor_layers (nom, type_geom, source, licence, date_donnees, attributs, created_by, theme, wilaya_code) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [b.nom, type, b.source ?? null, b.licence ?? null, b.date_donnees ?? null, attrs, req.user!.id, b.theme ?? null, wilaya]).catch((e) => {
      if (String(e.message).includes('unique') || String(e.code) === '23505') throw new HttpError(409, `Une couche « ${b.nom} » existe déjà pour ce territoire`);
      throw e;
    });
    return l.rows[0];
  });
  let n = 0, rejected = 0, outside = 0;
  for (let i = 0; i < feats.length; i += 500) {
    const chunk = feats.slice(i, i + 500);
    const r = await query(
      `INSERT INTO factor_features (layer_id, geom, attrs)
       SELECT $1, g, a FROM (SELECT ST_MakeValid(ST_Force2D(ST_SetSRID(ST_GeomFromGeoJSON(g), 4326))) g, a FROM jsonb_to_recordset($2::jsonb) AS t(g text, a jsonb)) x
        WHERE $3::int IS NULL OR ST_Intersects(x.g, (SELECT geom FROM wilaya_territories WHERE code = $3))
       RETURNING id`,
      [layer.id, JSON.stringify(chunk.map((f) => ({ g: JSON.stringify(f.geometry), a: f.props ?? {} }))), scope.national ? null : wilaya]).catch(() => null);
    if (r) { n += r.length; outside += chunk.length - r.length; } else rejected += chunk.length;
  }
  if (!n) { await query(`DELETE FROM factor_layers WHERE id = $1`, [layer.id]); throw new HttpError(400, `Aucun objet retenu (${outside} hors de votre wilaya, ${rejected} illisible(s))`); }
  await query(`UPDATE factor_layers SET nb_objets = $2 WHERE id = $1`, [layer.id, n]);
  if (b.theme) await markFactorsStale(`source->>'type' = 'theme' AND source->>'theme' = $1`, [b.theme], wilaya);
  await audit(req, 'eclosion.layer_import', 'factor_layers', String(layer.id), { nom: b.nom, theme: b.theme, wilaya, objets: n, hors_wilaya: outside, rejetes: rejected, remplacees: replaced });
  res.status(201).json({ id: layer.id, type_geom: type, objets: n, rejetes: rejected, hors_wilaya: outside, remplacees: replaced, attributs: attrs, wilaya_code: wilaya });
}));
occurrenceRouter.delete('/couches/:id', requireAnyPerm('risk.manage', 'referentiels.wilaya'), ah(async (req, res) => {
  const scope = dataScope(req, 'risk.manage');
  const l = await one(`SELECT wilaya_code FROM factor_layers WHERE id = $1`, [req.params.id]);
  if (l && !scope.national && l.wilaya_code !== scope.wilaya) throw new HttpError(403, 'Couche d\'une autre wilaya : suppression réservée à son responsable');
  const used = await query(`SELECT code FROM risk_factors WHERE source->>'type' = 'couche' AND (source->>'layer_id')::int = $1`, [req.params.id]);
  if (used.length) throw new HttpError(409, `Couche utilisée par : ${used.map((u) => u.code).join(', ')}`);
  await query(`DELETE FROM factor_layers WHERE id = $1`, [req.params.id]);
  res.status(204).end();
}));

// --------------------------------------------------------------- calendrier
occurrenceRouter.get('/calendrier', requirePerm('alerts.read'), ah(async (_req, res) => {
  res.json({
    agricole: await query(`SELECT w.code wilaya_code, w.nom_fr, a.* FROM wilayas w LEFT JOIN agricultural_calendar a ON a.wilaya_code = w.code ORDER BY w.code`),
    feries: await query(`SELECT * FROM public_holidays ORDER BY recurrent DESC, jour`),
  });
}));
const MD = z.string().regex(/^\d{2}-\d{2}$/).nullable().optional();
occurrenceRouter.put('/calendrier/agricole/:wilaya', requirePerm('forecasts.manage'), ah(async (req, res) => {
  const w = Number(req.params.wilaya);
  const own = await decisionWilaya(req);
  if (own !== null && own !== w) throw new HttpError(403, 'Calendrier modifiable seulement pour votre wilaya');
  const b = parse(z.object({ moisson_debut: MD, moisson_fin: MD, ecobuage_debut: MD, ecobuage_fin: MD, note: z.string().max(300).nullable().optional() }), req.body);
  await query(
    `INSERT INTO agricultural_calendar (wilaya_code, moisson_debut, moisson_fin, ecobuage_debut, ecobuage_fin, note, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT (wilaya_code) DO UPDATE SET moisson_debut = EXCLUDED.moisson_debut, moisson_fin = EXCLUDED.moisson_fin,
       ecobuage_debut = EXCLUDED.ecobuage_debut, ecobuage_fin = EXCLUDED.ecobuage_fin, note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [w, b.moisson_debut ?? null, b.moisson_fin ?? null, b.ecobuage_debut ?? null, b.ecobuage_fin ?? null, b.note ?? null, req.user!.id]);
  await audit(req, 'eclosion.calendar', 'agricultural_calendar', String(w), b);
  res.json({ ok: true });
}));
occurrenceRouter.post('/calendrier/feries', requirePerm('risk.manage'), ah(async (req, res) => {
  const b = parse(z.object({ jour: z.string().regex(/^(\d{4}-)?\d{2}-\d{2}$/), nom: z.string().min(2).max(100) }), req.body);
  const r = await one(`INSERT INTO public_holidays (jour, nom, recurrent) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING *`, [b.jour, b.nom, b.jour.length === 5]);
  res.status(201).json(r ?? { deja: true });
}));
occurrenceRouter.delete('/calendrier/feries/:id', requirePerm('risk.manage'), ah(async (req, res) => {
  await query(`DELETE FROM public_holidays WHERE id = $1`, [req.params.id]);
  res.status(204).end();
}));

// --------------------------------------------------------------- réglages, apprentissage, modèles, cartes
occurrenceRouter.put('/reglages', requirePerm('settings.manage'), ah(async (req, res) => {
  const b = parse(z.object({ grille_pas: z.union([z.literal(0.05), z.literal(0.02), z.literal(0.01)]), mois_saison: z.array(z.number().int().min(1).max(12)).min(1),
    temoins_par_feu: z.number().int().min(5).max(100), rayon_historique_m: z.number().min(1000).max(50000) }), req.body);
  const old = await getSetting<any>('modele_eclosion');
  await query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('modele_eclosion', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(b)]);
  invalidateSettings();
  if (Number(old.grille_pas) !== b.grille_pas) await query(`UPDATE risk_factors SET statut = 'a_calculer' WHERE NOT dynamique`);
  await audit(req, 'settings.update', 'app_settings', 'modele_eclosion', b);
  res.json(b);
}));

occurrenceRouter.post('/modele/entrainer', requirePerm('risk.manage'), ah(async (req, res) => {
  const b = parse(z.object({ facteurs: z.array(z.string()).optional(), comparer: z.array(z.string()).max(10).optional(),
    algorithms: z.array(z.enum(['logreg', 'random_forest', 'xgboost', 'lightgbm'])).min(1).optional(),
    mois_saison: z.array(z.number().int().min(1).max(12)).optional(), temoins_par_feu: z.number().int().min(5).max(100).optional(),
    annees: z.tuple([z.number().int(), z.number().int()]).optional() }), req.body ?? {});
  let r;
  try { r = await trainOccurrence(b, req.user!.id); } catch (e: any) { throw new HttpError(422, String(e.message ?? e)); }
  await audit(req, 'eclosion.train', 'ml_model', String(r.modelId), { algorithme: r.best_algorithm, facteurs: r.features });
  res.status(201).json(r);
}));
occurrenceRouter.get('/modeles', requirePerm('alerts.read'), ah(async (_req, res) => {
  res.json(await query(`SELECT m.*, u.full_name trained_by_name FROM ml_models m LEFT JOIN users u ON u.id = m.trained_by WHERE kind = 'eclosion_journaliere' ORDER BY id DESC LIMIT 30`));
}));
occurrenceRouter.post('/modeles/:id/activer', requirePerm('risk.manage'), ah(async (req, res) => {
  const m = await one(`SELECT id FROM ml_models WHERE id = $1 AND kind = 'eclosion_journaliere'`, [req.params.id]);
  if (!m) throw new HttpError(404, 'Modèle introuvable');
  await query(`UPDATE ml_models SET active = (id = $1) WHERE kind = 'eclosion_journaliere'`, [m.id]);
  await query(`DELETE FROM risk_maps WHERE kind = 'eclosion' AND base_date = (now() AT TIME ZONE 'Africa/Algiers')::date`);
  const cartes = await occurrenceMaps();
  await audit(req, 'eclosion.activate', 'ml_model', req.params.id, { cartes });
  emit('layers:refresh', { kind: 'eclosion' });
  res.json({ cartes });
}));
occurrenceRouter.get('/cartes', requirePerm('alerts.read'), ah(async (req, res) => {
  const scope = await scopeOf(req);
  const maps = await query(
    `SELECT id, valid_date::text jour, lead_days, metadata, classes, is_demo, created_at FROM risk_maps
      WHERE kind = 'eclosion' AND base_date = (SELECT max(base_date) FROM risk_maps WHERE kind = 'eclosion') ORDER BY valid_date`);
  if (scope) {
    // compétence territoriale : seules les wilayas du territoire, et leur total
    for (const m of maps) {
      const list = (m.metadata?.attendus_wilaya ?? []).filter((x: any) => scope.includes(x.code));
      m.metadata = { ...m.metadata, attendus_wilaya: list, attendus_total: Math.round(list.reduce((a: number, x: any) => a + x.attendus, 0) * 1000) / 1000, territoire: true };
    }
  }
  res.json(maps);
}));

/** Carte pour un jour choisi (rejeu d'un jour passé pour vérification, ou jour à venir). */
occurrenceRouter.post('/cartes/generer', requirePerm('risk.manage'), ah(async (req, res) => {
  const b = parse(z.object({ jour: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }), req.body);
  const r = await occurrenceMap(b.jour, req.user!.id);
  if (!r.ok) throw new HttpError(422, r.raison ?? 'carte non produite');
  emit('layers:refresh', { kind: 'eclosion' });
  res.status(201).json(r);
}));

/* ------------------------------------------------------------------ « Recalculer ma wilaya » */
const recalcTarget = (req: any, requested?: number) => {
  const scope = dataScope(req, 'risk.manage');
  const w = targetWilaya(scope, requested);
  if (!w) throw new HttpError(400, 'Préciser la wilaya (wilaya_code)');
  return w;
};

occurrenceRouter.get('/recalcul-wilaya', requireAnyPerm('referentiels.wilaya', 'risk.manage'), ah(async (req, res) => {
  const q = parse(z.object({ wilaya: z.coerce.number().int().min(1).max(58).optional() }), req.query);
  res.json(await recalcState(recalcTarget(req, q.wilaya ?? req.user!.wilayaCode ?? undefined)));
}));

occurrenceRouter.post('/recalcul-wilaya', requireAnyPerm('referentiels.wilaya', 'risk.manage'), ah(async (req, res) => {
  const b = parse(z.object({ wilaya_code: z.number().int().min(1).max(58).optional(), attendre: z.boolean().default(false) }), req.body ?? {});
  const w = recalcTarget(req, b.wilaya_code ?? req.user!.wilayaCode ?? undefined);
  const job = await startRecalc(w, req.user!);
  await audit(req, 'eclosion.recalcul_wilaya', 'wilaya_recalculs', String(job.id), { wilaya: w });
  if (b.attendre) {
    const r = await job.done;
    return res.json({ id: job.id, wilaya: w, ...r });
  }
  job.done.catch(() => undefined);
  res.status(202).json({ id: job.id, wilaya: w, statut: 'en_cours' });
}));
