/**
 * Ordres de mission drone (v0.23).
 *
 *   demandeur (responsable de wilaya, centre)  →  ordre « demandee » : objectif, zone ou cible, priorité, créneau, consignes
 *   responsable des drones                      →  affecte un drone et un télépilote, confirme autorisations / météo /
 *                                                  déconfliction : « validee » ; ou refuse avec un motif : « rejetee »
 *   télépilote (application Drones)             →  décide du décollage (« en_cours »), pilote, saisit le résultat
 *
 * La plateforme n'envoie aucune commande de vol : l'ordre validé est seulement mis à disposition du télépilote et,
 * si elle existe, de la passerelle du poste de pilotage.
 */
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { hasPermission } from '@fdz/shared';
import { HttpError } from '../api/http';
import { one, query, type Db } from '../database/pool';
import { setAlertStatus } from '../alerts/engine';
import { broadcastNotifications, createNotification } from '../services/notifications';
import { sendPushMulti } from '../services/push';

export const MISSION_KINDS = ['reconnaissance', 'verification', 'suivi_incendie'] as const;
export type MissionKind = (typeof MISSION_KINDS)[number];

/** Résultats possibles selon le type de mission. */
export const RESULTS: Record<MissionKind, readonly string[]> = {
  verification: ['feu_confirme', 'pas_de_feu', 'indetermine'],
  reconnaissance: ['rien_a_signaler', 'feu_detecte'],
  suivi_incendie: [],
};

export const KIND_LABELS: Record<MissionKind, string> = {
  reconnaissance: 'Reconnaissance de zone',
  verification: "Vérification d'alerte",
  suivi_incendie: "Suivi d'incendie",
};

/** Surface maximale d'une zone de reconnaissance (km²) : au-delà, l'ordre doit être découpé. */
export const MAX_ZONE_KM2 = 300;

/** Point cible d'une mission : centre de la zone, sinon alerte, sinon éclosion de l'incendie. */
export async function missionPoint(missionId: string, db: Db) {
  return one<{ lon: number; lat: number }>(
    `SELECT ST_X(p) lon, ST_Y(p) lat FROM verification_missions m
       LEFT JOIN alerts a ON a.id = m.alert_id LEFT JOIN fires f ON f.id = m.fire_id,
       LATERAL (SELECT COALESCE(ST_PointOnSurface(m.zone), a.geom, f.ignition_geom) p) x
      WHERE m.id = $1`, [missionId], db);
}

/**
 * Un télépilote n'agit que sur les missions qui lui sont affectées ; le responsable des drones et les profils
 * qui valident les missions peuvent agir sur toutes celles de leur territoire (contrôle territorial fait ailleurs).
 */
export function assertCanFly(req: Request, m: { assigned_to: string | null }) {
  if (hasPermission(req.user!.role, 'missions.validate')) return;
  if (m.assigned_to !== req.user!.id) throw new HttpError(403, "Mission affectée à un autre télépilote");
}

export interface ResultInput { result?: string | null; comment: string; lon?: number | null; lat?: number | null }

/**
 * Clôture d'une mission avec son résultat. Retourne, pour une reconnaissance où un départ de feu est repéré,
 * l'observation à transmettre au moteur d'alertes APRÈS la transaction (une alerte à vérifier, jamais un incendie confirmé).
 */
/**
 * Un vol de VÉRIFICATION par drone donne un constat que la wilaya valide (v0.24) : le résultat ne change pas le
 * statut de l'alerte, sauf si la personne qui le saisit a elle-même le droit de décider (alerts.update_status).
 */
export function needsValidation(m: any, decider: boolean) {
  return m.kind === 'verification' && m.resource_type === 'drone' && !decider;
}

export async function closeWithResult(c: PoolClient, m: any, r: ResultInput, userId: string, at: Date, decider = true) {
  const kind = m.kind as MissionKind;
  const allowed = RESULTS[kind] ?? [];
  if (kind !== 'suivi_incendie' && !allowed.includes(r.result ?? ''))
    throw new HttpError(400, `Résultat attendu pour cette mission : ${allowed.join(', ')}`);
  let point: { lon: number; lat: number } | null = null;
  if (r.result === 'feu_detecte') {
    if (r.lon == null || r.lat == null || !Number.isFinite(r.lon) || !Number.isFinite(r.lat))
      throw new HttpError(400, 'Départ de feu repéré : indiquer sa position (lon, lat)');
    point = { lon: Number(r.lon), lat: Number(r.lat) };
  }
  await c.query(
    `UPDATE verification_missions SET status = 'terminee', closed_at = $2, result = $3, result_comment = $4, constat = $4,
            constat_geom = CASE WHEN $5::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($5, $6), 4326) END
      WHERE id = $1`,
    [m.id, at, kind === 'suivi_incendie' ? null : r.result, r.comment, point?.lon ?? null, point?.lat ?? null]);
  if (m.resource_type === 'drone' && m.resource_id) await c.query(`UPDATE drones SET status = 'disponible' WHERE id::text = $1 AND status = 'en_mission'`, [m.resource_id]);
  if (needsValidation(m, decider)) {
    await c.query(`UPDATE verification_missions SET constat_statut = 'a_valider' WHERE id = $1`, [m.id]);
  } else if (kind === 'verification' && m.alert_id) {
    const a = await one('SELECT status FROM alerts WHERE id = $1', [m.alert_id], c);
    const target = ({ feu_confirme: 'confirmee', pas_de_feu: 'non_confirmee', indetermine: 'attente_verification' } as any)[r.result!];
    if (a && ['nouvelle', 'attente_verification', 'en_verification'].includes(a.status) && a.status !== target)
      await setAlertStatus(m.alert_id, target, userId, `Résultat de vérification : ${r.comment}`, c);
  }
  return point
    ? {
        ingest: {
          sourceType: 'drone' as const, sourceRef: m.resource_id, observedAt: at, lon: point.lon, lat: point.lat,
          uncertaintyM: 150, confidence: 0.9,
          description: `Départ de feu repéré en reconnaissance (${m.titre ?? 'ordre de mission'}) : ${r.comment}`,
          payload: { mission_id: m.id, ordre: true }, createdBy: userId, isDemo: m.is_demo,
          idempotencyKey: `mission:${m.id}:feu_detecte`,
        },
      }
    : null;
}

const CONSTAT_LABEL: Record<string, string> = { feu_confirme: 'FEU VU', pas_de_feu: 'pas de feu', indetermine: 'indéterminé' };

/** Après un constat de télépilote : la wilaya et le centre sont prévenus qu'une décision les attend. */
export async function notifyConstat(m: any, result: string, comment: string) {
  const code = m.alert_id ? (await one(`SELECT code FROM alerts WHERE id = $1`, [m.alert_id]))?.code : null;
  const title = `Constat du télépilote : ${CONSTAT_LABEL[result] ?? result} – alerte ${code ?? ''} à confirmer ou infirmer`;
  const body = `${m.telepilote_nom ?? 'Télépilote'} : ${comment}. Voir les photos dans le dossier de l'alerte, puis décider.`;
  const n = await createNotification({ level: result === 'feu_confirme' ? 'alerte_prioritaire' : 'alerte', title, body, wilayaCode: m.wilaya_code, alertId: m.alert_id,
    targetRoles: ['responsable_wilaya', 'operateur_centre'], isDemo: m.is_demo });
  broadcastNotifications([n]);
  sendPushMulti([{ audience: 'personnel', wilayaCode: m.wilaya_code, roles: ['responsable_wilaya', 'operateur_centre'] }],
    { title, body, data: { alert_id: m.alert_id, mission_id: m.id } }).catch(() => {});
}

/**
 * Nouvelle photo d'une mission : le demandeur (wilaya, centre) est prévenu, au plus une fois toutes les 5 minutes
 * par mission (une photo toutes les 30 s ne doit pas noyer les notifications).
 */
export async function notifyMissionPhoto(missionId: string | null | undefined) {
  if (!missionId) return;
  const m = await one(
    `UPDATE verification_missions SET derniere_notif_photo = now()
      WHERE id = $1 AND status IN ('validee', 'en_cours', 'terminee')
        AND (derniere_notif_photo IS NULL OR derniere_notif_photo < now() - interval '5 minutes')
      RETURNING id, kind, titre, alert_id, fire_id, wilaya_code, is_demo, telepilote_nom,
        (SELECT count(*)::int FROM drone_media WHERE mission_id = $1) + (SELECT count(*)::int FROM media_files WHERE owner_type = 'mission' AND owner_id = $1::text) AS n`,
    [missionId]);
  if (!m) return;
  const what = m.titre ?? KIND_LABELS[m.kind as MissionKind];
  const title = `Photos de la mission drone : ${what}`;
  const body = `${m.n} photo(s) reçue(s) – à voir dans ${m.alert_id ? "le dossier de l'alerte" : 'Moyens › Drones › Ordres de mission'}.`;
  const n = await createNotification({ level: 'information', title, body, wilayaCode: m.wilaya_code, alertId: m.alert_id,
    targetRoles: ['responsable_wilaya', 'operateur_centre'], isDemo: m.is_demo });
  broadcastNotifications([n]);
  sendPushMulti([{ audience: 'personnel', wilayaCode: m.wilaya_code, roles: ['responsable_wilaya'] }],
    { title, body, data: { alert_id: m.alert_id, mission_id: m.id } }).catch(() => {});
}

/** Démarrage (décollage décidé par le télépilote). */
export async function startMission(c: PoolClient, m: any, userId: string, at: Date) {
  await c.query(`UPDATE verification_missions SET status = 'en_cours', started_at = $2 WHERE id = $1`, [m.id, at]);
  if (m.resource_type === 'drone' && m.resource_id) await c.query(`UPDATE drones SET status = 'en_mission' WHERE id::text = $1`, [m.resource_id]);
  if (m.alert_id) {
    const a = await one('SELECT status FROM alerts WHERE id = $1', [m.alert_id], c);
    if (a && ['nouvelle', 'attente_verification'].includes(a.status))
      await setAlertStatus(m.alert_id, 'en_verification', userId, 'Mission de vérification démarrée', c);
  }
}

/** Télépilotes possibles pour une wilaya : comptes « télépilote » et responsables des drones actifs. */
export async function pilotsFor(wilaya: number | null, db: Db) {
  return query(
    `SELECT u.id, u.full_name nom, u.role, u.wilaya_code, u.email
       FROM users u
      WHERE u.active AND u.role::text IN ('telepilote', 'responsable_drones')
        AND ($1::smallint IS NULL OR u.wilaya_code IS NULL OR u.wilaya_code = $1)
      ORDER BY (u.role::text = 'telepilote') DESC, u.full_name`, [wilaya], db);
}
