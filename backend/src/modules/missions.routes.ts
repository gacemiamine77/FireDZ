import { assertVisible, decisionWilaya, scopeOf, territoryParam } from '../services/territory';
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { ingestObservation } from '../alerts/engine';
import { droneCandidates } from '../alerts/verification';
import { pool } from '../database/pool';
import { broadcastNotifications, createNotification } from '../services/notifications';
import { sendPushMulti, sendPushToUsers } from '../services/push';
import { assertCanFly, closeWithResult, KIND_LABELS, MAX_ZONE_KM2, missionPoint, needsValidation, notifyConstat, pilotsFor, RESULTS, startMission, type MissionKind } from '../missions/ordres';
import { hasPermission } from '@fdz/shared';
import { sendMedia } from '../services/mediaStore';
import { setAlertStatus } from '../alerts/engine';
import { config } from '../config';
import path from 'node:path';

export const missionsRouter = Router();
missionsRouter.param('id', territoryParam(`SELECT wilaya_code w FROM verification_missions WHERE id::text = $1`, 'Mission'));

missionsRouter.get(
  '/',
  requirePerm('alerts.read'),
  ah(async (req, res) => {
    const rows = await query(
      `SELECT m.id, m.kind, m.alert_id, a.code AS alert_code, m.fire_id, f.code AS fire_code, m.wilaya_code, w.nom_fr AS wilaya, m.resource_type, m.resource_id,
              m.status, m.proposal, m.proposed_at, m.validated_at, m.started_at, m.closed_at, m.result, m.result_comment, m.is_demo,
              m.executor_status, m.executor_updated_at, m.validation_comment,
              m.is_ordre, m.titre, m.priorite, m.creneau_debut, m.creneau_fin, m.instructions, m.massif_id,
              m.assigned_to, m.telepilote_nom, m.telepilote_contact, m.assigned_at, m.alerte_signalee_id,
              m.constat_statut, m.constat_decision, m.constat_valide_at, m.constat_motif,
              d.code AS drone_code, up.full_name AS demandeur, ua.full_name AS affecte_par,
              ROUND((ST_Area(m.zone::geography) / 1e6)::numeric, 2) AS zone_km2,
              ST_X(ST_PointOnSurface(COALESCE(m.zone, a.geom, f.ignition_geom))) AS lon, ST_Y(ST_PointOnSurface(COALESCE(m.zone, a.geom, f.ignition_geom))) AS lat,
              ST_AsGeoJSON(m.route)::json AS route, ST_AsGeoJSON(m.zone)::json AS zone, ST_AsGeoJSON(m.constat_geom)::json AS constat_geom
         FROM verification_missions m LEFT JOIN alerts a ON a.id = m.alert_id LEFT JOIN fires f ON f.id = m.fire_id
         LEFT JOIN wilayas w ON w.code = m.wilaya_code
         LEFT JOIN drones d ON m.resource_type = 'drone' AND d.id::text = m.resource_id
         LEFT JOIN users up ON up.id = m.proposed_by LEFT JOIN users ua ON ua.id = m.assigned_by
        WHERE ($1::text IS NULL OR m.status::text = ANY(string_to_array($1, ','))) AND ($2::int[] IS NULL OR m.wilaya_code = ANY($2))
          AND (NOT $3 OR m.is_ordre) AND (NOT $4 OR m.assigned_to = $5)
        ORDER BY (m.status::text = 'demandee') DESC, (m.priorite = 'urgente') DESC, m.proposed_at DESC LIMIT 200`,
      [req.query.status ? String(req.query.status) : null, await scopeOf(req), req.query.ordres === '1',
       req.user!.role === 'telepilote', req.user!.id],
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
    assertCanFly(req, m);
    await tx(async (c) => {
      await startMission(c, m, req.user!.id, new Date());
      await audit(req, 'mission.start', 'mission', m.id, null, c);
    });
    emit('alert:upsert', { id: m.alert_id });
    emit('mission:upsert', { id: m.id });
    res.json({ ok: true });
  }),
);

missionsRouter.post(
  '/:id/result',
  requirePerm('missions.record_result'),
  ah(async (req, res) => {
    const body = parse(z.object({
      result: z.enum(['feu_confirme', 'pas_de_feu', 'indetermine', 'rien_a_signaler', 'feu_detecte']),
      comment: z.string().max(2000).min(3),
      lon: z.coerce.number().min(-180).max(180).optional(), lat: z.coerce.number().min(-90).max(90).optional(),
    }), req.body);
    const m = await one('SELECT * FROM verification_missions WHERE id = $1', [req.params.id]);
    if (!m) throw new HttpError(404, 'Mission introuvable');
    if (!['validee', 'en_cours'].includes(m.status)) throw new HttpError(409, 'Mission non active');
    assertCanFly(req, m);
    const out = await tx(async (c) => {
      const r = await closeWithResult(c, m, body, req.user!.id, new Date(), hasPermission(req.user!.role, 'alerts.update_status'));
      await audit(req, 'mission.result', 'mission', m.id, body, c);
      return r;
    });
    const alerte = await raiseSpottedFire(m, out);
    emit('alert:upsert', { id: m.alert_id });
    emit('mission:upsert', { id: m.id });
    const aValider = needsValidation(m, hasPermission(req.user!.role, 'alerts.update_status'));
    if (aValider) await notifyConstat(m, body.result, body.comment);
    else await notifyOutcome(m, `${m.titre ?? KIND_LABELS[m.kind as MissionKind]} : mission terminée (${body.result.replace(/_/g, ' ')})`, body.comment);
    res.json({ ok: true, alerte_creee: alerte, constat_a_valider: aValider });
  }),
);

/** Départ de feu repéré pendant une reconnaissance : une observation « drone » est transmise au moteur d'alertes. */
async function raiseSpottedFire(m: any, out: Awaited<ReturnType<typeof closeWithResult>>) {
  if (!out?.ingest) return null;
  const r = await ingestObservation(out.ingest);
  await query(`UPDATE verification_missions SET alerte_signalee_id = $2 WHERE id = $1`, [m.id, r.alertId]);
  emit('alert:upsert', { id: r.alertId });
  return r.alertId;
}

missionsRouter.post(
  '/:id/cancel',
  requirePerm('missions.propose'),
  ah(async (req, res) => {
    const m = await one(`UPDATE verification_missions SET status = 'annulee', closed_at = now()
                          WHERE id = $1 AND status IN ('demandee','proposee','validee') RETURNING alert_id`, [req.params.id]);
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

// ------------------------------------------------------------------ Ordres de mission drone (v0.23)

/** Prévient les demandeurs (responsable de wilaya, centre) d'une décision ou d'un résultat. */
async function notifyOutcome(m: any, title: string, body: string) {
  if (!m.is_ordre) return;
  const n = await createNotification({ level: 'information', title, body, wilayaCode: m.wilaya_code, targetRoles: ['responsable_wilaya', 'operateur_centre'], isDemo: m.is_demo });
  broadcastNotifications([n]);
}

const ordreSchema = z.object({
  kind: z.enum(['reconnaissance', 'verification', 'suivi_incendie']),
  titre: z.string().trim().min(3).max(200),
  alert_id: z.string().uuid().optional(),
  fire_id: z.string().uuid().optional(),
  massif_id: z.coerce.number().int().positive().optional(),
  zone: z.object({ type: z.literal('Polygon'), coordinates: z.array(z.array(z.array(z.number()).min(2)).min(4)).min(1) }).optional(),
  priorite: z.enum(['normale', 'urgente']).default('normale'),
  creneau_debut: z.coerce.date().optional(),
  creneau_fin: z.coerce.date().optional(),
  instructions: z.string().max(3000).optional(),
});

/**
 * POST /api/missions/ordres : ordre de mission demandé au responsable des drones.
 * Le demandeur ne choisit pas l'appareil : il décrit l'objectif, la zone ou la cible, la priorité et le créneau.
 */
missionsRouter.post('/ordres', requirePerm('missions.propose'), ah(async (req, res) => {
  const b = parse(ordreSchema, req.body);
  if (b.creneau_debut && b.creneau_fin && b.creneau_fin <= b.creneau_debut) throw new HttpError(400, 'Créneau : la fin doit suivre le début');
  let zoneSql: string; const params: unknown[] = [];
  let alertId: string | null = null, fireId: string | null = null, isDemo = false;
  if (b.kind === 'reconnaissance') {
    if (b.zone) { params.push(JSON.stringify(b.zone)); zoneSql = `ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($${params.length}), 4326))`; }
    else if (b.massif_id) {
      const ms = await one(`SELECT id, is_demo FROM forest_massifs WHERE id = $1`, [b.massif_id]);
      if (!ms) throw new HttpError(404, 'Massif forestier introuvable');
      isDemo = ms.is_demo;
      params.push(b.massif_id); zoneSql = `(SELECT ST_ConvexHull(geom) FROM forest_massifs WHERE id = $${params.length})`;
    } else throw new HttpError(400, 'Reconnaissance : dessiner la zone ou choisir un massif');
  } else if (b.kind === 'verification') {
    if (!b.alert_id) throw new HttpError(400, "Vérification : choisir l'alerte");
    const a = await one(`SELECT id, status, is_demo FROM alerts WHERE id = $1`, [b.alert_id]);
    if (!a) throw new HttpError(404, 'Alerte introuvable');
    if (!['nouvelle', 'attente_verification', 'en_verification'].includes(a.status)) throw new HttpError(409, `Alerte ${a.status} : plus de vérification à faire`);
    alertId = a.id; isDemo = a.is_demo;
    params.push(a.id);
    zoneSql = `(SELECT ST_Buffer(geom::geography, GREATEST(500, location_uncertainty_m))::geometry FROM alerts WHERE id = $${params.length})`;
  } else {
    if (!b.fire_id) throw new HttpError(400, "Suivi : choisir l'incendie");
    const f = await one(`SELECT id, status, is_demo FROM fires WHERE id = $1`, [b.fire_id]);
    if (!f) throw new HttpError(404, 'Incendie introuvable');
    if (f.status === 'eteint') throw new HttpError(409, 'Incendie éteint');
    fireId = f.id; isDemo = f.is_demo;
    params.push(f.id);
    zoneSql = `(SELECT ST_Buffer(COALESCE((SELECT geom FROM fire_perimeters WHERE fire_id = ff.id ORDER BY observed_at DESC LIMIT 1), ff.ignition_geom)::geography, 500)::geometry
                  FROM fires ff WHERE ff.id = $${params.length})`;
  }
  // zone : un seul polygone, surface raisonnable, wilaya du centre
  const z0 = await one(
    `WITH g AS (SELECT ST_GeometryN(ST_CollectionExtract(${zoneSql}, 3), 1) g)
     SELECT ST_AsGeoJSON(g)::json zone, ST_Area(g::geography) / 1e6 km2, (fn_wilaya_for_point(ST_PointOnSurface(g))).code wilaya FROM g`, params);
  if (!z0?.zone) throw new HttpError(400, 'Zone invalide (polygone attendu)');
  if (z0.km2 > MAX_ZONE_KM2) throw new HttpError(400, `Zone de ${Math.round(z0.km2)} km² : au-delà de ${MAX_ZONE_KM2} km², découper l'ordre en plusieurs zones`);
  const wilaya = Number(z0.wilaya);
  if (!wilaya) throw new HttpError(400, 'Zone hors du territoire national');
  await assertVisible(req, wilaya, 'Zone');
  const own = await decisionWilaya(req);
  if (own && wilaya !== own) throw new HttpError(403, `Ordre limité à votre wilaya (${own})`);
  const m = await one(
    `INSERT INTO verification_missions (kind, alert_id, fire_id, status, is_ordre, titre, priorite, creneau_debut, creneau_fin, instructions, massif_id,
                                        zone, wilaya_code, proposal, proposed_by, is_demo)
     VALUES ($1,$2,$3,'demandee',true,$4,$5,$6,$7,$8,$9, ST_SetSRID(ST_GeomFromGeoJSON($10),4326), $11, $12, $13, $14) RETURNING id`,
    [b.kind, alertId, fireId, b.titre, b.priorite, b.creneau_debut ?? null, b.creneau_fin ?? null, b.instructions ?? null, b.massif_id ?? null,
     JSON.stringify(z0.zone), wilaya, JSON.stringify({ zone_km2: Math.round(z0.km2 * 100) / 100 }), req.user!.id, isDemo]);
  await audit(req, 'mission.ordre', 'mission', m!.id, { ...b, zone: undefined, wilaya });
  const n = await createNotification({
    level: b.priorite === 'urgente' ? 'alerte' : 'information',
    title: `Ordre de mission drone${b.priorite === 'urgente' ? ' URGENT' : ''} : ${b.titre}`,
    body: `${KIND_LABELS[b.kind]} demandée par ${req.user!.fullName ?? 'la wilaya'} : affecter un drone et un télépilote, ou refuser.`,
    wilayaCode: wilaya, alertId, targetRoles: ['responsable_drones', 'responsable_wilaya'], isDemo,
  });
  broadcastNotifications([n]);
  sendPushMulti([{ audience: 'personnel', wilayaCode: wilaya, roles: ['responsable_drones'] }],
    { title: `Ordre de mission drone : ${b.titre}`, body: KIND_LABELS[b.kind], data: { mission_id: m!.id } }).catch(() => {});
  emit('mission:upsert', { id: m!.id });
  res.status(201).json({ id: m!.id, zone_km2: Math.round(z0.km2 * 100) / 100, wilaya });
}));

/** Drones possibles pour un ordre (calcul seulement) et télépilotes de la wilaya. */
missionsRouter.get('/:id/affectation', requirePerm('drones.manage'), ah(async (req, res) => {
  const m = await one(`SELECT * FROM verification_missions WHERE id = $1`, [req.params.id]);
  if (!m) throw new HttpError(404, 'Mission introuvable');
  const pt = await missionPoint(m.id, pool);
  const duree = Math.min(120, Math.max(5, Number(req.query.duree_min ?? (m.kind === 'reconnaissance' ? 20 : m.kind === 'suivi_incendie' ? 30 : 10))));
  const { candidates, wind } = await droneCandidates(pt!, pool, duree, await scopeOf(req));
  res.json({
    cible: pt, duree_sur_zone_min: duree, vent: wind ?? null,
    drones: candidates.sort((a, b) => Number(b.feasible) - Number(a.feasible) || b.suitability - a.suitability),
    telepilotes: await pilotsFor(m.wilaya_code, pool),
  });
}));

const affectSchema = z.object({
  drone_id: z.string().uuid(),
  telepilote_id: z.string().uuid().optional(),
  telepilote_nom: z.string().trim().max(200).optional(),
  telepilote_contact: z.string().trim().max(200).optional(),
  duree_sur_zone_min: z.coerce.number().int().min(5).max(120).optional(),
  confirmations: z.object({ authorisations: z.literal(true), meteo: z.literal(true), deconfliction: z.literal(true) }, {
    errorMap: () => ({ message: 'Confirmer autorisations réglementaires, conditions météo et déconfliction aérienne' }),
  }),
  commentaire: z.string().max(2000).optional(),
});

/**
 * POST /api/missions/:id/affecter : le responsable des drones affecte l'ordre à un drone et à un télépilote.
 * L'ordre passe « validee » : il apparaît dans l'application Drones du télépilote et, le cas échéant, à la passerelle
 * du poste de pilotage. Le décollage reste décidé par le télépilote.
 */
missionsRouter.post('/:id/affecter', requirePerm('drones.manage'), requirePerm('missions.validate'), ah(async (req, res) => {
  const b = parse(affectSchema, req.body);
  const m = await one(`SELECT * FROM verification_missions WHERE id = $1`, [req.params.id]);
  if (!m) throw new HttpError(404, 'Mission introuvable');
  if (m.status !== 'demandee') throw new HttpError(409, `Ordre déjà ${m.status}`);
  const own = await decisionWilaya(req);
  if (own && m.wilaya_code !== own) throw new HttpError(403, 'Affectation limitée aux ordres de votre wilaya');
  let pilotName = b.telepilote_nom || null;
  if (b.telepilote_id) {
    const u = await one(`SELECT id, full_name, role::text role, wilaya_code, active FROM users WHERE id = $1`, [b.telepilote_id]);
    if (!u || !u.active || !['telepilote', 'responsable_drones'].includes(u.role)) throw new HttpError(400, 'Télépilote inconnu ou inactif');
    if (u.wilaya_code && m.wilaya_code && u.wilaya_code !== m.wilaya_code) throw new HttpError(400, "Télépilote rattaché à une autre wilaya");
    pilotName = u.full_name;
  }
  if (!pilotName) throw new HttpError(400, 'Désigner le télépilote (compte ou nom)');
  const pt = await missionPoint(m.id, pool);
  const duree = b.duree_sur_zone_min ?? (m.kind === 'reconnaissance' ? 20 : m.kind === 'suivi_incendie' ? 30 : 10);
  const { candidates } = await droneCandidates(pt!, pool, duree, await scopeOf(req));
  const c = candidates.find((x) => x.resourceId === b.drone_id);
  if (!c) throw new HttpError(400, 'Ce drone ne figure pas parmi les drones disponibles de votre territoire');
  if (!c.feasible) throw new HttpError(409, `Drone non adapté : ${c.reasons.join(' ; ')}`);
  await query(
    `UPDATE verification_missions
        SET status = 'validee', resource_type = 'drone', resource_id = $2::text, assigned_to = $3, telepilote_nom = $4, telepilote_contact = $5,
            assigned_by = $6, assigned_at = now(), validated_by = $6, validated_at = now(), validation_comment = $7,
            proposal = proposal || $8::jsonb,
            route = (SELECT ST_MakeLine(d.geom, ST_SetSRID(ST_MakePoint($9, $10), 4326)) FROM drones d WHERE d.id::text = $2::text)
      WHERE id = $1`,
    [m.id, b.drone_id, b.telepilote_id ?? null, pilotName, b.telepilote_contact ?? null, req.user!.id, b.commentaire ?? null,
     JSON.stringify({ ...c, duree_sur_zone_min: duree }), pt!.lon, pt!.lat]);
  await audit(req, 'mission.affecter', 'mission', m.id, { drone: c.code, telepilote: pilotName, confirmations: b.confirmations });
  if (b.telepilote_id) sendPushToUsers([b.telepilote_id], {
    title: `Mission affectée : ${m.titre ?? KIND_LABELS[m.kind as MissionKind]}`,
    body: `Drone ${c.code}. Ouvrir l'application Drones ; le décollage reste votre décision.`, data: { mission_id: m.id },
  }).catch(() => {});
  await notifyOutcome(m, `Ordre affecté : ${m.titre}`, `Drone ${c.code}, télépilote ${pilotName}.`);
  emit('mission:upsert', { id: m.id });
  res.json({ ok: true, drone: c.code, telepilote: pilotName, avertissements: c.warnings,
    notice: "Ordre transmis au télépilote (application Drones) et, s'il existe, au poste de pilotage. Le décollage reste décidé par le télépilote." });
}));

/** POST /api/missions/:id/refuser { motif } : refus motivé par le responsable des drones. */
missionsRouter.post('/:id/refuser', requirePerm('drones.manage'), requirePerm('missions.validate'), ah(async (req, res) => {
  const { motif } = parse(z.object({ motif: z.string().trim().min(5).max(2000) }), req.body);
  const m = await one(`SELECT * FROM verification_missions WHERE id = $1`, [req.params.id]);
  if (!m) throw new HttpError(404, 'Mission introuvable');
  if (m.status !== 'demandee') throw new HttpError(409, `Ordre déjà ${m.status}`);
  const own = await decisionWilaya(req);
  if (own && m.wilaya_code !== own) throw new HttpError(403, 'Décision limitée aux ordres de votre wilaya');
  await query(`UPDATE verification_missions SET status = 'rejetee', validated_by = $2, validated_at = now(), validation_comment = $3, closed_at = now() WHERE id = $1`,
    [m.id, req.user!.id, motif]);
  await audit(req, 'mission.refuser', 'mission', m.id, { motif });
  await notifyOutcome(m, `Ordre refusé : ${m.titre}`, motif);
  emit('mission:upsert', { id: m.id });
  res.json({ ok: true });
}));

/** Résultats possibles par type de mission (interface et application). */
missionsRouter.get('/resultats', requirePerm('alerts.read'), (_req, res) => { res.json(RESULTS); });

/** Télépilotes d'une wilaya (affectation). */
missionsRouter.get('/telepilotes', requirePerm('drones.manage'), ah(async (req, res) => {
  const own = await decisionWilaya(req);
  res.json(await pilotsFor(own ?? (req.query.wilaya ? Number(req.query.wilaya) : null), pool));
}));

/** Massifs forestiers du territoire (choix de la zone d'une reconnaissance), avec la surface de la zone survolée. */
missionsRouter.get('/massifs', requirePerm('missions.propose'), ah(async (req, res) => {
  const scope = await scopeOf(req);
  res.json(await query(
    `SELECT m.id, m.nom, m.wilaya_code, m.essence_dominante, m.is_demo,
            ROUND((ST_Area(ST_ConvexHull(m.geom)::geography) / 1e6)::numeric, 1) zone_km2,
            ST_AsGeoJSON(ST_ConvexHull(m.geom), 5)::json zone
       FROM forest_massifs m WHERE ($1::int[] IS NULL OR m.wilaya_code = ANY($1)) ORDER BY m.wilaya_code, m.nom LIMIT 500`, [scope]));
}));

// ------------------------------------------------------------------ Constat et images (v0.24)

/**
 * POST /api/missions/:id/constat { decision, commentaire } : la wilaya (ou le centre) valide le constat du télépilote
 * après avoir vu les images. confirmer → alerte confirmée (le dossier incendie peut être ouvert) ; infirmer → non confirmée ;
 * reverifier → l'alerte attend une nouvelle vérification. La décision peut différer du constat : elle est tracée.
 */
missionsRouter.post('/:id/constat', requirePerm('alerts.update_status'), ah(async (req, res) => {
  const b = parse(z.object({ decision: z.enum(['confirmer', 'infirmer', 'reverifier']), commentaire: z.string().trim().max(2000).optional() }), req.body);
  if (b.decision !== 'confirmer' && (b.commentaire ?? '').length < 5) throw new HttpError(400, 'Commentaire obligatoire (5 caractères au moins) pour infirmer ou demander une nouvelle vérification');
  const m = await one(`SELECT m.*, a.status alert_status, a.code alert_code FROM verification_missions m LEFT JOIN alerts a ON a.id = m.alert_id WHERE m.id = $1`, [req.params.id]);
  if (!m) throw new HttpError(404, 'Mission introuvable');
  if (m.constat_statut !== 'a_valider') throw new HttpError(409, 'Aucun constat en attente de décision pour cette mission');
  const own = await decisionWilaya(req);
  if (own && m.wilaya_code !== own) throw new HttpError(403, 'Décision limitée aux alertes de votre wilaya');
  const target = ({ confirmer: 'confirmee', infirmer: 'non_confirmee', reverifier: 'attente_verification' } as const)[b.decision];
  const open = ['nouvelle', 'attente_verification', 'en_verification'].includes(m.alert_status);
  await tx(async (c) => {
    if (!open) {
      await c.query(`UPDATE verification_missions SET constat_statut = 'ecarte', constat_motif = $2 WHERE id = $1`, [m.id, `Alerte déjà ${m.alert_status}`]);
      return;
    }
    const pilote = m.telepilote_nom ?? 'télépilote';
    await setAlertStatus(m.alert_id, target, req.user!.id,
      `Constat du ${pilote} (${String(m.result).replace(/_/g, ' ')} : ${m.result_comment ?? ''}) – décision : ${b.decision}${b.commentaire ? ` – ${b.commentaire}` : ''}`, c);
    await c.query(`UPDATE verification_missions SET constat_statut = 'valide', constat_decision = $2, constat_valide_par = $3, constat_valide_at = now(), constat_motif = $4 WHERE id = $1`,
      [m.id, b.decision, req.user!.id, b.commentaire ?? null]);
    await audit(req, 'mission.constat', 'mission', m.id, { decision: b.decision, constat: m.result, alerte: m.alert_code }, c);
  });
  if (!open) throw new HttpError(409, `Alerte déjà ${m.alert_status} : constat classé sans décision`);
  emit('alert:upsert', { id: m.alert_id });
  emit('mission:upsert', { id: m.id });
  res.json({ ok: true, alerte: target });
}));

/** GET /api/missions/:id/images : photos du drone et de l'application pour la mission, et état du flux vidéo. */
missionsRouter.get('/:id/images', requirePerm('alerts.read'), ah(async (req, res) => {
  const m = await one(`SELECT m.id, m.status, m.wilaya_code, m.resource_type, d.code drone_code FROM verification_missions m
                         LEFT JOIN drones d ON m.resource_type = 'drone' AND d.id::text = m.resource_id WHERE m.id = $1`, [req.params.id]);
  if (!m) throw new HttpError(404, 'Mission introuvable');
  await assertVisible(req, m.wilaya_code, 'Mission');
  const photos = await query(
    `SELECT 'drone' src, dm.id::text id, dm.taken_at, ST_X(dm.geom) lon, ST_Y(dm.geom) lat, dm.thermal, dm.simulated, dm.alt_m, dm.heading_deg, NULL par,
            (dm.blob_id IS NOT NULL) conservee
       FROM drone_media dm WHERE dm.mission_id = $1
     UNION ALL
     SELECT 'app', f.id::text, COALESCE(f.taken_at, f.created_at), ST_X(f.geom), ST_Y(f.geom), f.kind = 'thermique', false, NULL, NULL, u.full_name, (f.blob_id IS NOT NULL)
       FROM media_files f LEFT JOIN users u ON u.id = f.uploaded_by WHERE f.owner_type = 'mission' AND f.owner_id = $1::text AND f.kind <> 'video'
     ORDER BY 3 DESC LIMIT 200`, [m.id]);
  res.json({
    drone: m.drone_code, en_vol: m.status === 'en_cours',
    photos: photos.map((p: any) => ({ ...p, url: `/api/missions/media/${p.src}/${p.id}` })),
  });
}));

/** Photo d'une mission (disque du serveur, sinon copie de la base). */
missionsRouter.get('/media/:src(drone|app)/:mid', requirePerm('alerts.read'), ah(async (req, res) => {
  const m = req.params.src === 'drone'
    ? await one(`SELECT dm.path, dm.blob_id, dm.mime, v.wilaya_code FROM drone_media dm LEFT JOIN verification_missions v ON v.id = dm.mission_id WHERE dm.id = $1`, [Number(req.params.mid)])
    : await one(`SELECT f.path, f.blob_id, f.mime, v.wilaya_code FROM media_files f LEFT JOIN verification_missions v ON f.owner_type = 'mission' AND v.id::text = f.owner_id WHERE f.id = $1`, [Number(req.params.mid)]);
  if (!m) throw new HttpError(404, 'Photo introuvable');
  if (m.wilaya_code) await assertVisible(req, m.wilaya_code, 'Photo');
  await sendMedia(res, m, req.params.src === 'app' ? path.join(config.uploadDir, 'media') : undefined);
}));
