import { scopeOf, territoryParam } from '../services/territory';
import { Router } from 'express';
import { z } from 'zod';
import { ALERT_STATUSES, ALERT_TRANSITIONS, hasPermission, type AlertStatus } from '@fdz/shared';
import { ah, HttpError, pagination, parse } from '../api/http';
import { one, pool, query, tx } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { recomputeAlert, setAlertStatus } from '../alerts/engine';
import { proposeVerification } from '../alerts/verification';
import { broadcastNotifications } from '../services/notifications';

export const alertsRouter = Router();
// Toute route /:id : l'alerte doit être dans le territoire de l'utilisateur
alertsRouter.param('id', territoryParam(`SELECT wilaya_code w FROM alerts WHERE id::text = $1`, 'Alerte'));

alertsRouter.get(
  '/',
  requirePerm('alerts.read'),
  ah(async (req, res) => {
    const { page, pageSize, offset } = pagination(req.query);
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (req.query.status) add('a.status = ANY(?::alert_status[])', String(req.query.status).split(','));
    if (req.query.open === 'true') add('a.status = ANY(?::alert_status[])', ['nouvelle', 'attente_verification', 'en_verification', 'confirmee', 'incendie_actif']);
    if (req.query.wilaya) add('a.wilaya_code = ?', Number(req.query.wilaya));
    if (req.query.level) add('a.priority_level = ANY(?::priority_level[])', String(req.query.level).split(','));
    if (req.query.from) add('a.last_observed_at >= ?', new Date(String(req.query.from)));
    if (req.query.to) add('a.first_observed_at <= ?', new Date(String(req.query.to)));
    if (req.query.source) add('? = ANY(a.source_types)', String(req.query.source));
    // Compétence territoriale (wilaya, ou wilaya et voisines) : filtrage côté serveur
    const scope = await scopeOf(req);
    if (scope) add('a.wilaya_code = ANY(?::int[])', scope);
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const sort = req.query.sort === 'recent' ? 'a.last_observed_at DESC' : 'a.priority_score DESC, a.last_observed_at DESC';
    const rows = await query(
      `SELECT a.id, a.code, a.status, a.priority_score, a.priority_level, a.wilaya_code, w.nom_fr AS wilaya,
              a.first_observed_at, a.last_observed_at, a.observation_count, a.source_types::text[] AS source_types, a.in_forest,
              a.location_uncertainty_m, ST_X(a.geom) lon, ST_Y(a.geom) lat, a.is_demo, a.fire_id, u.full_name AS assigned_name,
              COUNT(*) OVER() AS total
         FROM alerts a LEFT JOIN wilayas w ON w.code = a.wilaya_code LEFT JOIN users u ON u.id = a.assigned_to
         ${w} ORDER BY ${sort} LIMIT ${pageSize} OFFSET ${offset}`,
      params,
    );
    res.json({ items: rows.map(({ total, ...r }) => r), total: rows[0]?.total ?? 0, page, pageSize });
  }),
);

alertsRouter.get(
  '/:id',
  requirePerm('alerts.read'),
  ah(async (req, res) => {
    const a = await one(
      `SELECT a.*, a.source_types::text[] AS source_types, ST_X(a.geom) lon, ST_Y(a.geom) lat, w.nom_fr AS wilaya, w.nom_ar AS wilaya_ar, u.full_name AS assigned_name
         FROM alerts a LEFT JOIN wilayas w ON w.code = a.wilaya_code LEFT JOIN users u ON u.id = a.assigned_to
        WHERE a.id = $1`,
      [req.params.id],
    );
    if (!a) throw new HttpError(404, 'Alerte introuvable');
    delete a.geom;
    const canSeePersonal = hasPermission(req.user!.role, 'reports.read_personal');
    const [observations, history, missions, rules] = await Promise.all([
      query(
        `SELECT o.id, o.source_type, o.source_ref, o.observed_at, o.received_at, ST_X(o.geom) lon, ST_Y(o.geom) lat,
                o.location_uncertainty_m, o.confidence, o.description, o.payload, o.correlation, o.is_demo,
                u.full_name AS created_by_name
           FROM alert_observations o LEFT JOIN users u ON u.id = o.created_by WHERE o.alert_id = $1 ORDER BY o.observed_at`,
        [req.params.id],
      ),
      query(
        `SELECT h.*, u.full_name AS user_name FROM alert_status_history h LEFT JOIN users u ON u.id = h.user_id
          WHERE h.alert_id = $1 ORDER BY h.created_at`,
        [req.params.id],
      ),
      query(
        `SELECT m.*, ST_AsGeoJSON(m.route)::json AS route_geojson, v.full_name AS validated_by_name, p.full_name AS proposed_by_name
           FROM verification_missions m LEFT JOIN users v ON v.id = m.validated_by LEFT JOIN users p ON p.id = m.proposed_by
          WHERE m.alert_id = $1 ORDER BY m.proposed_at DESC`,
        [req.params.id],
      ),
      query(
        `SELECT h.created_at, h.details, r.name, r.description, r.actions FROM alert_rule_hits h
           JOIN alert_rules r ON r.id = h.rule_id WHERE h.alert_id = $1`,
        [req.params.id],
      ),
    ]);
    // Données personnelles des signalements publics : masquées hors rôles habilités
    for (const o of observations) {
      if (o.source_type === 'citoyen' && o.payload) {
        if (!canSeePersonal) delete o.payload.contact_phone;
      }
    }
    res.json({ ...a, observations, history, missions: missions.map(({ route, ...m }) => m), rules, allowedTransitions: ALERT_TRANSITIONS[a.status as AlertStatus] });
  }),
);

alertsRouter.post(
  '/:id/status',
  requirePerm('alerts.update_status'),
  ah(async (req, res) => {
    const body = parse(z.object({ status: z.enum(ALERT_STATUSES), comment: z.string().max(2000).optional() }), req.body);
    await tx(async (c) => {
      const a = await one('SELECT status FROM alerts WHERE id = $1 FOR UPDATE', [req.params.id], c);
      if (!a) throw new HttpError(404, 'Alerte introuvable');
      if (!ALERT_TRANSITIONS[a.status as AlertStatus].includes(body.status))
        throw new HttpError(409, `Transition interdite : ${a.status} → ${body.status}`);
      if (body.status === 'incendie_actif') throw new HttpError(409, 'Utiliser « Ouvrir un dossier incendie » pour passer en incendie actif');
      if (['faux_signalement', 'non_confirmee'].includes(body.status) && !body.comment)
        throw new HttpError(400, 'Un commentaire justificatif est obligatoire pour infirmer une alerte');
      await setAlertStatus(req.params.id, body.status, req.user!.id, body.comment ?? null, c);
      // décision prise directement sur l'alerte : un constat de télépilote en attente est classé
      if (!['nouvelle', 'attente_verification', 'en_verification'].includes(body.status))
        await c.query(`UPDATE verification_missions SET constat_statut = 'ecarte', constat_motif = 'Décision prise directement sur l''alerte', constat_valide_par = $2, constat_valide_at = now()
                        WHERE alert_id = $1 AND constat_statut = 'a_valider'`, [req.params.id, req.user!.id]);
      await audit(req, 'alert.status', 'alert', req.params.id, { from: a.status, to: body.status, comment: body.comment }, c);
    });
    emit('alert:upsert', { id: req.params.id });
    res.json({ ok: true });
  }),
);

alertsRouter.post(
  '/:id/assign',
  requirePerm('alerts.assign'),
  ah(async (req, res) => {
    const { userId } = parse(z.object({ userId: z.string().uuid().nullable() }), req.body);
    await query('UPDATE alerts SET assigned_to = $2, updated_at = now() WHERE id = $1', [req.params.id, userId]);
    await audit(req, 'alert.assign', 'alert', req.params.id, { userId });
    emit('alert:upsert', { id: req.params.id });
    res.json({ ok: true });
  }),
);

alertsRouter.post(
  '/:id/recompute',
  requirePerm('alerts.update_status'),
  ah(async (req, res) => {
    const notes = await tx((c) => recomputeAlert(req.params.id, c));
    broadcastNotifications(notes);
    emit('alert:upsert', { id: req.params.id });
    res.json({ ok: true });
  }),
);

/** Moyens de vérification proposés (calcul, aucun engagement). */
alertsRouter.get(
  '/:id/verification-candidates',
  requirePerm('missions.propose'),
  ah(async (req, res) => {
    res.json(await proposeVerification(req.params.id, pool));
  }),
);

/** Création d'une proposition de mission (statut « proposee »). */
alertsRouter.post(
  '/:id/missions',
  requirePerm('missions.propose'),
  ah(async (req, res) => {
    const body = parse(
      z.object({ resourceType: z.enum(['drone', 'vigie', 'camera', 'equipe']), resourceId: z.string().min(1), note: z.string().max(1000).optional() }),
      req.body,
    );
    const { target, candidates } = await proposeVerification(req.params.id, pool);
    const cand = candidates.find((c) => c.resourceType === body.resourceType && c.resourceId === body.resourceId);
    if (body.resourceType !== 'equipe' && !cand) throw new HttpError(400, 'Ce moyen ne figure pas parmi les moyens proposés pour cette alerte');
    if (cand && !cand.feasible) throw new HttpError(409, `Moyen non adapté : ${cand.reasons.join(' ; ')}`);
    const routeSql = body.resourceType === 'drone'
      ? `(SELECT ST_MakeLine(d.geom, ST_SetSRID(ST_MakePoint($5,$6),4326)) FROM drones d WHERE d.id::text = $3)`
      : 'NULL';
    const m = await one(
      `INSERT INTO verification_missions (alert_id, resource_type, resource_id, proposal, zone, route, proposed_by, is_demo)
       VALUES ($1,$2,$3,$4,
         ST_Buffer(ST_SetSRID(ST_MakePoint($5,$6),4326)::geography, GREATEST(500, (SELECT location_uncertainty_m FROM alerts WHERE id=$1)))::geometry,
         ${routeSql}, $7, (SELECT is_demo FROM alerts WHERE id=$1)) RETURNING id`,
      [req.params.id, body.resourceType, body.resourceId, JSON.stringify({ ...(cand ?? {}), note: body.note ?? null }), target.lon, target.lat, req.user!.id],
    );
    await audit(req, 'mission.propose', 'mission', m!.id, { alert: req.params.id, ...body });
    emit('alert:upsert', { id: req.params.id });
    res.status(201).json({ id: m!.id });
  }),
);

/** Ouverture du dossier incendie à partir d'une alerte confirmée. */
alertsRouter.post(
  '/:id/fire',
  requirePerm('fires.manage'),
  ah(async (req, res) => {
    const body = parse(z.object({ vegetationType: z.string().max(200).optional(), commune: z.string().max(200).optional(), comment: z.string().max(2000).optional() }), req.body);
    const fireId = await tx(async (c) => {
      const a = await one('SELECT * FROM alerts WHERE id = $1 FOR UPDATE', [req.params.id], c);
      if (!a) throw new HttpError(404, 'Alerte introuvable');
      if (a.status !== 'confirmee') throw new HttpError(409, 'Seule une alerte confirmée par vérification peut ouvrir un dossier incendie');
      const f = await one(
        `INSERT INTO fires (code, alert_id, ignition_geom, first_detected_at, wilaya_code, commune, vegetation_type, responsible, is_demo)
         VALUES ('INC-' || to_char(now(),'YYYY') || '-' || lpad(nextval('fire_code_seq')::text, 5, '0'),
                 $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [a.id, a.geom, a.first_observed_at, a.wilaya_code, body.commune ?? null, body.vegetationType ?? null, req.user!.id, a.is_demo],
        c,
      );
      await c.query('UPDATE alerts SET fire_id = $2 WHERE id = $1', [a.id, f!.id]);
      await setAlertStatus(a.id, 'incendie_actif', req.user!.id, body.comment ?? 'Ouverture du dossier incendie', c);
      await audit(req, 'fire.create', 'fire', f!.id, { alert: a.id }, c);
      return f!.id;
    });
    emit('alert:upsert', { id: req.params.id });
    emit('fire:upsert', { id: fireId });
    res.status(201).json({ id: fireId });
  }),
);
