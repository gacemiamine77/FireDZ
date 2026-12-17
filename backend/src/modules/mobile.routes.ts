/**
 * API mobile : synchronisation différée (file d'attente hors connexion), jetons push, médias géolocalisés,
 * missions de l'utilisateur, trajectoires de drones.
 * Idempotence : chaque élément produit hors connexion porte un client_uuid ; un renvoi ne crée jamais de doublon.
 * Conflits : le serveur fait foi (ex. mission déjà clôturée par un autre agent) ; l'état serveur est renvoyé.
 */
import { scopeOf } from '../services/territory';
import { Router } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { parse as parseCsv } from 'csv-parse/sync';
import { z } from 'zod';
import { destinationPoint, hasPermission, lookoutLocationUncertaintyM, SOURCE_TYPES } from '@fdz/shared';
import { ah, HttpError, parse } from '../api/http';
import { config } from '../config';
import { one, query, tx } from '../database/pool';
import { requireAuth, requirePerm, verifyToken } from '../middleware/auth';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { ingestObservation } from '../alerts/engine';
import { closeWithResult, needsValidation, notifyConstat, notifyMissionPhoto, startMission } from '../missions/ordres';
import { keepCopy, sendMedia } from '../services/mediaStore';

export const mobileRouter = Router();
const mediaDir = path.join(config.uploadDir, 'media');
fs.mkdirSync(mediaDir, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({ destination: mediaDir, filename: (_r, f, cb) => cb(null, `${crypto.randomUUID()}${path.extname(f.originalname).toLowerCase().slice(0, 6)}`) }),
  limits: { fileSize: 60 * 1024 * 1024 },
  fileFilter: (_r, f, cb) => cb(null, /^(image\/(jpeg|png|webp)|video\/(mp4|quicktime))$/.test(f.mimetype)),
});
const tokenLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });

// ---------- Jetons push (citoyens sans compte ou personnel authentifié) ----------
mobileRouter.post('/push-tokens', tokenLimiter, ah(async (req, res) => {
  const b = parse(z.object({
    token: z.string().min(10).max(300), platform: z.enum(['android', 'ios', 'web']),
    profile: z.enum(['citizen', 'forest-agent', 'lookout', 'drone-operator', 'management']),
    wilaya_code: z.number().int().min(1).max(58).nullable().optional(), commune: z.string().max(200).optional(), lang: z.enum(['fr', 'ar']).optional(),
    wilaya_codes: z.array(z.number().int().min(1).max(58)).max(58).optional(), // wilayas suivies (choix de l'utilisateur, aucune position)
  }), req.body);
  let userId: string | null = null;
  if (req.headers.authorization?.startsWith('Bearer ')) {
    try { userId = verifyToken(req.headers.authorization.slice(7)).id; } catch { /* jeton invalide : enregistrement anonyme */ }
  }
  if (b.profile !== 'citizen' && !userId) throw new HttpError(401, 'Profil professionnel : authentification requise');
  await query(
    `INSERT INTO push_tokens (token, platform, profile, user_id, wilaya_code, commune, lang, wilaya_codes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (token) DO UPDATE SET profile = EXCLUDED.profile, user_id = EXCLUDED.user_id, wilaya_code = EXCLUDED.wilaya_code,
       commune = EXCLUDED.commune, lang = EXCLUDED.lang, wilaya_codes = EXCLUDED.wilaya_codes, last_seen_at = now()`,
    [b.token, b.platform, b.profile, userId, b.wilaya_code ?? null, b.commune ?? null, b.lang ?? 'fr', b.wilaya_codes ?? null]);
  res.json({ ok: true });
}));

mobileRouter.delete('/push-tokens/:token', ah(async (req, res) => {
  await query(`DELETE FROM push_tokens WHERE token = $1`, [req.params.token]);
  res.json({ ok: true });
}));

// ---------- Tout ce qui suit : personnel authentifié ----------
mobileRouter.use(requireAuth);

const syncItem = z.object({
  client_uuid: z.string().uuid(),
  type: z.enum(['observation', 'lookout_observation', 'mission_start', 'mission_result', 'perimeter']),
  created_at: z.coerce.date(),
  payload: z.record(z.any()),
});

async function processItem(req: any, it: z.infer<typeof syncItem>) {
  const p = it.payload;
  const key = `mob:${it.client_uuid}`;
  switch (it.type) {
    case 'observation': {
      const src = parse(z.enum(SOURCE_TYPES), p.source_type ?? 'agent_forestier');
      if (src.startsWith('satellite') || src === 'citoyen') throw new HttpError(400, 'Type de source non autorisé');
      const r = await ingestObservation({
        sourceType: src, sourceRef: req.user.id, observedAt: new Date(p.observed_at ?? it.created_at), lon: Number(p.lon), lat: Number(p.lat),
        uncertaintyM: Math.max(10, Number(p.accuracy_m ?? 50)), confidence: Number(p.confidence ?? 0.9), description: p.description ?? null,
        payload: { mobile: true, ...p }, createdBy: req.user.id, idempotencyKey: key,
      });
      return { status: r.duplicate ? 'doublon' : 'accepte', server_id: r.alertId };
    }
    case 'lookout_observation': {
      const post = await one(`SELECT id, nom, code, ST_X(geom) lon, ST_Y(geom) lat, is_demo FROM lookout_posts WHERE id = $1`, [p.lookout_id]);
      if (!post) throw new HttpError(404, 'Poste de vigie inconnu');
      const pos = destinationPoint({ lon: post.lon, lat: post.lat }, Number(p.azimuth_deg), Number(p.distance_km) * 1000);
      const r = await ingestObservation({
        sourceType: 'vigie', sourceRef: post.id, observedAt: new Date(p.observed_at ?? it.created_at), lon: pos.lon, lat: pos.lat,
        uncertaintyM: lookoutLocationUncertaintyM(Number(p.distance_km) * 1000), confidence: p.flames ? 0.95 : 0.8,
        description: `${post.nom} (mobile) : ${[p.smoke && 'fumée', p.flames && 'flammes'].filter(Boolean).join(' et ')} à ${p.azimuth_deg}°, ~${p.distance_km} km`,
        payload: { mobile: true, ...p, lookout_code: post.code }, createdBy: req.user.id, isDemo: post.is_demo, idempotencyKey: key,
      });
      if (!r.duplicate) await query(
        `INSERT INTO lookout_observations (lookout_id, observed_at, smoke, flames, azimuth_deg, distance_km, visibility, description, geom, created_by, alert_id, is_demo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,ST_SetSRID(ST_MakePoint($9,$10),4326),$11,$12,$13)`,
        [post.id, new Date(p.observed_at ?? it.created_at), !!p.smoke, !!p.flames, p.azimuth_deg, p.distance_km, p.visibility ?? null, p.description ?? null, pos.lon, pos.lat, req.user.id, r.alertId, post.is_demo]);
      return { status: r.duplicate ? 'doublon' : 'accepte', server_id: r.alertId };
    }
    case 'mission_start':
    case 'mission_result': {
      const m = await one(`SELECT * FROM verification_missions WHERE id = $1`, [p.mission_id]);
      if (!m) throw new HttpError(404, 'Mission inconnue');
      const already = await one(`SELECT 1 FROM audit_log WHERE action = $1 AND entity_id = $2 AND details->>'client_uuid' = $3`, [`mission.${it.type === 'mission_start' ? 'start' : 'result'}`, m.id, it.client_uuid]);
      if (already) return { status: 'doublon', server_id: m.id };
      if (m.assigned_to !== req.user.id && !hasPermission(req.user.role, 'missions.validate'))
        return { status: 'conflit', server_id: m.id, message: 'Mission affectée à un autre télépilote' };
      let spotted: Awaited<ReturnType<typeof closeWithResult>> = null;
      if (it.type === 'mission_start') {
        if (m.status !== 'validee') return { status: 'conflit', server_id: m.id, server_state: { status: m.status }, message: `Mission ${m.status} sur le serveur` };
        await tx((c) => startMission(c, m, req.user.id, new Date(it.created_at)));
      } else {
        if (!['validee', 'en_cours'].includes(m.status)) return { status: 'conflit', server_id: m.id, server_state: { status: m.status, result: m.result }, message: 'Mission déjà clôturée sur le serveur' };
        const decider = hasPermission(req.user.role, 'alerts.update_status');
        const comment = String(p.comment ?? '(application mobile)').slice(0, 2000);
        spotted = await tx((c) => closeWithResult(c, m, { result: p.result ?? null, comment, lon: p.lon ?? null, lat: p.lat ?? null }, req.user.id, new Date(it.created_at), decider));
        if (needsValidation(m, decider)) notifyConstat(m, p.result, comment).catch(() => {});
      }
      if (spotted?.ingest) {
        const r = await ingestObservation(spotted.ingest);
        await query(`UPDATE verification_missions SET alerte_signalee_id = $2 WHERE id = $1`, [m.id, r.alertId]);
        emit('alert:upsert', { id: r.alertId });
      }
      await audit(req, `mission.${it.type === 'mission_start' ? 'start' : 'result'}`, 'mission', m.id, { client_uuid: it.client_uuid, mobile: true });
      emit('alert:upsert', { id: m.alert_id });
      emit('mission:upsert', { id: m.id });
      return { status: 'accepte', server_id: m.id };
    }
    case 'perimeter': {
      const exists = await one(`SELECT id FROM fire_perimeters WHERE comment LIKE $1`, [`%[${it.client_uuid}]%`]);
      if (exists) return { status: 'doublon', server_id: String(exists.id) };
      const r = await one(
        `INSERT INTO fire_perimeters (fire_id, observed_at, source, geom, comment, created_by, is_demo)
         VALUES ($1, $2, $3, ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($4),4326)),3)), $5, $6, (SELECT is_demo FROM fires WHERE id = $1)) RETURNING id`,
        [p.fire_id, new Date(p.observed_at ?? it.created_at), p.source === 'drone' ? 'drone' : 'gps_terrain', JSON.stringify(p.geometry),
         `${p.comment ?? 'Relevé mobile'} [${it.client_uuid}]`, req.user.id]);
      emit('fire:upsert', { id: p.fire_id });
      await import('../services/propagationAuto').then((m) => m.onNewPerimeter(p.fire_id, new Date(p.observed_at ?? it.created_at), p.source === 'drone' ? 'drone' : 'gps_terrain'))
        .catch((e) => console.warn('propagation (périmètre)', e.message));
      return { status: 'accepte', server_id: String(r!.id) };
    }
  }
}

mobileRouter.post('/sync', requirePerm('observations.create'), ah(async (req, res) => {
  const b = parse(z.object({ device_id: z.string().max(100), profile: z.string().max(40), items: z.array(syncItem).max(200) }), req.body);
  const results: Record<string, any>[] = [];
  for (const it of b.items) {
    try {
      results.push({ client_uuid: it.client_uuid, ...(await processItem(req, it)) });
    } catch (e: any) {
      results.push({ client_uuid: it.client_uuid, status: 'rejete', message: e.message });
    }
  }
  const count = (s: string) => results.filter((r) => r.status === s).length;
  await query(`INSERT INTO mobile_sync_log (user_id, device_id, profile, items, accepted, duplicates, rejected) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [req.user!.id, b.device_id, b.profile, b.items.length, count('accepte'), count('doublon'), JSON.stringify(results.filter((r) => r.status === 'rejete' || r.status === 'conflit'))]);
  res.json({ results, server_time: new Date().toISOString() });
}));

mobileRouter.post('/media', requirePerm('observations.create'), upload.single('file'), ah(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Fichier manquant ou type non autorisé (jpeg, png, webp, mp4)');
  const b = parse(z.object({
    owner_type: z.enum(['alert', 'mission', 'fire', 'observation']), owner_id: z.string().min(1).max(100),
    kind: z.enum(['photo', 'video', 'thermique']).default('photo'), lon: z.coerce.number().optional(), lat: z.coerce.number().optional(),
    taken_at: z.coerce.date().optional(), client_uuid: z.string().uuid().optional(),
  }), req.body);
  if (b.client_uuid) {
    const ex = await one(`SELECT id FROM media_files WHERE client_uuid = $1`, [b.client_uuid]);
    if (ex) { fs.unlink(req.file.path, () => {}); return res.json({ id: ex.id, duplicate: true }); }
  }
  // photos de mission ou d'alerte : copie dans la base (le disque du serveur ne survit pas aux redémarrages)
  const blob = b.kind !== 'video' && ['mission', 'alert'].includes(b.owner_type)
    ? await keepCopy(fs.readFileSync(req.file.path), req.file.mimetype) : { id: null };
  const r = await one(
    `INSERT INTO media_files (owner_type, owner_id, kind, path, mime, geom, taken_at, uploaded_by, client_uuid, blob_id)
     VALUES ($1,$2,$3,$4,$5, CASE WHEN $6::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($6,$7),4326) END, $8, $9, $10, $11) RETURNING id`,
    [b.owner_type, b.owner_id, b.kind, path.basename(req.file.path), req.file.mimetype, b.lon ?? null, b.lat ?? null, b.taken_at ?? null, req.user!.id, b.client_uuid ?? null, blob.id]);
  await audit(req, 'media.upload', b.owner_type, b.owner_id, { media: r!.id, kind: b.kind });
  if (b.owner_type === 'mission') { emit('mission:media', { id: b.owner_id }); notifyMissionPhoto(b.owner_id).catch(() => {}); }
  res.status(201).json({ id: r!.id, copie_base: !!blob.id });
}));

mobileRouter.get('/media', requirePerm('alerts.read'), ah(async (req, res) => {
  res.json(await query(`SELECT id, kind, mime, path, taken_at, ST_X(geom) lon, ST_Y(geom) lat, created_at FROM media_files WHERE owner_type = $1 AND owner_id = $2 ORDER BY created_at`,
    [String(req.query.owner_type), String(req.query.owner_id)]));
}));

mobileRouter.get('/media/:id/file', requirePerm('alerts.read'), ah(async (req, res) => {
  const m = await one(`SELECT path, mime, blob_id FROM media_files WHERE id = $1`, [req.params.id]);
  if (!m) throw new HttpError(404, 'Média introuvable');
  await sendMedia(res, m, mediaDir);
}));

/** Alertes du secteur : wilaya de l'agent, ou rayon autour d'une position fournie. */
mobileRouter.get('/alerts', requirePerm('alerts.read'), ah(async (req, res) => {
  const lon = req.query.lon ? Number(req.query.lon) : null, lat = req.query.lat ? Number(req.query.lat) : null;
  const radius = Math.min(200, Number(req.query.radius_km ?? 50)) * 1000;
  res.json(await query(
    `SELECT a.id, a.code, a.status, a.priority_level, a.priority_score, ST_X(a.geom) lon, ST_Y(a.geom) lat, a.last_observed_at, a.source_types::text[] source_types,
            w.nom_fr wilaya, a.is_demo,
            CASE WHEN $1::float8 IS NOT NULL THEN round((ST_Distance(a.geom::geography, ST_SetSRID(ST_MakePoint($1,$2),4326)::geography)/1000)::numeric,1) END distance_km
       FROM alerts a LEFT JOIN wilayas w ON w.code = a.wilaya_code
      WHERE a.status IN ('nouvelle','attente_verification','en_verification','confirmee','incendie_actif')
        AND ( ($1::float8 IS NOT NULL AND ST_DWithin(a.geom::geography, ST_SetSRID(ST_MakePoint($1,$2),4326)::geography, $3))
           OR ($1::float8 IS NULL AND ($4::smallint IS NULL OR a.wilaya_code = $4)) )
        AND ($5::int[] IS NULL OR a.wilaya_code = ANY($5))
      ORDER BY a.priority_score DESC LIMIT 100`, [lon, lat, radius, req.user!.wilayaCode, await scopeOf(req)]));
}));

/**
 * Missions de l'utilisateur : celles qui lui sont affectées (télépilote, agent) ; toutes les missions drone de son
 * territoire pour le responsable des drones (y compris les ordres « demandee » à affecter, affichés pour information).
 */
mobileRouter.get('/missions', requirePerm('alerts.read'), ah(async (req, res) => {
  const chief = ['responsable_drones', 'responsable_wilaya', 'operateur_centre'].includes(req.user!.role);
  res.json(await query(
    `SELECT m.id, m.kind, m.alert_id, a.code alert_code, m.fire_id, f.code fire_code, m.resource_type, m.resource_id, m.status, m.proposal, m.validated_at, m.started_at,
            m.is_ordre, m.titre, m.priorite, m.creneau_debut, m.creneau_fin, m.instructions, m.telepilote_nom, m.telepilote_contact, d.code drone_code,
            ST_X(d.geom) drone_lon, ST_Y(d.geom) drone_lat, d.last_telemetry_at drone_vu_at,
            (m.assigned_to = $1) AS mienne, up.full_name demandeur, m.constat_statut, m.result, m.result_comment,
            ST_X(c.pt) lon, ST_Y(c.pt) lat, ST_AsGeoJSON(m.zone)::json zone, ROUND((ST_Area(m.zone::geography) / 1e6)::numeric, 2) zone_km2,
            COALESCE(a.location_uncertainty_m, 0) location_uncertainty_m, m.is_demo
       FROM verification_missions m LEFT JOIN alerts a ON a.id = m.alert_id LEFT JOIN fires f ON f.id = m.fire_id
       LEFT JOIN drones d ON m.resource_type = 'drone' AND d.id::text = m.resource_id
       LEFT JOIN users up ON up.id = m.proposed_by
       CROSS JOIN LATERAL (SELECT COALESCE(ST_PointOnSurface(m.zone), a.geom, f.ignition_geom) pt) c
      WHERE (m.status IN ('validee','en_cours') OR (m.status = 'demandee' AND $2)
             OR (m.status = 'terminee' AND (m.constat_statut = 'a_valider' OR m.closed_at > now() - interval '24 hours') AND ($2 OR $3)))
        AND (m.assigned_to = $1 OR ($2 AND (m.resource_type = 'drone' OR m.is_ordre)) OR $3)
        AND ($4::int[] IS NULL OR m.wilaya_code = ANY($4))
      ORDER BY (m.status = 'en_cours') DESC, (m.priorite = 'urgente') DESC, m.validated_at DESC NULLS LAST`,
    [req.user!.id, chief, req.user!.role === 'admin_national', await scopeOf(req)]));
}));

mobileRouter.post('/missions/:id/assign', requirePerm('missions.validate'), ah(async (req, res) => {
  const { userId } = parse(z.object({ userId: z.string().uuid().nullable() }), req.body);
  await query(`UPDATE verification_missions SET assigned_to = $2 WHERE id = $1`, [req.params.id, userId]);
  await audit(req, 'mission.assign', 'mission', req.params.id, { userId });
  res.json({ ok: true });
}));

/** Trajectoire de drone : points JSON, CSV (ts,lat,lon[,alt,battery]) ou GPX. */
mobileRouter.post('/missions/:id/track', requirePerm('missions.record_result'), multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } }).single('file'), ah(async (req, res) => {
  const m = await one(`SELECT id, resource_type, resource_id FROM verification_missions WHERE id = $1`, [req.params.id]);
  if (!m) throw new HttpError(404, 'Mission introuvable');
  let pts: { ts: Date; lat: number; lon: number; alt?: number; battery?: number }[] = [];
  if (req.file) {
    const text = req.file.buffer.toString('utf8');
    if (/<gpx/i.test(text)) {
      for (const mm of text.matchAll(/<trkpt[^>]*lat="([-\d.]+)"[^>]*lon="([-\d.]+)"[^>]*>([\s\S]*?)<\/trkpt>/g)) {
        const t = mm[3].match(/<time>([^<]+)<\/time>/)?.[1];
        const e = mm[3].match(/<ele>([^<]+)<\/ele>/)?.[1];
        if (t) pts.push({ lat: Number(mm[1]), lon: Number(mm[2]), ts: new Date(t), alt: e ? Number(e) : undefined });
      }
    } else {
      const rows: any[] = parseCsv(text, { columns: true, skip_empty_lines: true, trim: true });
      pts = rows.map((r) => ({ ts: new Date(r.ts ?? r.time ?? r.timestamp), lat: Number(r.lat ?? r.latitude), lon: Number(r.lon ?? r.longitude), alt: r.alt ? Number(r.alt) : undefined, battery: r.battery ? Number(r.battery) : undefined }));
    }
  } else {
    pts = parse(z.array(z.object({ ts: z.coerce.date(), lat: z.number(), lon: z.number(), alt: z.number().optional(), battery: z.number().optional() })).max(20000), req.body.points);
  }
  pts = pts.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon) && !Number.isNaN(p.ts.getTime()));
  if (!pts.length) throw new HttpError(400, 'Aucun point lisible');
  let n = 0;
  for (const p of pts) {
    const r = await query(`INSERT INTO drone_tracks (mission_id, drone_id, ts, geom, alt_m, battery_pct) VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($4,$5),4326), $6, $7) ON CONFLICT DO NOTHING RETURNING id`,
      [m.id, m.resource_type === 'drone' ? m.resource_id : null, p.ts, p.lon, p.lat, p.alt ?? null, p.battery ?? null]);
    n += r.length;
  }
  const last = pts.sort((a, b) => a.ts.getTime() - b.ts.getTime())[pts.length - 1];
  if (m.resource_type === 'drone') await query(`UPDATE drones SET geom = ST_SetSRID(ST_MakePoint($2,$3),4326), battery_pct = COALESCE($4, battery_pct) WHERE id::text = $1`, [m.resource_id, last.lon, last.lat, last.battery ?? null]);
  emit('resource:update', { type: 'drone', id: m.resource_id });
  res.status(201).json({ recus: pts.length, inseres: n });
}));

mobileRouter.get('/missions/:id/track', requirePerm('alerts.read'), ah(async (req, res) => {
  const r = await one(`SELECT ST_AsGeoJSON(ST_MakeLine(geom ORDER BY ts))::json line, count(*)::int n, min(ts) debut, max(ts) fin FROM drone_tracks WHERE mission_id = $1`, [req.params.id]);
  res.json(r);
}));
