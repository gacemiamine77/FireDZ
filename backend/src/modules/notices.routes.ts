/**
 * Service central des notifications multi-publics.
 * - Personnel : diffusion immédiate (application, push des agents selon rôle et wilaya).
 * - Population : TOUJOURS soumise à validation par une seconde personne habilitée (créateur ≠ validateur),
 *   conformément à l'exigence de validation par les autorités compétentes.
 */
import { filterByTerritory } from '../services/territory';
import { Router } from 'express';
import { z } from 'zod';
import { ROLES } from '@fdz/shared';
import { ah, HttpError, parse } from '../api/http';
import { one, query } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { sendPush } from '../services/push';

export const noticesRouter = Router();

const LEVELS = ['information', 'vigilance', 'alerte', 'alerte_prioritaire', 'consigne_officielle'] as const;

const schema = z.object({
  audience: z.enum(['personnel', 'public']),
  level: z.enum(LEVELS),
  title: z.string().min(3).max(200), body: z.string().min(3).max(2000),
  title_ar: z.string().max(200).optional(), body_ar: z.string().max(2000).optional(),
  wilaya_code: z.number().int().min(1).max(58).nullable().optional(), commune: z.string().max(200).optional(),
  zone: z.object({ type: z.enum(['Polygon', 'MultiPolygon']), coordinates: z.array(z.any()) }).optional(),
  alert_id: z.string().uuid().optional(), target_roles: z.array(z.enum(ROLES)).optional(),
  recommended_actions: z.array(z.string().max(300)).max(10).optional(),
  expires_at: z.coerce.date().optional(), source: z.string().max(200).optional(),
});

/** Diffuse un message déjà validé (application + push ciblé). */
export async function publishNotice(id: number) {
  const n = await one(`SELECT *, target_roles::text[] AS target_roles FROM notifications WHERE id = $1`, [id]);
  const push = await sendPush({ audience: n.audience, wilayaCode: n.wilaya_code, commune: n.commune, roles: n.target_roles },
    { title: n.title, body: n.body, title_ar: n.title_ar, body_ar: n.body_ar, data: { notice_id: n.id, alert_id: n.alert_id, level: n.level } });
  const delivery = { ...(n.delivery ?? {}), in_app: 'diffusee', push: push.statut, push_destinataires: push.destinataires };
  await query(`UPDATE notifications SET delivery = $2 WHERE id = $1`, [id, delivery]);
  emit(n.audience === 'public' ? 'notice:public' : 'notification', { ...n, delivery });
  return delivery;
}

noticesRouter.post('/', requirePerm('notices.create'), ah(async (req, res) => {
  const b = parse(schema, req.body);
  if (req.user!.role === 'responsable_wilaya' && b.wilaya_code !== req.user!.wilayaCode)
    throw new HttpError(403, 'Un responsable de wilaya ne peut émettre que pour sa wilaya');
  const status = b.audience === 'public' ? 'attente_validation' : 'publiee';
  const n = await one(
    `INSERT INTO notifications (audience, status, level, title, body, title_ar, body_ar, wilaya_code, commune, zone, alert_id, target_roles,
        recommended_actions, expires_at, source, created_by, channels)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $10::text IS NULL THEN NULL ELSE ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($10),4326)) END,
             $11,$12,$13,$14,$15,$16, ARRAY['in_app','push']) RETURNING id`,
    [b.audience, status, b.level, b.title, b.body, b.title_ar ?? null, b.body_ar ?? null, b.wilaya_code ?? null, b.commune ?? null,
     b.zone ? JSON.stringify(b.zone) : null, b.alert_id ?? null, b.target_roles ?? null, b.recommended_actions ?? null,
     b.expires_at ?? null, b.source ?? req.user!.fullName, req.user!.id]);
  await audit(req, 'notice.create', 'notice', String(n!.id), { audience: b.audience, level: b.level, status });
  const delivery = status === 'publiee' ? await publishNotice(n!.id) : null;
  res.status(201).json({ id: n!.id, status, delivery,
    message: status === 'attente_validation' ? 'Message destiné à la population : en attente de validation par une seconde autorité habilitée.' : undefined });
}));

noticesRouter.get('/', requirePerm('alerts.read'), filterByTerritory('wilaya_code'), ah(async (req, res) => {
  res.json(await query(
    `SELECT n.id, n.audience, n.status, n.level, n.title, n.body, n.title_ar, n.body_ar, n.wilaya_code, w.nom_fr wilaya, n.commune, n.alert_id,
            n.recommended_actions, n.expires_at, n.delivery, n.created_at, n.approved_at, n.rejection_reason, n.is_demo,
            c.full_name created_by_name, a.full_name approved_by_name, n.created_by
       FROM notifications n LEFT JOIN users c ON c.id = n.created_by LEFT JOIN users a ON a.id = n.approved_by LEFT JOIN wilayas w ON w.code = n.wilaya_code
      WHERE ($1::text IS NULL OR n.audience = $1) AND ($2::text IS NULL OR n.status = $2) AND n.created_by IS NOT NULL
      ORDER BY n.created_at DESC LIMIT 100`, [req.query.audience ? String(req.query.audience) : null, req.query.status ? String(req.query.status) : null]));
}));

noticesRouter.post('/:id/approve', requirePerm('notices.approve'), ah(async (req, res) => {
  const n = await one(`SELECT * FROM notifications WHERE id = $1`, [req.params.id]);
  if (!n) throw new HttpError(404, 'Message introuvable');
  if (n.status !== 'attente_validation') throw new HttpError(409, `Message ${n.status}`);
  if (n.created_by === req.user!.id) throw new HttpError(403, 'Double validation : le validateur doit être différent du rédacteur');
  if (req.user!.role === 'responsable_wilaya' && n.wilaya_code !== req.user!.wilayaCode) throw new HttpError(403, 'Hors de votre wilaya');
  await query(`UPDATE notifications SET status = 'publiee', approved_by = $2, approved_at = now() WHERE id = $1`, [n.id, req.user!.id]);
  const delivery = await publishNotice(n.id);
  await audit(req, 'notice.approve', 'notice', String(n.id), { delivery });
  res.json({ ok: true, delivery });
}));

noticesRouter.post('/:id/reject', requirePerm('notices.approve'), ah(async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().min(3).max(500) }), req.body);
  const r = await one(`UPDATE notifications SET status = 'rejetee', approved_by = $2, approved_at = now(), rejection_reason = $3
                        WHERE id = $1 AND status = 'attente_validation' RETURNING id`, [req.params.id, req.user!.id, reason]);
  if (!r) throw new HttpError(409, 'Message non en attente de validation');
  await audit(req, 'notice.reject', 'notice', req.params.id, { reason });
  res.json({ ok: true });
}));

noticesRouter.post('/:id/withdraw', requirePerm('notices.create'), ah(async (req, res) => {
  const r = await one(`UPDATE notifications SET status = 'retiree', expires_at = now() WHERE id = $1 AND status = 'publiee' RETURNING id, audience`, [req.params.id]);
  if (!r) throw new HttpError(409, 'Message non publié');
  await audit(req, 'notice.withdraw', 'notice', req.params.id);
  emit('notice:public', { id: r.id, withdrawn: true });
  res.json({ ok: true });
}));

/** Messages publics publiés et en vigueur (utilisé par la page publique et l'application citoyenne). */
export async function publicNotices(q: { wilaya?: number | null; lon?: number | null; lat?: number | null }) {
  return query(
    `SELECT n.id, n.level, n.title, n.body, n.title_ar, n.body_ar, n.wilaya_code, w.nom_fr wilaya, w.nom_ar wilaya_ar, n.commune,
            n.recommended_actions, n.created_at, n.expires_at, n.source, n.is_demo, n.safety_order_id, n.bulletin_id
       FROM notifications n LEFT JOIN wilayas w ON w.code = n.wilaya_code
      WHERE n.audience = 'public' AND n.status = 'publiee' AND (n.expires_at IS NULL OR n.expires_at > now())
        AND ( ($1::int IS NULL AND $2::float8 IS NULL) OR n.wilaya_code IS NULL OR n.wilaya_code = $1
              OR (n.zone IS NOT NULL AND $2::float8 IS NOT NULL AND ST_Intersects(n.zone, ST_SetSRID(ST_MakePoint($2,$3),4326))) )
      ORDER BY CASE n.level WHEN 'consigne_officielle' THEN 0 WHEN 'alerte_prioritaire' THEN 1 WHEN 'alerte' THEN 2 ELSE 3 END, n.created_at DESC
      LIMIT 50`, [q.wilaya ?? null, q.lon ?? null, q.lat ?? null]);
}
