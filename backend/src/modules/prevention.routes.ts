/**
 * Volet PRÉVENTION (aide à la décision) et volet SUIVI des incendies en cours.
 *   /api/prevention/overview      carte de référence, synthèse, classement des communes
 *   /api/prevention/cells         cellules prioritaires (GeoJSON) pour la carte
 *   /api/prevention/wilayas       statistiques par wilaya de la carte de référence
 *   /api/prevention/units         registre des moyens de lutte
 *   /api/prevention/plans         plans de prépositionnement (proposition → validation → clôture)
 *   /api/suivi/fires[/:id]        incendies en cours et tableau de situation
 */
import { decisionWilaya, filterByTerritory, scopeOf, territoryParam } from '../services/territory';
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { hasPermission } from '@fdz/shared';
import { wilayaOfPoint } from '../services/dataScope';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { zonalStats } from '../risk/maps';
import { UNIT_TYPE_LABELS, cellsGeoJSON, dstr, priorityCells, referenceMap, summarize } from '../prevention/analysis';
import { computeProposal, savePlan } from '../prevention/deployment';
import { activeFires, fireSituation } from '../prevention/situation';
import { droneCandidates } from '../alerts/verification';
import { pool } from '../database/pool';

export const preventionRouter = Router();
export const suiviRouter = Router();
// Compétence territoriale
preventionRouter.param('id', territoryParam((id, req) => req.path.startsWith('/units/')
  ? { sql: `SELECT wilaya_code w FROM intervention_units WHERE id::text = $1`, params: [id] }
  : req.path.startsWith('/plans/') ? { sql: `SELECT COALESCE(wilaya_code, 0) w FROM deployment_plans WHERE id::text = $1`, params: [id] } : null, 'Élément'));
suiviRouter.param('id', territoryParam((id, req) => req.path.startsWith('/engagements/')
  ? { sql: `SELECT f.wilaya_code w FROM fire_engagements e JOIN fires f ON f.id = e.fire_id WHERE e.id::text = $1`, params: [id] }
  : { sql: `SELECT wilaya_code w FROM fires WHERE id::text = $1`, params: [id] }, 'Incendie'));

const filters = z.object({
  kind: z.enum(['auto', 'risque', 'danger']).default('auto'),
  min_class: z.coerce.number().int().min(1).max(4).optional(),
  wilaya: z.coerce.number().int().positive().optional(),
  foret: z.enum(['oui', 'non']).default('oui'), // par défaut : cellules touchant un massif forestier référencé
});

// Cache court : le calcul parcourt des milliers de cellules (invalidé à chaque changement de moyens)
let cache: { key: string; at: number; value: any } | null = null;
async function cells(q: z.infer<typeof filters>, scope: number[] | null) {
  const key = JSON.stringify([q, scope]);
  if (cache && cache.key === key && Date.now() - cache.at < 60_000) return cache.value;
  const value = await priorityCells({ kind: q.kind, minClass: q.min_class, wilaya: q.wilaya, wilayas: scope, foretSeulement: q.foret === 'oui' });
  cache = { key, at: Date.now(), value };
  return value;
}
export const invalidatePreventionCache = () => { cache = null; };

preventionRouter.get('/overview', requirePerm('alerts.read'), ah(async (req, res) => {
  const q = parse(filters, req.query);
  const pc = await cells(q, await scopeOf(req));
  if (!pc) return res.json({ carte: null, message: 'Aucune carte de danger ni de risque : calculer le FWI puis générer la carte de danger (Risque & IA).' });
  const sum = summarize(pc.cells, pc.settings);
  res.json({
    carte: { id: pc.ref.map.id, kind: pc.ref.map.kind, label: pc.ref.label, raison: pc.ref.raison, date: dstr(pc.ref.map.valid_date), demo: pc.ref.map.is_demo,
      classes: pc.ref.map.classes, metadata: pc.ref.map.metadata },
    seuil: { foret_seulement: pc.foretSeulement, classe_minimale: pc.minClass, delai_cible_min: pc.settings.delai_cible_min, rayon_enjeux_km: pc.settings.rayon_enjeux_km },
    ponderations: { poids_classe: pc.settings.poids_classe, poids_enjeu: pc.settings.poids_enjeu, facteur_hors_foret: pc.settings.facteur_hors_foret,
      facteur_non_surveille: pc.settings.facteur_non_surveille, facteur_delai_depasse: pc.settings.facteur_delai_depasse, poids_pente: pc.settings.poids_pente },
    pente: pc.pente,
    synthese: { ...sum, communes: undefined },
    communes: sum.communes.slice(0, 40),
    cellules_tronquees: pc.truncated,
    methode: 'Indice de priorisation = poids de classe × (1 + poids_enjeu × enjeux à moins de rayon_enjeux_km) × facteur forêt × facteur surveillance × facteur délai × (1 + poids_pente × min(1, pente / 30°)). Pondérations NON calibrées, modifiables dans les paramètres (clé « prevention »).',
  });
}));

preventionRouter.get('/cells', requirePerm('alerts.read'), ah(async (req, res) => {
  const pc = await cells(parse(filters, req.query), await scopeOf(req));
  if (!pc) return res.json({ type: 'FeatureCollection', features: [] });
  res.json(cellsGeoJSON(pc.cells, pc.grid, pc.settings));
}));

preventionRouter.get('/wilayas', requirePerm('alerts.read'), ah(async (req, res) => {
  const ref = await referenceMap(parse(filters, req.query).kind);
  if (!ref) return res.json({ zones: [] });
  const z = await zonalStats(ref.map.id, 'wilaya');
  const scope = await scopeOf(req);
  res.json({ carte: { id: ref.map.id, label: ref.label, date: dstr(ref.map.valid_date) }, ...z, zones: scope ? z.zones.filter((x: any) => scope.includes(Number(x.id))) : z.zones });
}));

// ------------------------------------------------------------------ Moyens de lutte
const UNIT_TYPES = ['ccf', 'colonne_mobile', 'premiere_intervention', 'patrouille', 'helicoptere', 'avion_bombardier', 'engin'] as const;
const unitSchema = z.object({
  code: z.string().regex(/^[A-Za-z0-9_.-]+$/, 'Code : lettres, chiffres, « - », « _ », « . »').max(40),
  nom: z.string().min(2).max(200),
  type: z.enum(UNIT_TYPES),
  organisme: z.string().min(2).max(200),
  effectif: z.coerce.number().int().min(0).max(1000).optional().nullable(),
  capacite_eau_l: z.coerce.number().int().min(0).max(100000).optional().nullable(),
  vitesse_kmh: z.coerce.number().min(5).max(900).optional().nullable(),
  base_lon: z.coerce.number().min(-9).max(12), base_lat: z.coerce.number().min(18).max(38),
  base_nom: z.string().max(200).optional().nullable(),
  telephone: z.string().max(40).optional().nullable(),
  commentaire: z.string().max(1000).optional().nullable(),
});

preventionRouter.get('/units', requirePerm('resources.read'), filterByTerritory('wilaya_code'), ah(async (_req, res) => {
  const rows = await query(
    `SELECT u.id, u.code, u.nom, u.type, u.organisme, u.effectif, u.capacite_eau_l, u.vitesse_kmh, u.statut, u.base_nom, u.telephone, u.commentaire,
            u.wilaya_code, w.nom_fr wilaya, u.is_demo, u.position_at, u.updated_at,
            ST_X(u.base_geom) base_lon, ST_Y(u.base_geom) base_lat, ST_X(u.position_geom) lon, ST_Y(u.position_geom) lat,
            f.code fire_code, f.id fire_id, p.reference plan_reference
       FROM intervention_units u LEFT JOIN wilayas w ON w.code = u.wilaya_code LEFT JOIN fires f ON f.id = u.fire_id
       LEFT JOIN deployment_plans p ON p.id = u.plan_id ORDER BY u.type, u.code`);
  res.json(rows.map((r) => ({ ...r, type_label: UNIT_TYPE_LABELS[r.type] })));
}));

/** Compte de wilaya : moyens de lutte de SA wilaya seulement (les voisines restent visibles). */
async function unitScope(req: any, unitId: string | null, lon?: number, lat?: number) {
  const u = req.user!;
  const own = hasPermission(u.role, 'referentiels.wilaya') && !hasPermission(u.role, 'referentiels.manage') ? (u.wilayaCode ?? -1) : null;
  if (unitId) {
    const r = await one(`SELECT wilaya_code FROM intervention_units WHERE id = $1`, [unitId]);
    if (r && own != null && r.wilaya_code !== own) throw new HttpError(403, `Moyen de la wilaya ${r.wilaya_code} : sa gestion revient à cette wilaya`);
  }
  if (lon !== undefined && lat !== undefined) {
    const w = (await wilayaOfPoint(lon, lat)).code;
    if (!w) throw new HttpError(400, 'Base hors du territoire national (coordonnées à vérifier : longitude négative à l\'ouest de Greenwich)');
    if (own != null && w !== own) throw new HttpError(403, `Cette base est dans la wilaya ${w} : vous ne gérez que les moyens de votre wilaya (${own})`);
    return w;
  }
  return null;
}

preventionRouter.post('/units', requirePerm('units.manage'), ah(async (req, res) => {
  const b = parse(unitSchema, req.body);
  await unitScope(req, null, b.base_lon, b.base_lat);
  if (await one(`SELECT 1 FROM intervention_units WHERE code = $1`, [b.code])) throw new HttpError(409, `Le code ${b.code} existe déjà`);
  const r = await one(
    `INSERT INTO intervention_units (code, nom, type, organisme, effectif, capacite_eau_l, vitesse_kmh, base_geom, position_geom, base_nom, telephone, commentaire, wilaya_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7, ST_SetSRID(ST_MakePoint($8,$9),4326), ST_SetSRID(ST_MakePoint($8,$9),4326), $10,$11,$12,
             (SELECT code FROM fn_wilaya_for_point(ST_SetSRID(ST_MakePoint($8,$9),4326)))) RETURNING id, code`,
    [b.code, b.nom, b.type, b.organisme, b.effectif ?? null, b.capacite_eau_l ?? null, b.vitesse_kmh ?? null, b.base_lon, b.base_lat, b.base_nom ?? null, b.telephone ?? null, b.commentaire ?? null]);
  await audit(req, 'unit.create', 'intervention_unit', r!.id, { code: b.code, type: b.type });
  invalidatePreventionCache(); emit('layers:refresh', { kind: 'units' });
  res.status(201).json(r);
}));

preventionRouter.patch('/units/:id', requirePerm('units.manage'), ah(async (req, res) => {
  const b = parse(unitSchema.partial().extend({
    statut: z.enum(['disponible', 'indisponible']).optional(), // « engagé » et « prépositionné » : via le suivi et les plans
    lon: z.coerce.number().optional(), lat: z.coerce.number().optional(),
  }), req.body);
  const u = await one(`SELECT * FROM intervention_units WHERE id = $1`, [req.params.id]);
  if (!u) throw new HttpError(404, 'Moyen introuvable');
  const newW = await unitScope(req, req.params.id, b.base_lon, b.base_lat);
  if (b.code !== undefined && b.code !== u.code && (await one(`SELECT 1 FROM intervention_units WHERE code = $1`, [b.code]))) throw new HttpError(409, `Le code ${b.code} existe déjà`);
  if (b.statut && u.statut === 'engage') throw new HttpError(409, 'Moyen engagé sur un incendie : le désengager depuis le suivi de l\'incendie');
  const sets: string[] = [], vals: unknown[] = [req.params.id];
  const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (newW != null && newW !== u.wilaya_code) set('wilaya_code', newW);
  for (const k of ['code', 'nom', 'type', 'organisme', 'effectif', 'capacite_eau_l', 'vitesse_kmh', 'base_nom', 'telephone', 'commentaire', 'statut'] as const)
    if ((b as any)[k] !== undefined) set(k, (b as any)[k]);
  if (b.base_lon !== undefined && b.base_lat !== undefined) {
    vals.push(b.base_lon, b.base_lat);
    sets.push(`base_geom = ST_SetSRID(ST_MakePoint($${vals.length - 1},$${vals.length}),4326)`);
    if (u.statut === 'disponible' || b.statut === 'disponible') sets.push(`position_geom = base_geom`);
  }
  if (b.lon !== undefined && b.lat !== undefined) { vals.push(b.lon, b.lat); sets.push(`position_geom = ST_SetSRID(ST_MakePoint($${vals.length - 1},$${vals.length}),4326), position_at = now()`); }
  if (b.statut === 'disponible' && u.statut === 'prepositionne') sets.push(`plan_id = NULL`);
  if (!sets.length) return res.json({ ok: true });
  await query(`UPDATE intervention_units SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, vals);
  await audit(req, 'unit.update', 'intervention_unit', req.params.id, { avant: Object.fromEntries(Object.keys(b).map((k) => [k, u[k]])), apres: b });
  invalidatePreventionCache(); emit('layers:refresh', { kind: 'units' });
  res.json({ ok: true });
}));

preventionRouter.delete('/units/:id', requirePerm('units.manage'), ah(async (req, res) => {
  const u = await one(`SELECT code, statut FROM intervention_units WHERE id = $1`, [req.params.id]);
  if (!u) throw new HttpError(404, 'Moyen introuvable');
  await unitScope(req, req.params.id);
  if (u.statut === 'engage') throw new HttpError(409, 'Moyen engagé sur un incendie : le désengager d\'abord');
  await query(`DELETE FROM intervention_units WHERE id = $1`, [req.params.id]);
  await audit(req, 'unit.delete', 'intervention_unit', req.params.id, { code: u.code });
  invalidatePreventionCache(); emit('layers:refresh', { kind: 'units' });
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ Plans de prépositionnement
preventionRouter.get('/plans', requirePerm('resources.read'), filterByTerritory('wilaya_code'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT p.id, p.reference, p.status, p.map_kind, p.map_date, p.wilaya_code, w.nom_fr wilaya, p.params, p.summary, p.proposed_at, p.decided_at, p.closed_at,
            p.decision_comment, p.is_demo, up.full_name proposed_by, ud.full_name decided_by,
            (SELECT count(*)::int FROM deployment_items i WHERE i.plan_id = p.id AND i.action = 'prepositionner') deplacements
       FROM deployment_plans p LEFT JOIN wilayas w ON w.code = p.wilaya_code LEFT JOIN users up ON up.id = p.proposed_by LEFT JOIN users ud ON ud.id = p.decided_by
      ORDER BY p.proposed_at DESC LIMIT 50`));
}));

preventionRouter.get('/plans/:id([0-9a-fA-F-]{36})', requirePerm('resources.read'), ah(async (req, res) => {
  const p = await one(`SELECT p.*, up.full_name proposed_by_name, ud.full_name decided_by_name FROM deployment_plans p
                        LEFT JOIN users up ON up.id = p.proposed_by LEFT JOIN users ud ON ud.id = p.decided_by WHERE p.id = $1`, [req.params.id]);
  if (!p) throw new HttpError(404, 'Plan introuvable');
  const items = await query(
    `SELECT id, role, resource_kind, resource_id, resource_code, resource_label, action, distance_km, details,
            ST_X(from_geom) from_lon, ST_Y(from_geom) from_lat, ST_X(target_geom) lon, ST_Y(target_geom) lat, ST_AsGeoJSON(zone, 5)::json zone
       FROM deployment_items WHERE plan_id = $1 ORDER BY role, (action = 'prepositionner') DESC, (details->>'poids_couvert')::float DESC NULLS LAST`, [req.params.id]);
  res.json({ ...p, items });
}));

const proposeSchema = z.object({
  kind: z.enum(['auto', 'risque', 'danger']).default('auto'),
  min_class: z.coerce.number().int().min(1).max(4).optional(),
  wilaya: z.coerce.number().int().positive().optional(),
  delai_cible_min: z.coerce.number().int().min(5).max(120).optional(),
  deplacement_max_km: z.coerce.number().min(0).max(300).optional(),
  verification: z.boolean().default(true),
  foret: z.enum(['oui', 'non']).default('oui'),
});

preventionRouter.post('/plans', requirePerm('deployment.propose'), ah(async (req, res) => {
  const b = parse(proposeSchema, req.body ?? {});
  // Un responsable territorial ne propose que pour sa propre wilaya
  const own = await decisionWilaya(req);
  if (own) { if (b.wilaya && b.wilaya !== own) throw new HttpError(403, 'Proposition limitée à votre wilaya'); b.wilaya = own; }
  const p = await computeProposal({ kind: b.kind, minClass: b.min_class, wilaya: b.wilaya, foretSeulement: b.foret === 'oui', delaiMin: b.delai_cible_min, deplacementMaxKm: b.deplacement_max_km, verification: b.verification });
  if (!p) throw new HttpError(409, 'Aucune carte de danger ni de risque disponible');
  const plan = await savePlan(p, req.user!.id, b.wilaya);
  await audit(req, 'deployment.propose', 'deployment_plan', plan.id, { reference: plan.reference, params: p.params });
  res.status(201).json({ ...plan, summary: p.summary });
}));

preventionRouter.post('/plans/:id/validate', requirePerm('deployment.validate'), ah(async (req, res) => {
  const { comment } = parse(z.object({ comment: z.string().max(1000).optional() }), req.body ?? {});
  const result = await tx(async (c) => {
    const p = await one(`SELECT * FROM deployment_plans WHERE id = $1 FOR UPDATE`, [req.params.id], c);
    if (!p) throw new HttpError(404, 'Plan introuvable');
    if (p.status !== 'proposition') throw new HttpError(409, `Plan déjà ${p.status}`);
    const own = await decisionWilaya(req);
    if (own && p.wilaya_code !== own) throw new HttpError(403, 'Validation limitée aux plans de votre wilaya');
    // Un seul plan actif par périmètre (national ou wilaya) : le précédent est clos, ses moyens retournent à leur base
    const prev = await query(`SELECT id FROM deployment_plans WHERE status = 'actif' AND wilaya_code IS NOT DISTINCT FROM $1`, [p.wilaya_code], c);
    for (const o of prev) {
      await query(`UPDATE intervention_units SET statut = 'disponible', position_geom = base_geom, position_at = now(), plan_id = NULL, updated_at = now()
                    WHERE plan_id = $1 AND statut = 'prepositionne'`, [o.id], c);
      await query(`UPDATE deployment_plans SET status = 'clos', closed_at = now() WHERE id = $1`, [o.id], c);
    }
    const items = await query(`SELECT resource_id, resource_code, ST_X(target_geom) lon, ST_Y(target_geom) lat FROM deployment_items
                                WHERE plan_id = $1 AND action = 'prepositionner' AND resource_kind = 'unite'`, [p.id], c);
    const skipped: string[] = [];
    let moved = 0;
    for (const i of items) {
      const r = await query(
        `UPDATE intervention_units SET statut = 'prepositionne', position_geom = ST_SetSRID(ST_MakePoint($2,$3),4326), position_at = now(), plan_id = $4, updated_at = now()
          WHERE id = $1 AND statut IN ('disponible', 'prepositionne') RETURNING id`, [i.resource_id, i.lon, i.lat, p.id], c);
      if (r.length) moved++; else skipped.push(i.resource_code);
    }
    await query(`UPDATE deployment_plans SET status = 'actif', decided_by = $2, decided_at = now(), decision_comment = $3 WHERE id = $1`, [p.id, req.user!.id, comment ?? null], c);
    return { reference: p.reference, moved, skipped, closed: prev.length };
  });
  await audit(req, 'deployment.validate', 'deployment_plan', req.params.id, result);
  invalidatePreventionCache(); emit('layers:refresh', { kind: 'units' });
  res.json({ ok: true, ...result, message: `${result.moved} moyen(s) prépositionné(s)${result.skipped.length ? ` ; non déplacés (devenus indisponibles ou engagés) : ${result.skipped.join(', ')}` : ''}` });
}));

preventionRouter.post('/plans/:id/reject', requirePerm('deployment.validate'), ah(async (req, res) => {
  const { comment } = parse(z.object({ comment: z.string().min(3, 'Motif requis').max(1000) }), req.body ?? {});
  const r = await query(`UPDATE deployment_plans SET status = 'rejete', decided_by = $2, decided_at = now(), decision_comment = $3 WHERE id = $1 AND status = 'proposition' RETURNING reference`,
    [req.params.id, req.user!.id, comment]);
  if (!r.length) throw new HttpError(409, 'Seule une proposition peut être rejetée');
  await audit(req, 'deployment.reject', 'deployment_plan', req.params.id, { comment });
  res.json({ ok: true });
}));

preventionRouter.post('/plans/:id/close', requirePerm('deployment.validate'), ah(async (req, res) => {
  const n = await tx(async (c) => {
    const p = await one(`SELECT status FROM deployment_plans WHERE id = $1 FOR UPDATE`, [req.params.id], c);
    if (!p) throw new HttpError(404, 'Plan introuvable');
    if (p.status !== 'actif') throw new HttpError(409, 'Seul un plan actif peut être clos');
    const r = await query(`UPDATE intervention_units SET statut = 'disponible', position_geom = base_geom, position_at = now(), plan_id = NULL, updated_at = now()
                            WHERE plan_id = $1 AND statut = 'prepositionne' RETURNING id`, [req.params.id], c);
    await query(`UPDATE deployment_plans SET status = 'clos', closed_at = now() WHERE id = $1`, [req.params.id], c);
    return r.length;
  });
  await audit(req, 'deployment.close', 'deployment_plan', req.params.id, { retour_base: n });
  invalidatePreventionCache(); emit('layers:refresh', { kind: 'units' });
  res.json({ ok: true, retour_base: n });
}));

// ------------------------------------------------------------------ Suivi des incendies en cours
suiviRouter.get('/fires', requirePerm('fires.read'), filterByTerritory('wilaya_code'), ah(async (_req, res) => { res.json(await activeFires()); }));

suiviRouter.get('/fires/:id([0-9a-fA-F-]{36})', requirePerm('fires.read'), ah(async (req, res) => {
  const s = await fireSituation(req.params.id, await scopeOf(req));
  if (!s) throw new HttpError(404, 'Incendie introuvable');
  res.json(s);
}));

/** Géométries de la situation (périmètre observé, prévisions, enjeux, eau, moyens) pour la carte. */
suiviRouter.get('/fires/:id([0-9a-fA-F-]{36})/geo', requirePerm('fires.read'), ah(async (req, res) => {
  const r = await one(
    `WITH f AS (SELECT * FROM fires WHERE id = $1),
     sim AS (SELECT id FROM simulations WHERE fire_id = $1 AND status = 'terminee' ORDER BY created_at DESC LIMIT 1)
     SELECT json_build_object('type', 'FeatureCollection', 'features', COALESCE(json_agg(x.f), '[]'::json)) fc FROM (
       SELECT json_build_object('type','Feature','geometry', ST_AsGeoJSON(f.ignition_geom, 6)::json, 'properties', json_build_object('kind','eclosion','code', f.code)) f FROM f
       UNION ALL
       SELECT json_build_object('type','Feature','geometry', ST_AsGeoJSON(p.geom, 6)::json, 'properties', json_build_object('kind','perimetre','observe_le', p.observed_at, 'surface_ha', round(p.area_ha::numeric,1)))
         FROM (SELECT * FROM fire_perimeters WHERE fire_id = $1 ORDER BY observed_at DESC LIMIT 1) p
       UNION ALL
       SELECT json_build_object('type','Feature','geometry', ST_AsGeoJSON(sp.geom, 6)::json, 'properties', json_build_object('kind','prevision','type', sp.kind, 'horizon_min', sp.horizon_min, 'probabilite', sp.probability, 'surface_ha', round(sp.area_ha::numeric,1), 'valide_a', sp.valid_at))
         FROM simulated_perimeters sp WHERE sp.simulation_id = (SELECT id FROM sim)
       UNION ALL
       SELECT json_build_object('type','Feature','geometry', ST_AsGeoJSON(s.geom, 6)::json, 'properties', json_build_object('kind','enjeu','id', s.id, 'nom', s.nom, 'categorie', s.categorie))
         FROM f, sensitive_sites s WHERE ST_DWithin(s.geom::geography, f.ignition_geom::geography, 10000)
       UNION ALL
       SELECT json_build_object('type','Feature','geometry', ST_AsGeoJSON(w.geom, 6)::json, 'properties', json_build_object('kind','eau','nom', w.nom, 'type', w.type))
         FROM f, water_points w WHERE ST_DWithin(w.geom::geography, f.ignition_geom::geography, 15000)
       UNION ALL
       SELECT json_build_object('type','Feature','geometry', ST_AsGeoJSON(u.position_geom, 6)::json, 'properties', json_build_object('kind','moyen','code', u.code, 'nom', u.nom, 'type', u.type, 'statut', u.statut))
         FROM f, intervention_units u WHERE u.fire_id = f.id OR (u.statut IN ('disponible','prepositionne') AND ST_DWithin(u.position_geom::geography, f.ignition_geom::geography, 40000))
     ) x`, [req.params.id]);
  res.json(r!.fc);
}));

const engageSchema = z.object({ unit_id: z.string().uuid(), mission: z.string().max(300).optional(), comment: z.string().max(1000).optional() });
suiviRouter.post('/fires/:id([0-9a-fA-F-]{36})/engagements', requirePerm('fires.manage'), ah(async (req, res) => {
  const b = parse(engageSchema, req.body);
  const r = await tx(async (c) => {
    const f = await one(`SELECT id, code, status, ST_X(ignition_geom) lon, ST_Y(ignition_geom) lat FROM fires WHERE id = $1`, [req.params.id], c);
    if (!f) throw new HttpError(404, 'Incendie introuvable');
    if (f.status === 'eteint') throw new HttpError(409, 'Incendie éteint');
    const u = await one(`SELECT id, code, statut FROM intervention_units WHERE id = $1 FOR UPDATE`, [b.unit_id], c);
    if (!u) throw new HttpError(404, 'Moyen introuvable');
    if (u.statut === 'engage') throw new HttpError(409, `${u.code} est déjà engagé sur un incendie`);
    if (u.statut === 'indisponible') throw new HttpError(409, `${u.code} est indisponible`);
    const e = await one(`INSERT INTO fire_engagements (fire_id, unit_id, engaged_by, mission, comment) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [f.id, u.id, req.user!.id, b.mission ?? null, b.comment ?? null], c);
    // La position du moyen n'est pas modifiée : elle sera mise à jour par l'opérateur ou la télémétrie (jamais supposée)
    await query(`UPDATE intervention_units SET statut = 'engage', fire_id = $2, plan_id = NULL, updated_at = now() WHERE id = $1`, [u.id, f.id], c);
    return { engagement_id: e!.id, unit: u.code, fire: f.code };
  });
  await audit(req, 'fire.engage_unit', 'fire', req.params.id, r);
  invalidatePreventionCache(); emit('layers:refresh', { kind: 'units' });
  res.status(201).json(r);
}));

suiviRouter.post('/engagements/:id/release', requirePerm('fires.manage'), ah(async (req, res) => {
  const { comment } = parse(z.object({ comment: z.string().max(1000).optional() }), req.body ?? {});
  const r = await tx(async (c) => {
    const e = await one(`SELECT e.id, e.unit_id, e.fire_id FROM fire_engagements e WHERE e.id = $1 AND e.released_at IS NULL FOR UPDATE`, [req.params.id], c);
    if (!e) throw new HttpError(404, 'Engagement introuvable ou déjà levé');
    await query(`UPDATE fire_engagements SET released_at = now(), released_by = $2, comment = COALESCE($3, comment) WHERE id = $1`, [e.id, req.user!.id, comment ?? null], c);
    await query(`UPDATE intervention_units SET statut = 'disponible', fire_id = NULL, position_geom = base_geom, position_at = now(), updated_at = now() WHERE id = $1`, [e.unit_id], c);
    return e;
  });
  await audit(req, 'fire.release_unit', 'fire', r.fire_id, { unit_id: r.unit_id });
  invalidatePreventionCache(); emit('layers:refresh', { kind: 'units' });
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ Suivi d'un incendie par drone
/** Cible du suivi : centre du dernier périmètre observé, sinon point d'éclosion. */
async function fireTarget(fireId: string) {
  return one<{ lon: number; lat: number; zone: any; demo: boolean; code: string; wilaya_code: number }>(
    `SELECT ST_X(c) lon, ST_Y(c) lat, f.is_demo demo, f.code, f.wilaya_code,
            ST_AsGeoJSON(ST_Buffer(COALESCE(p.geom, f.ignition_geom)::geography, 500)::geometry, 6)::json zone
       FROM fires f LEFT JOIN LATERAL (SELECT geom FROM fire_perimeters WHERE fire_id = f.id ORDER BY observed_at DESC LIMIT 1) p ON true,
            LATERAL (SELECT ST_PointOnSurface(COALESCE(p.geom, f.ignition_geom)) c) x
      WHERE f.id = $1`, [fireId]);
}

suiviRouter.get('/fires/:id([0-9a-fA-F-]{36})/drone-candidates', requirePerm('missions.propose'), ah(async (req, res) => {
  const t = await fireTarget(req.params.id);
  if (!t) throw new HttpError(404, 'Incendie introuvable');
  const duree = Math.min(240, Math.max(10, Number(req.query.duree_min ?? 30)));
  const { candidates } = await droneCandidates(t, pool, duree, await scopeOf(req));
  res.json({ cible: { lon: t.lon, lat: t.lat }, duree_min: duree, candidats: candidates.sort((a, b) => Number(b.feasible) - Number(a.feasible) || b.suitability - a.suitability) });
}));

const followSchema = z.object({
  drone_id: z.string().uuid(),
  duree_min: z.coerce.number().int().min(10).max(240).default(30),
  rayon_m: z.coerce.number().int().min(150).max(3000).default(600),
  altitude_m: z.coerce.number().int().min(30).max(120).default(100), // 120 m : plafond usuel des vols de drones civils
  intervalle_photo_s: z.coerce.number().int().min(10).max(600).default(60),
  note: z.string().max(1000).optional(),
});
suiviRouter.post('/fires/:id([0-9a-fA-F-]{36})/drone-mission', requirePerm('missions.propose'), ah(async (req, res) => {
  const b = parse(followSchema, req.body);
  const t = await fireTarget(req.params.id);
  if (!t) throw new HttpError(404, 'Incendie introuvable');
  const { candidates } = await droneCandidates(t, pool, b.duree_min, await scopeOf(req));
  const c = candidates.find((x) => x.resourceId === b.drone_id);
  if (!c) throw new HttpError(400, 'Ce drone ne figure pas parmi les drones disponibles de votre territoire');
  if (!c.feasible) throw new HttpError(409, `Drone non adapté : ${c.reasons.join(' ; ')}`);
  const m = await one(
    `INSERT INTO verification_missions (fire_id, kind, resource_type, resource_id, proposal, zone, route, proposed_by, is_demo)
     VALUES ($1, 'suivi_incendie', 'drone', $2, $3, ST_SetSRID(ST_GeomFromGeoJSON($4),4326),
             (SELECT ST_MakeLine(d.geom, ST_SetSRID(ST_MakePoint($5,$6),4326)) FROM drones d WHERE d.id::text = $2), $7, $8) RETURNING id`,
    [req.params.id, b.drone_id, JSON.stringify({ ...c, suivi: { duree_min: b.duree_min, rayon_m: b.rayon_m, altitude_m: b.altitude_m, intervalle_photo_s: b.intervalle_photo_s }, note: b.note ?? null }),
     JSON.stringify(t.zone), t.lon, t.lat, req.user!.id, t.demo]);
  await audit(req, 'mission.propose', 'mission', m!.id, { fire: req.params.id, kind: 'suivi_incendie', drone: c.code });
  emit('fire:upsert', { id: req.params.id });
  res.status(201).json({ id: m!.id, message: `Mission de suivi proposée avec ${c.code} : à valider (autorisations, météo, déconfliction).` });
}));
