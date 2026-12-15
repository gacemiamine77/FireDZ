import { decisionWilaya, scopeOf, territoryParam } from '../services/territory';
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { setAlertStatus } from '../alerts/engine';

export const missionsRouter = Router();
missionsRouter.param('id', territoryParam(`SELECT wilaya_code w FROM verification_missions WHERE id::text = $1`, 'Mission'));

missionsRouter.get(
  '/',
  requirePerm('alerts.read'),
  ah(async (req, res) => {
    const rows = await query(
      `SELECT m.id, m.kind, m.alert_id, a.code AS alert_code, m.fire_id, f.code AS fire_code, m.wilaya_code, m.resource_type, m.resource_id,
              m.status, m.proposal, m.proposed_at, m.validated_at, m.started_at, m.closed_at, m.result, m.is_demo,
              m.executor_status, m.executor_updated_at,
              ST_AsGeoJSON(m.route)::json AS route, ST_AsGeoJSON(m.zone)::json AS zone
         FROM verification_missions m LEFT JOIN alerts a ON a.id = m.alert_id LEFT JOIN fires f ON f.id = m.fire_id
        WHERE ($1::text IS NULL OR m.status::text = $1) AND ($2::int[] IS NULL OR m.wilaya_code = ANY($2))
        ORDER BY m.proposed_at DESC LIMIT 200`,
      [req.query.status ? String(req.query.status) : null, await scopeOf(req)],
    );
    res.json(rows);
  }),
);

/**
 * Validation explicite par un opérateur habilité. Pour un drone, l'opérateur doit confirmer
 * avoir vérifié les autorisations, la météo et la déconfliction aérienne.
 */
missionsRouter.post(
  '/:id/validate',
  requirePerm('missions.validate'),
  ah(async (req, res) => {
    const body = parse(
      z.object({
        decision: z.enum(['validee', 'rejetee']),
        comment: z.string().max(2000).optional(),
        confirmations: z.object({ authorisations: z.boolean(), meteo: z.boolean(), deconfliction: z.boolean() }).optional(),
      }),
      req.body,
    );
    const m = await one('SELECT * FROM verification_missions WHERE id = $1', [req.params.id]);
    if (!m) throw new HttpError(404, 'Mission introuvable');
    if (m.status !== 'proposee') throw new HttpError(409, `Mission déjà ${m.status}`);
    const own = await decisionWilaya(req);
    if (own && m.wilaya_code !== own) throw new HttpError(403, 'Validation limitée aux missions de votre wilaya');
    if (body.decision === 'validee' && m.resource_type === 'drone') {
      const c = body.confirmations;
      if (!c?.authorisations || !c.meteo || !c.deconfliction)
        throw new HttpError(400, 'Validation drone : confirmer autorisations réglementaires, conditions météo et déconfliction aérienne');
    }
    await query(
      `UPDATE verification_missions SET status = $2, validated_by = $3, validated_at = now(), validation_comment = $4 WHERE id = $1`,
      [m.id, body.decision, req.user!.id, body.comment ?? null],
    );
    await audit(req, `mission.${body.decision}`, 'mission', m.id, body);
    emit('alert:upsert', { id: m.alert_id });
    res.json({
      ok: true,
      notice: body.decision === 'validee' && m.resource_type === 'drone'
        ? "Mission validée. L'ordre de mission est mis à disposition du poste de pilotage (ou du simulateur) du territoire ; pour un drone réel, le décollage reste décidé par le télépilote selon ses procédures."
        : undefined,
    });
  }),
);

missionsRouter.post(
  '/:id/start',
  requirePerm('missions.record_result'),
  ah(async (req, res) => {
    const m = await one('SELECT * FROM verification_missions WHERE id = $1', [req.params.id]);
    if (!m) throw new HttpError(404, 'Mission introuvable');
    if (m.status !== 'validee') throw new HttpError(409, 'Seule une mission validée peut être déclarée en cours');
    await tx(async (c) => {
      await c.query(`UPDATE verification_missions SET status = 'en_cours', started_at = now() WHERE id = $1`, [m.id]);
      if (m.resource_type === 'drone') await c.query(`UPDATE drones SET status = 'en_mission' WHERE id::text = $1`, [m.resource_id]);
      const a = m.alert_id ? await one('SELECT status FROM alerts WHERE id = $1', [m.alert_id], c) : null;
      if (a && ['nouvelle', 'attente_verification'].includes(a.status))
        await setAlertStatus(m.alert_id, 'en_verification', req.user!.id, 'Mission de vérification démarrée', c);
      await audit(req, 'mission.start', 'mission', m.id, null, c);
    });
    emit('alert:upsert', { id: m.alert_id });
    res.json({ ok: true });
  }),
);

missionsRouter.post(
  '/:id/result',
  requirePerm('missions.record_result'),
  ah(async (req, res) => {
    const body = parse(z.object({ result: z.enum(['feu_confirme', 'pas_de_feu', 'indetermine']), comment: z.string().max(2000).min(3) }), req.body);
    const m = await one('SELECT * FROM verification_missions WHERE id = $1', [req.params.id]);
    if (!m) throw new HttpError(404, 'Mission introuvable');
    if (!['validee', 'en_cours'].includes(m.status)) throw new HttpError(409, 'Mission non active');
    await tx(async (c) => {
      await c.query(
        `UPDATE verification_missions SET status = 'terminee', closed_at = now(), result = $2, result_comment = $3 WHERE id = $1`,
        [m.id, body.result, body.comment],
      );
      if (m.resource_type === 'drone') await c.query(`UPDATE drones SET status = 'disponible' WHERE id::text = $1`, [m.resource_id]);
      const a = m.alert_id ? await one('SELECT status FROM alerts WHERE id = $1', [m.alert_id], c) : null;
      const target = { feu_confirme: 'confirmee', pas_de_feu: 'non_confirmee', indetermine: 'attente_verification' }[body.result] as any;
      if (a && ['nouvelle', 'attente_verification', 'en_verification'].includes(a.status) && a.status !== target)
        await setAlertStatus(m.alert_id, target, req.user!.id, `Résultat de vérification : ${body.comment}`, c);
      await audit(req, 'mission.result', 'mission', m.id, body, c);
    });
    emit('alert:upsert', { id: m.alert_id });
    res.json({ ok: true });
  }),
);

missionsRouter.post(
  '/:id/cancel',
  requirePerm('missions.propose'),
  ah(async (req, res) => {
    const m = await one(`UPDATE verification_missions SET status = 'annulee', closed_at = now()
                          WHERE id = $1 AND status IN ('proposee','validee') RETURNING alert_id`, [req.params.id]);
    if (!m) throw new HttpError(409, 'Mission non annulable');
    await audit(req, 'mission.cancel', 'mission', req.params.id);
    emit('alert:upsert', { id: m.alert_id });
    res.json({ ok: true });
  }),
);

/** Fin d'une mission de SUIVI d'incendie (pas de résultat « feu confirmé / pas de feu » : le feu est déjà connu). */
missionsRouter.post(
  '/:id/close',
  requirePerm('missions.record_result'),
  ah(async (req, res) => {
    const { comment } = parse(z.object({ comment: z.string().max(2000).optional() }), req.body ?? {});
    const m = await one(`SELECT * FROM verification_missions WHERE id = $1`, [req.params.id]);
    if (!m) throw new HttpError(404, 'Mission introuvable');
    if (m.kind !== 'suivi_incendie') throw new HttpError(400, 'Réservé aux missions de suivi ; une vérification se clôt avec son résultat');
    if (!['validee', 'en_cours'].includes(m.status)) throw new HttpError(409, 'Mission non active');
    await tx(async (c) => {
      await c.query(`UPDATE verification_missions SET status = 'terminee', closed_at = now(), result_comment = $2 WHERE id = $1`, [m.id, comment ?? null]);
      if (m.resource_type === 'drone') await c.query(`UPDATE drones SET status = 'disponible' WHERE id::text = $1`, [m.resource_id]);
      await audit(req, 'mission.close', 'mission', m.id, { comment }, c);
    });
    emit('fire:upsert', { id: m.fire_id });
    res.json({ ok: true });
  }),
);
