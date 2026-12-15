/**
 * Moteur central des alertes.
 *  1. Toute source (satellite, vigie, caméra, citoyen, drone, agent, IA) produit une OBSERVATION.
 *  2. L'observation est rattachée à une alerte ouverte proche dans l'espace et le temps
 *     (corrélation), sinon une nouvelle alerte est créée. Une anomalie isolée reste une
 *     alerte « nouvelle » : elle n'est jamais transformée automatiquement en incendie.
 *  3. Position consolidée, score explicable et règles métier sont recalculés.
 */
import type { PoolClient } from 'pg';
import type { AlertStatus, SourceType } from '@fdz/shared';
import { OPEN_ALERT_STATUSES, SOURCE_LABELS } from '@fdz/shared';
import { one, query, tx, type Db } from '../database/pool';
import { emit } from '../realtime/io';
import { broadcastNotifications, createNotification } from '../services/notifications';
import { getSetting, type CorrelationSettings, type ScoringSettings } from '../services/settings';
import { computeScore, evaluateRule, fusePositions, posteriorReliability, type RuleConditions } from './scoring';

export interface ObservationInput {
  sourceType: SourceType;
  sourceRef?: string | null;
  observedAt: Date;
  lon: number;
  lat: number;
  uncertaintyM: number;
  confidence: number;
  description?: string | null;
  payload?: Record<string, unknown> | null;
  createdBy?: string | null;
  isDemo?: boolean;
  idempotencyKey?: string | null;
}

export interface IngestResult {
  alertId: string;
  observationId: number;
  created: boolean;
  duplicate: boolean;
}

const CORRELATION_LOCK = 72_416_001;

export async function ingestObservation(input: ObservationInput): Promise<IngestResult> {
  const pendingNotifications: any[] = [];
  const result = await tx(async (c) => {
    // Verrou transactionnel : évite que deux observations simultanées créent deux alertes jumelles.
    await c.query('SELECT pg_advisory_xact_lock($1)', [CORRELATION_LOCK]);

    if (input.idempotencyKey) {
      const dup = await one('SELECT id, alert_id FROM alert_observations WHERE idempotency_key = $1', [input.idempotencyKey], c);
      if (dup) return { alertId: dup.alert_id, observationId: dup.id, created: false, duplicate: true };
    }

    const corr = await getSetting<CorrelationSettings>('correlation', c);
    const radius = Math.min(corr.max_radius_m, corr.base_radius_m + input.uncertaintyM);
    const pt = 'ST_SetSRID(ST_MakePoint($1::float8,$2::float8),4326)';

    // Recherche de l'alerte ouverte la plus proche, compatible spatialement et temporellement.
    // Les incendies actifs ont un rayon d'accroche dédié (un feu qui s'étend reste un seul événement).
    const candidate = await one(
      `SELECT a.id, a.status, ST_Distance(a.geom::geography, ${pt}::geography) AS dist_m,
              EXTRACT(EPOCH FROM ($3::timestamptz - a.last_observed_at))/60 AS delay_min
         FROM alerts a
        WHERE a.status = ANY($4::alert_status[])
          AND ST_DWithin(a.geom::geography, ${pt}::geography,
                CASE WHEN a.status = 'incendie_actif' THEN GREATEST($5::float8, $6::float8) ELSE $5::float8 + COALESCE(a.location_uncertainty_m,0) END)
          AND (a.status = 'incendie_actif'
               OR $3::timestamptz BETWEEN a.first_observed_at - make_interval(mins => $7::int)
                                       AND a.last_observed_at + make_interval(mins => $7::int))
        ORDER BY dist_m ASC LIMIT 1`,
      [input.lon, input.lat, input.observedAt, OPEN_ALERT_STATUSES, radius, corr.active_fire_radius_m, corr.time_window_min],
      c,
    );

    let alertId: string;
    let created = false;
    if (candidate) {
      alertId = candidate.id;
    } else {
      const w = await one(`SELECT code, is_approx FROM fn_wilaya_for_point(${pt})`, [input.lon, input.lat], c);
      const row = await one(
        `INSERT INTO alerts (code, geom, location_uncertainty_m, wilaya_code, wilaya_is_approx, description,
                             first_observed_at, last_observed_at, is_demo)
         VALUES ('ALR-' || to_char(now(),'YYYY') || '-' || lpad(nextval('alert_code_seq')::text, 6, '0'),
                 ${pt}, $3, $4, $5, $6, $7, $7, $8) RETURNING id`,
        [input.lon, input.lat, input.uncertaintyM, w?.code ?? null, w?.is_approx ?? true,
         input.description ?? `Alerte initiée par : ${SOURCE_LABELS[input.sourceType]}`, input.observedAt, input.isDemo ?? false],
        c,
      );
      alertId = row!.id;
      created = true;
      await c.query(
        `INSERT INTO alert_status_history (alert_id, from_status, to_status, automatic, comment)
         VALUES ($1, NULL, 'nouvelle', true, $2)`,
        [alertId, `Création automatique (${SOURCE_LABELS[input.sourceType]})`],
      );
    }

    const obs = await one(
      `INSERT INTO alert_observations (alert_id, source_type, source_ref, observed_at, geom, location_uncertainty_m,
          confidence, description, payload, created_by, correlation, is_demo, idempotency_key)
       VALUES ($1,$2,$3,$4,ST_SetSRID(ST_MakePoint($5,$6),4326),$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [
        alertId, input.sourceType, input.sourceRef ?? null, input.observedAt, input.lon, input.lat, input.uncertaintyM,
        input.confidence, input.description ?? null, input.payload ? JSON.stringify(input.payload) : null,
        input.createdBy ?? null,
        JSON.stringify(candidate
          ? { rattachement: 'alerte_existante', distance_m: Math.round(candidate.dist_m), ecart_min: Math.round(candidate.delay_min), rayon_m: Math.round(radius) }
          : { rattachement: 'nouvelle_alerte', rayon_recherche_m: Math.round(radius) }),
        input.isDemo ?? false, input.idempotencyKey ?? null,
      ],
      c,
    );

    const notes = await recomputeAlert(alertId, c);
    pendingNotifications.push(...notes);
    return { alertId, observationId: obs!.id as number, created, duplicate: false };
  });

  broadcastNotifications(pendingNotifications);
  if (!result.duplicate) emit('alert:upsert', { id: result.alertId, created: result.created });
  return result;
}

/** Fiabilité historique a posteriori par type de source, à partir des décisions humaines. */
export async function sourceReliability(db: Db, s: ScoringSettings) {
  const rows = await query(
    `SELECT o.source_type,
            COUNT(DISTINCT a.id) FILTER (WHERE a.status IN ('confirmee','incendie_actif','incendie_maitrise') OR a.fire_id IS NOT NULL) AS confirmed,
            COUNT(DISTINCT a.id) FILTER (WHERE a.status IN ('confirmee','incendie_actif','incendie_maitrise','faux_signalement','non_confirmee') OR a.fire_id IS NOT NULL) AS decided
       FROM alert_observations o JOIN alerts a ON a.id = o.alert_id
      WHERE a.is_demo = false
      GROUP BY o.source_type`,
    [],
    db,
  );
  const out: Partial<Record<SourceType, number>> = {};
  for (const [k, prior] of Object.entries(s.source_priors)) {
    const r = rows.find((x) => x.source_type === k);
    out[k as SourceType] = posteriorReliability(prior, r?.confirmed ?? 0, r?.decided ?? 0, s.prior_strength);
  }
  return out;
}

/** Recalcule position, compteurs, score et règles d'une alerte. Renvoie les notifications créées. */
export async function recomputeAlert(alertId: string, c: PoolClient | Db): Promise<any[]> {
  const notifications: any[] = [];
  const s = await getSetting<ScoringSettings>('scoring', c);
  const alert = await one('SELECT * FROM alerts WHERE id = $1', [alertId], c);
  if (!alert) return notifications;

  const obs = await query(
    `SELECT source_type, confidence, location_uncertainty_m, observed_at, ST_X(geom) lon, ST_Y(geom) lat
       FROM alert_observations WHERE alert_id = $1 ORDER BY observed_at`,
    [alertId],
    c,
  );
  if (!obs.length) return notifications;

  const fused = fusePositions(obs.map((o) => ({ lon: o.lon, lat: o.lat, sigma: o.location_uncertainty_m })));
  const pt = 'ST_SetSRID(ST_MakePoint($1::float8,$2::float8),4326)';
  const ctx = await one(
    `SELECT
       (SELECT ST_Distance(f.geom::geography, ${pt}::geography) FROM forest_massifs f ORDER BY f.geom <-> ${pt} LIMIT 1) AS forest_m,
       (SELECT COUNT(*) FROM forest_massifs) AS forest_count,
       (SELECT ST_Distance(s.geom::geography, ${pt}::geography) FROM sensitive_sites s
          WHERE ST_DWithin(s.geom::geography, ${pt}::geography, $3) ORDER BY s.geom <-> ${pt} LIMIT 1) AS sensitive_m`,
    [fused.lon, fused.lat, s.sensitive_distance_zero_m],
    c,
  );
  const forestM: number | null = ctx!.forest_count > 0 ? ctx!.forest_m : null;
  const inForest = forestM === null ? null : forestM <= 0;

  // Règles métier : évaluées sur les observations, chaque règle s'applique une fois par alerte (traçable).
  const rules = await query('SELECT * FROM alert_rules WHERE enabled = true ORDER BY id', [], c);
  const obsForRules = obs.map((o) => ({ source_type: o.source_type as SourceType, observed_at: new Date(o.observed_at) }));
  for (const r of rules) {
    const ev = evaluateRule(r.conditions as RuleConditions, obsForRules, inForest);
    if (!ev.matched) continue;
    const ins = await one(
      `INSERT INTO alert_rule_hits (alert_id, rule_id, details) VALUES ($1,$2,$3)
       ON CONFLICT (alert_id, rule_id) DO NOTHING RETURNING id`,
      [alertId, r.id, JSON.stringify(ev.details ?? {})],
      c,
    );
    if (ins && r.actions?.notify_level) {
      notifications.push(
        await createNotification(
          {
            level: r.actions.notify_level,
            title: `${alert.code} – règle « ${r.name} »`,
            body: `${r.description ?? r.name}. Wilaya ${alert.wilaya_code ?? '?'}.`,
            alertId,
            wilayaCode: alert.wilaya_code,
            recommendedActions: r.actions.request_verification ? ['Lancer une mission de vérification'] : [],
            isDemo: alert.is_demo,
          },
          c,
        ),
      );
    }
  }
  const hits = await query(
    `SELECT h.rule_id, r.name, COALESCE((r.actions->>'priority_boost')::numeric, 0) AS boost
       FROM alert_rule_hits h JOIN alert_rules r ON r.id = h.rule_id WHERE h.alert_id = $1`,
    [alertId],
    c,
  );

  const breakdown = computeScore(
    {
      observations: obs.map((o) => ({
        source_type: o.source_type, confidence: o.confidence, location_uncertainty_m: o.location_uncertainty_m,
        observed_at: new Date(o.observed_at),
      })),
      reliability: await sourceReliability(c, s),
      forestDistanceM: forestM,
      sensitiveDistanceM: ctx!.sensitive_m ?? null,
      ruleBoosts: hits.map((h) => ({ ruleId: h.rule_id, name: h.name, boost: h.boost })),
    },
    s,
  );

  const sourceTypes = [...new Set(obs.map((o) => o.source_type))];
  const w = await one(`SELECT code, is_approx FROM fn_wilaya_for_point(${pt})`, [fused.lon, fused.lat], c);
  const first = obs[0].observed_at;
  const last = obs[obs.length - 1].observed_at;

  // Passage automatique en attente de vérification au-delà du seuil (jamais au-delà).
  let newStatus: AlertStatus = alert.status;
  if (alert.status === 'nouvelle' && breakdown.total >= s.verification_threshold) newStatus = 'attente_verification';

  await c.query(
    `UPDATE alerts SET geom = ${pt}, location_uncertainty_m = $3, wilaya_code = $4, wilaya_is_approx = $5,
        first_observed_at = LEAST(first_observed_at, $6), last_observed_at = GREATEST(last_observed_at, $7),
        priority_score = $8, priority_level = $9, score_breakdown = $10, in_forest = $11, observation_count = $12,
        source_types = $13::source_type[], status = $14, updated_at = now()
      WHERE id = $15`,
    [fused.lon, fused.lat, fused.sigma, w?.code ?? null, w?.is_approx ?? true, first, last, breakdown.total,
     breakdown.level, JSON.stringify(breakdown), inForest, obs.length, sourceTypes, newStatus, alertId],
  );

  if (newStatus !== alert.status) {
    await c.query(
      `INSERT INTO alert_status_history (alert_id, from_status, to_status, automatic, comment) VALUES ($1,$2,$3,true,$4)`,
      [alertId, alert.status, newStatus, `Score ${breakdown.total} ≥ seuil de vérification ${s.verification_threshold}`],
    );
  }
  const rank = { basse: 0, moyenne: 1, haute: 2, critique: 3 } as const;
  if (rank[breakdown.level] >= 2 && rank[breakdown.level] > rank[alert.priority_level as keyof typeof rank]) {
    notifications.push(
      await createNotification(
        {
          level: breakdown.level === 'critique' ? 'alerte_prioritaire' : 'alerte',
          title: `${alert.code} – priorité ${breakdown.level} (${breakdown.total}/100)`,
          body: `${obs.length} observation(s), sources : ${sourceTypes.map((t) => SOURCE_LABELS[t as SourceType]).join(', ')}.`,
          alertId,
          wilayaCode: w?.code ?? null,
          recommendedActions: ['Afficher la zone', 'Consulter les moyens de vérification proposés'],
          isDemo: alert.is_demo,
        },
        c,
      ),
    );
  }
  return notifications;
}

/** Changement de statut manuel (contrôlé par la machine à états côté route). */
export async function setAlertStatus(alertId: string, to: AlertStatus, userId: string | null, comment: string | null, db: Db) {
  const a = await one('SELECT status FROM alerts WHERE id = $1 FOR UPDATE', [alertId], db);
  if (!a) return null;
  await db.query(
    `UPDATE alerts SET status = $2::alert_status, updated_at = now(),
        verified_at = CASE WHEN $2::alert_status IN ('confirmee','non_confirmee','faux_signalement') THEN now() ELSE verified_at END,
        verified_by = CASE WHEN $2::alert_status IN ('confirmee','non_confirmee','faux_signalement') THEN $3::uuid ELSE verified_by END
      WHERE id = $1`,
    [alertId, to, userId],
  );
  await db.query(
    'INSERT INTO alert_status_history (alert_id, from_status, to_status, user_id, comment) VALUES ($1,$2,$3,$4,$5)',
    [alertId, a.status, to, userId, comment],
  );
  return a.status as AlertStatus;
}
