/**
 * Information de la population (personnel) : bulletins de danger, ordres de mise en sécurité, points de rassemblement.
 * Toute diffusion vers la population exige une validation par une personne habilitée (notices.approve) ;
 * pour les ordres, le validateur doit être différent du rédacteur (double validation).
 */
import { filterByTerritory, territoryParam } from '../services/territory';
import { Router } from 'express';
import { z } from 'zod';
import { SAFETY_INSTRUCTIONS, SAFETY_LABELS, type SafetyInstruction } from '@fdz/shared';
import { ah, HttpError, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { sendPushMulti } from '../services/push';
import { approveBulletin, generateBulletin } from '../population/bulletins';
import { checkOrder, defaultTexts, proposeZone, targetOrder } from '../population/safety';

export const populationRouter = Router();
populationRouter.param('id', territoryParam((id, req) => req.path.startsWith('/orders/') ? { sql: `SELECT wilaya_codes w FROM safety_orders WHERE id::text = $1`, params: [id] }
  : req.path.startsWith('/assembly-points/') ? { sql: `SELECT wilaya_code w FROM assembly_points WHERE id::text = $1`, params: [id] } : null, 'Élément'));

const Geo = z.object({ type: z.string(), coordinates: z.array(z.any()) });
const Poly = Geo.refine((g) => g.type === 'Polygon' || g.type === 'MultiPolygon', 'Polygone attendu');
const Line = Geo.refine((g) => g.type === 'LineString' && g.coordinates.length >= 2, 'Ligne d\'au moins 2 points attendue');

// ---------------------------------------------------------------- bulletins de danger
populationRouter.get('/bulletins', requirePerm('alerts.read'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT b.id, b.valid_date, b.status, b.niveaux, b.methode, b.approved_at, b.rejection_reason, b.delivery, b.is_demo, b.created_at, u.full_name approved_by_name
       FROM risk_bulletins b LEFT JOIN users u ON u.id = b.approved_by ORDER BY b.valid_date DESC, b.id DESC LIMIT 30`));
}));

populationRouter.post('/bulletins/generate', requirePerm('notices.create'), ah(async (req, res) => {
  try {
    const r = await generateBulletin(req.body?.map_id);
    await audit(req, 'bulletin.generate', 'risk_bulletins', String(r.id), r);
    res.status(r.deja ? 200 : 201).json(r);
  } catch (e: any) { throw new HttpError(422, e.message); }
}));

populationRouter.post('/bulletins/:id/approve', requirePerm('notices.approve'), ah(async (req, res) => {
  try {
    const d = await approveBulletin(Number(req.params.id), req.user!.id);
    await audit(req, 'bulletin.approve', 'risk_bulletins', req.params.id, d);
    emit('notice:public', { bulletin: Number(req.params.id) });
    res.json({ ok: true, delivery: d });
  } catch (e: any) { throw new HttpError(e.status ?? 422, e.message); }
}));

populationRouter.post('/bulletins/:id/reject', requirePerm('notices.approve'), ah(async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().min(3).max(500) }), req.body);
  const r = await one(`UPDATE risk_bulletins SET status = 'rejetee', approved_by = $2, approved_at = now(), rejection_reason = $3
                        WHERE id = $1 AND status = 'attente_validation' RETURNING id`, [req.params.id, req.user!.id, reason]);
  if (!r) throw new HttpError(409, 'Bulletin non en attente de validation');
  await audit(req, 'bulletin.reject', 'risk_bulletins', req.params.id, { reason });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- points de rassemblement
populationRouter.get('/assembly-points', requirePerm('alerts.read'), filterByTerritory('wilaya_code'), ah(async (_req, res) => {
  res.json(await query(`SELECT id, nom, nom_ar, type, ST_X(geom) lon, ST_Y(geom) lat, capacite, adresse, telephone, wilaya_code, actif, source, is_demo
                          FROM assembly_points ORDER BY wilaya_code, nom`));
}));

const ApSchema = z.object({
  nom: z.string().min(2).max(200), nom_ar: z.string().max(200).optional(), type: z.enum(['point_rassemblement', 'centre_accueil', 'abri']).default('point_rassemblement'),
  lon: z.number().min(-9).max(12.5), lat: z.number().min(18.5).max(37.8), capacite: z.number().int().positive().optional(),
  adresse: z.string().max(300).optional(), telephone: z.string().max(40).optional(), actif: z.boolean().default(true), source: z.string().max(200).optional(),
});

populationRouter.post('/assembly-points', requirePerm('safety.manage'), ah(async (req, res) => {
  const b = parse(ApSchema, req.body);
  const r = await one(
    `INSERT INTO assembly_points (nom, nom_ar, type, geom, capacite, adresse, telephone, actif, source, wilaya_code)
     VALUES ($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326),$6,$7,$8,$9,$10,(SELECT code FROM fn_wilaya_for_point(ST_SetSRID(ST_MakePoint($4,$5),4326))))
     RETURNING id`, [b.nom, b.nom_ar ?? null, b.type, b.lon, b.lat, b.capacite ?? null, b.adresse ?? null, b.telephone ?? null, b.actif, b.source ?? req.user!.fullName]);
  await audit(req, 'assembly_point.create', 'assembly_points', String(r.id), b);
  res.status(201).json({ id: r.id });
}));

populationRouter.patch('/assembly-points/:id', requirePerm('safety.manage'), ah(async (req, res) => {
  const b = parse(ApSchema.partial(), req.body);
  const r = await one(
    `UPDATE assembly_points SET nom = COALESCE($2, nom), nom_ar = COALESCE($3, nom_ar), type = COALESCE($4, type), capacite = COALESCE($5, capacite),
            adresse = COALESCE($6, adresse), telephone = COALESCE($7, telephone), actif = COALESCE($8, actif),
            geom = CASE WHEN $9::float8 IS NULL THEN geom ELSE ST_SetSRID(ST_MakePoint($9,$10),4326) END WHERE id = $1 RETURNING id`,
    [req.params.id, b.nom ?? null, b.nom_ar ?? null, b.type ?? null, b.capacite ?? null, b.adresse ?? null, b.telephone ?? null, b.actif ?? null, b.lon ?? null, b.lat ?? null]);
  if (!r) throw new HttpError(404, 'Point inconnu');
  await audit(req, 'assembly_point.update', 'assembly_points', req.params.id, b);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- ordres de mise en sécurité
const OrderSchema = z.object({
  instruction: z.enum(SAFETY_INSTRUCTIONS),
  title: z.string().min(3).max(200).optional(), title_ar: z.string().max(200).optional(),
  message: z.string().min(3).max(2000).optional(), message_ar: z.string().max(2000).optional(),
  zone: Poly,
  routes: z.array(z.object({
    nom: z.string().min(2).max(200), nom_ar: z.string().max(200).optional(), consignes: z.string().max(500).optional(), consignes_ar: z.string().max(500).optional(),
    geometry: Line, assembly_point_id: z.number().int().optional(),
  })).max(20).default([]),
  assembly_point_ids: z.array(z.number().int()).max(30).default([]),
  alert_id: z.string().uuid().optional(), fire_id: z.string().uuid().optional(),
  expires_at: z.coerce.date().optional(),
});

async function orderDetail(id: number) {
  const o = await one(
    `SELECT o.id, o.reference, o.status, o.instruction, o.title, o.title_ar, o.message, o.message_ar, ST_AsGeoJSON(o.zone, 6)::json AS zone,
            round((ST_Area(o.zone::geography)/1e6)::numeric, 2) AS surface_km2, o.wilaya_codes, o.communes, o.alert_id, o.fire_id, o.checks,
            o.created_at, o.submitted_at, o.approved_at, o.lifted_at, o.rejection_reason, o.expires_at, o.delivery, o.is_demo, o.created_by,
            c.full_name created_by_name, a.full_name approved_by_name
       FROM safety_orders o LEFT JOIN users c ON c.id = o.created_by LEFT JOIN users a ON a.id = o.approved_by WHERE o.id = $1`, [id]);
  if (!o) return null;
  o.routes = await query(`SELECT id, nom, nom_ar, consignes, consignes_ar, assembly_point_id, ordre, ST_AsGeoJSON(geom, 6)::json AS geometry,
                                 round(ST_Length(geom::geography)) AS longueur_m FROM safety_routes WHERE order_id = $1 ORDER BY ordre, id`, [id]);
  o.assembly_points = await query(`SELECT ap.id, ap.nom, ap.nom_ar, ap.type, ST_X(ap.geom) lon, ST_Y(ap.geom) lat, ap.capacite, ap.adresse, ap.telephone
                                     FROM safety_order_points sp JOIN assembly_points ap ON ap.id = sp.assembly_point_id WHERE sp.order_id = $1`, [id]);
  return o;
}

async function writeOrderParts(c: any, id: number, b: z.infer<typeof OrderSchema>) {
  await c.query('DELETE FROM safety_routes WHERE order_id = $1', [id]);
  await c.query('DELETE FROM safety_order_points WHERE order_id = $1', [id]);
  let k = 1;
  for (const r of b.routes) {
    await c.query(`INSERT INTO safety_routes (order_id, nom, nom_ar, consignes, consignes_ar, geom, assembly_point_id, ordre)
                   VALUES ($1,$2,$3,$4,$5,ST_SetSRID(ST_GeomFromGeoJSON($6),4326),$7,$8)`,
      [id, r.nom, r.nom_ar ?? null, r.consignes ?? null, r.consignes_ar ?? null, JSON.stringify(r.geometry), r.assembly_point_id ?? null, k++]);
  }
  const pts = new Set([...b.assembly_point_ids, ...b.routes.map((r) => r.assembly_point_id).filter((x): x is number => !!x)]);
  for (const p of pts) await c.query('INSERT INTO safety_order_points (order_id, assembly_point_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, p]);
}

populationRouter.post('/orders/propose-zone', requirePerm('safety.manage'), ah(async (req, res) => {
  const b = parse(z.object({ fire_id: z.string().uuid().optional(), alert_id: z.string().uuid().optional(), simulation_id: z.string().uuid().optional(),
    horizon_min: z.number().int().positive().optional(), buffer_m: z.number().min(0).max(20000).default(1000) }), req.body);
  try { res.json(await proposeZone(b)); } catch (e: any) { throw new HttpError(e.status ?? 422, e.message); }
}));

populationRouter.get('/orders', requirePerm('alerts.read'), filterByTerritory('wilaya_codes'), ah(async (req, res) => {
  res.json(await query(
    `SELECT o.id, o.reference, o.status, o.instruction, o.title, o.wilaya_codes, o.communes, o.created_at, o.submitted_at, o.approved_at, o.lifted_at,
            o.checks, o.is_demo, o.created_by, c.full_name created_by_name, a.full_name approved_by_name,
            round((ST_Area(o.zone::geography)/1e6)::numeric, 2) AS surface_km2,
            (SELECT count(*)::int FROM safety_routes r WHERE r.order_id = o.id) AS itineraires
       FROM safety_orders o LEFT JOIN users c ON c.id = o.created_by LEFT JOIN users a ON a.id = o.approved_by
      WHERE ($1::text IS NULL OR o.status = $1) ORDER BY o.created_at DESC LIMIT 100`, [req.query.status ? String(req.query.status) : null]));
}));

populationRouter.get('/orders/:id', requirePerm('alerts.read'), ah(async (req, res) => {
  const o = await orderDetail(Number(req.params.id));
  if (!o) throw new HttpError(404, 'Ordre introuvable');
  res.json(o);
}));

populationRouter.post('/orders', requirePerm('safety.manage'), ah(async (req, res) => {
  const b = parse(OrderSchema, req.body);
  const def = await defaultTexts(b.instruction);
  const id = await tx(async (c) => {
    const ref = (await c.query(`SELECT 'MS-' || to_char(now(),'YYYYMMDD') || '-' || lpad((count(*)+1)::text, 3, '0') AS r FROM safety_orders WHERE created_at::date = now()::date`)).rows[0].r;
    const r = await c.query(
      `INSERT INTO safety_orders (reference, instruction, title, title_ar, message, message_ar, zone, alert_id, fire_id, created_by, expires_at, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($7),4326)),$8,$9,$10,$11,
               COALESCE((SELECT is_demo FROM alerts WHERE id = $8), (SELECT is_demo FROM fires WHERE id = $9), false)) RETURNING id`,
      [ref, b.instruction, b.title ?? def.title, b.title_ar ?? def.title_ar, b.message ?? def.message, b.message_ar ?? def.message_ar,
       JSON.stringify(b.zone), b.alert_id ?? null, b.fire_id ?? null, req.user!.id, b.expires_at ?? null]);
    await writeOrderParts(c, r.rows[0].id, b);
    return r.rows[0].id as number;
  });
  await targetOrder(id);
  const checks = await checkOrder(id);
  await audit(req, 'safety_order.create', 'safety_orders', String(id), { instruction: b.instruction });
  res.status(201).json({ ...(await orderDetail(id)), checks });
}));

populationRouter.put('/orders/:id', requirePerm('safety.manage'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = parse(OrderSchema, req.body);
  const cur = await one('SELECT status FROM safety_orders WHERE id = $1', [id]);
  if (!cur) throw new HttpError(404, 'Ordre introuvable');
  if (!['brouillon', 'rejetee', 'attente_validation'].includes(cur.status)) throw new HttpError(409, `Ordre ${cur.status} : non modifiable (en créer un nouveau)`);
  await tx(async (c) => {
    await c.query(`UPDATE safety_orders SET instruction = $2, title = COALESCE($3, title), title_ar = COALESCE($4, title_ar), message = COALESCE($5, message),
                     message_ar = COALESCE($6, message_ar), zone = ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($7),4326)), expires_at = $8,
                     status = 'brouillon', submitted_at = NULL, updated_at = now() WHERE id = $1`,
      [id, b.instruction, b.title ?? null, b.title_ar ?? null, b.message ?? null, b.message_ar ?? null, JSON.stringify(b.zone), b.expires_at ?? null]);
    await writeOrderParts(c, id, b);
  });
  await targetOrder(id);
  await checkOrder(id);
  await audit(req, 'safety_order.update', 'safety_orders', String(id), null);
  res.json(await orderDetail(id));
}));

populationRouter.post('/orders/:id/submit', requirePerm('safety.manage'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const cur = await one('SELECT status FROM safety_orders WHERE id = $1', [id]);
  if (!cur) throw new HttpError(404, 'Ordre introuvable');
  if (!['brouillon', 'rejetee'].includes(cur.status)) throw new HttpError(409, `Ordre ${cur.status}`);
  const checks = await checkOrder(id);
  const block = checks.filter((c) => c.gravite === 'bloquant');
  if (block.length) throw new HttpError(422, `Contrôles bloquants : ${block.map((c) => c.message).join(' ; ')}`);
  await query(`UPDATE safety_orders SET status = 'attente_validation', submitted_at = now() WHERE id = $1`, [id]);
  await audit(req, 'safety_order.submit', 'safety_orders', String(id), { avertissements: checks.filter((c) => c.gravite === 'avertissement').length });
  emit('safety:order', { id, status: 'attente_validation' });
  res.json({ ok: true, checks });
}));

populationRouter.post('/orders/:id/approve', requirePerm('notices.approve'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const o = await one('SELECT * FROM safety_orders WHERE id = $1', [id]);
  if (!o) throw new HttpError(404, 'Ordre introuvable');
  if (o.status !== 'attente_validation') throw new HttpError(409, `Ordre ${o.status}`);
  if (o.created_by === req.user!.id) throw new HttpError(403, 'Double validation : le validateur doit être différent du rédacteur');
  if (req.user!.role === 'responsable_wilaya' && !(o.wilaya_codes as number[]).every((w) => w === req.user!.wilayaCode))
    throw new HttpError(403, 'La zone déborde de votre wilaya : validation nationale requise');
  const checks = await checkOrder(id);
  const block = checks.filter((c) => c.gravite === 'bloquant');
  if (block.length) throw new HttpError(422, `Contrôles bloquants apparus depuis la soumission : ${block.map((c) => c.message).join(' ; ')}`);
  const lbl = SAFETY_LABELS[o.instruction as SafetyInstruction];
  const notice = await one(
    `INSERT INTO notifications (audience, status, level, title, body, title_ar, body_ar, wilaya_code, commune, zone, expires_at, source,
                                created_by, approved_by, approved_at, channels, safety_order_id, is_demo)
     VALUES ('public','publiee','consigne_officielle',$1,$2,$3,$4,$5,$6,$7,$8,'Autorités – ordre de mise en sécurité',$9,$10,now(),ARRAY['in_app','push'],$11,$12)
     RETURNING id`,
    [`${lbl.icon} ${o.title}`, `${o.message}${o.communes.length ? ` Secteur : ${o.communes.slice(0, 6).join(', ')}${o.communes.length > 6 ? '…' : ''}.` : ''}`,
     `${lbl.icon} ${o.title_ar ?? lbl.ar}`, o.message_ar, o.wilaya_codes.length === 1 ? o.wilaya_codes[0] : null,
     o.communes.length === 1 ? o.communes[0] : null, o.zone, o.expires_at, o.created_by, req.user!.id, id, o.is_demo]);
  const push = await sendPushMulti((o.wilaya_codes as number[]).map((w) => ({ audience: 'public' as const, wilayaCode: w })),
    { title: `${lbl.icon} ${o.title}`, body: o.message, title_ar: `${lbl.icon} ${o.title_ar ?? lbl.ar}`, body_ar: o.message_ar,
      data: { safety_order_id: id, instruction: o.instruction, notice_id: notice.id } });
  const delivery = { in_app: 'diffusee', push: push.statut, push_destinataires: push.destinataires };
  await query(`UPDATE safety_orders SET status = 'publiee', approved_by = $2, approved_at = now(), notice_id = $3, delivery = $4 WHERE id = $1`,
    [id, req.user!.id, notice.id, JSON.stringify(delivery)]);
  await query(`UPDATE notifications SET delivery = $2 WHERE id = $1`, [notice.id, JSON.stringify(delivery)]);
  await audit(req, 'safety_order.approve', 'safety_orders', String(id), delivery);
  emit('notice:public', { safety_order_id: id });
  emit('safety:order', { id, status: 'publiee' });
  res.json({ ok: true, delivery });
}));

populationRouter.post('/orders/:id/reject', requirePerm('notices.approve'), ah(async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().min(3).max(500) }), req.body);
  const r = await one(`UPDATE safety_orders SET status = 'rejetee', rejection_reason = $3, approved_by = $2, approved_at = now()
                        WHERE id = $1 AND status = 'attente_validation' RETURNING id`, [req.params.id, req.user!.id, reason]);
  if (!r) throw new HttpError(409, 'Ordre non en attente de validation');
  await audit(req, 'safety_order.reject', 'safety_orders', req.params.id, { reason });
  res.json({ ok: true });
}));

/** Levée de l'ordre par une autorité : retrait du message et notification de fin d'alerte aux mêmes wilayas. */
populationRouter.post('/orders/:id/lift', requirePerm('notices.approve'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const o = await one(`UPDATE safety_orders SET status = 'levee', lifted_by = $2, lifted_at = now() WHERE id = $1 AND status = 'publiee' RETURNING *`, [id, req.user!.id]);
  if (!o) throw new HttpError(409, 'Ordre non publié');
  await query(`UPDATE notifications SET status = 'retiree', expires_at = now() WHERE id = $1`, [o.notice_id]);
  const fin = await defaultTexts('fin_alerte');
  const lbl = SAFETY_LABELS.fin_alerte;
  const n = await one(
    `INSERT INTO notifications (audience, status, level, title, body, title_ar, body_ar, zone, expires_at, source, created_by, approved_by, approved_at, channels, safety_order_id, is_demo)
     VALUES ('public','publiee','information',$1,$2,$3,$4,$5, now() + interval '24 hours','Autorités – fin d''alerte',$6,$6,now(),ARRAY['in_app','push'],$7,$8) RETURNING id`,
    [`${lbl.icon} ${lbl.fr} – ${o.reference}`, `${fin.message}${o.communes.length ? ` Secteur : ${o.communes.slice(0, 6).join(', ')}.` : ''}`,
     `${lbl.icon} ${lbl.ar}`, fin.message_ar, o.zone, req.user!.id, id, o.is_demo]);
  const push = await sendPushMulti((o.wilaya_codes as number[]).map((w) => ({ audience: 'public' as const, wilayaCode: w })),
    { title: `${lbl.icon} ${lbl.fr}`, body: fin.message, title_ar: `${lbl.icon} ${lbl.ar}`, body_ar: fin.message_ar, data: { safety_order_id: id, instruction: 'fin_alerte', notice_id: n.id } });
  await audit(req, 'safety_order.lift', 'safety_orders', String(id), { push: push.statut });
  emit('notice:public', { safety_order_id: id, lifted: true });
  emit('safety:order', { id, status: 'levee' });
  res.json({ ok: true, push });
}));
