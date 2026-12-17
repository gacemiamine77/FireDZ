/**
 * API « machine » : réception automatique de données sans utilisateur connecté.
 *  - positions et trajectoires des drones envoyées par une passerelle de station sol (MAVLink, SDK constructeur…) ;
 *  - observations des stations météorologiques automatiques.
 * Authentification par clé d'API (en-tête « X-API-Key »), créée par un administrateur avec des droits limités
 * (portée + liste des drones ou stations autorisés). Seul le haché SHA-256 de la clé est conservé.
 * Ne commande JAMAIS un drone : cette API ne fait que RECEVOIR des positions.
 */
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import crypto from 'node:crypto';
import { z } from 'zod';
import { ah, HttpError, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { setAlertStatus } from '../alerts/engine';
import { requirePerm } from '../middleware/auth';
import { territoryParam } from '../services/territory';
import { audit } from '../services/audit';
import { keepCopy, sendMedia } from '../services/mediaStore';
import { notifyMissionPhoto } from '../missions/ordres';
import { emit } from '../realtime/io';
import multer from 'multer';
import { parse as parseCsv } from 'csv-parse/sync';
import { insertWeather, weatherValues } from './resources.routes';
import { computeFwiForecast, generateForecastDangerMaps, upsertForecasts } from '../risk/forecast';

export const telemetryRouter = Router();
// Routes utilisateur /drones/:code/… : le drone doit être dans le territoire de l'utilisateur
telemetryRouter.param('code', territoryParam(`SELECT wilaya_code w FROM drones WHERE code = $1`, 'Drone'));
/** Routes authentifiées par clé d'API (montées AVANT l'authentification par jeton utilisateur). */
export const machineRouter = Router();
export const apiKeysRouter = Router();

export const SCOPES = { drone_telemetry: 'Positions / trajectoires de drones', station_observations: 'Observations de stations météo', station_forecasts: 'Prévisions météo par station (ONM, fournisseur)' } as const;
type Scope = keyof typeof SCOPES;

const sha = (k: string) => crypto.createHash('sha256').update(k).digest('hex');

// ---------------------------------------------------------------- gestion des clés (administrateur)
apiKeysRouter.get('/', requirePerm('connectors.manage'), ah(async (_req, res) => {
  res.json({
    portees: SCOPES,
    cles: await query(`SELECT k.id, k.nom, k.prefix, k.scopes, k.resources, k.wilaya_codes, k.created_at, k.expires_at, k.last_used_at, k.last_ip, k.use_count, k.revoked_at,
                              u.full_name created_by_name FROM api_keys k LEFT JOIN users u ON u.id = k.created_by ORDER BY k.revoked_at NULLS FIRST, k.id DESC`),
  });
}));

apiKeysRouter.post('/', requirePerm('connectors.manage'), ah(async (req, res) => {
  const b = parse(z.object({
    nom: z.string().min(3).max(120),
    scopes: z.array(z.enum(Object.keys(SCOPES) as [Scope, ...Scope[]])).min(1),
    resources: z.array(z.string().min(1).max(60)).max(200).optional(),
    wilaya_codes: z.array(z.number().int().min(1).max(58)).max(58).optional(), // territoire de la clé (ex. simulateur d'une wilaya)
    expires_days: z.number().int().min(1).max(3650).optional(),
  }), req.body);
  const key = `fdz_${crypto.randomBytes(24).toString('base64url')}`;
  const r = await one(
    `INSERT INTO api_keys (nom, prefix, hash, scopes, resources, created_by, expires_at, wilaya_codes)
     VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(days => $7::int) END, $8) RETURNING id, prefix, expires_at`,
    [b.nom, key.slice(0, 12), sha(key), b.scopes, b.resources?.length ? b.resources : null, req.user!.id, b.expires_days ?? null, b.wilaya_codes?.length ? b.wilaya_codes : null]);
  await audit(req, 'api_key.create', 'api_keys', String(r.id), { nom: b.nom, scopes: b.scopes, resources: b.resources ?? 'toutes', wilayas: b.wilaya_codes ?? 'toutes' }); // jamais la clé
  res.status(201).json({ ...r, cle: key, avertissement: 'Copiez la clé maintenant : elle ne sera plus jamais affichée.' });
}));

apiKeysRouter.delete('/:id', requirePerm('connectors.manage'), ah(async (req, res) => {
  const r = await one(`UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id`, [Number(req.params.id)]);
  if (!r) throw new HttpError(404, 'Clé introuvable ou déjà révoquée');
  await audit(req, 'api_key.revoke', 'api_keys', req.params.id, null);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- authentification par clé
declare global { namespace Express { interface Request { apiKey?: { id: number; nom: string; scopes: string[]; resources: string[] | null; wilaya_codes: number[] | null } } } }

function requireKey(scope: Scope) {
  return ah(async (req: Request, _res: Response, next: NextFunction) => {
    const k = String(req.header('x-api-key') ?? '').trim();
    if (!k) throw new HttpError(401, 'En-tête X-API-Key manquant');
    const row = await one(`SELECT id, nom, scopes, resources, wilaya_codes FROM api_keys WHERE hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`, [sha(k)]);
    if (!row) throw new HttpError(401, 'Clé d\'API invalide, expirée ou révoquée');
    if (!row.scopes.includes(scope)) throw new HttpError(403, `Clé sans la portée « ${scope} »`);
    await query(`UPDATE api_keys SET last_used_at = now(), last_ip = $2, use_count = use_count + 1 WHERE id = $1`, [row.id, req.ip ?? null]);
    req.apiKey = row;
    next();
  });
}

async function checkResource(req: Request, code: string, kind: 'drone' | 'station' = req.path.startsWith('/stations/') ? 'station' : 'drone') {
  const allowed = req.apiKey!.resources;
  if (allowed && !allowed.includes(code)) throw new HttpError(403, `Clé non autorisée pour « ${code} »`);
  const terr = req.apiKey!.wilaya_codes;
  if (terr?.length) { // clé territoriale : le moyen doit être rattaché à l'une de ses wilayas
    const r = await one<{ w: number | null }>(`SELECT wilaya_code w FROM ${kind === 'station' ? 'weather_stations' : 'drones'} WHERE code = $1`, [code]);
    if (r && !(r.w && terr.includes(Number(r.w)))) throw new HttpError(403, `« ${code} » est hors du territoire de cette clé`);
  }
}

// ---------------------------------------------------------------- télémétrie des drones
const Pos = z.object({
  ts: z.coerce.date(), lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180),
  alt: z.number().min(-500).max(10000).optional(), battery: z.number().min(0).max(100).optional(),
  speed: z.number().min(0).max(150).optional(), heading: z.number().min(0).max(360).optional(),
});

/**
 * POST /api/telemetry/drones/:code/positions  { points: [{ ts, lat, lon, alt?, battery?, speed?, heading? }] } (ou un seul point)
 * Rattache les points à la mission en cours du drone s'il y en a une, sinon à la trace libre du drone.
 */
machineRouter.post('/drones/:code/positions', requireKey('drone_telemetry'), ah(async (req, res) => {
  await checkResource(req, req.params.code);
  const body = parse(z.union([
    z.object({ points: z.array(Pos).min(1).max(2000), simulated: z.boolean().optional() }),
    Pos.extend({ simulated: z.boolean().optional() }).transform(({ simulated, ...p }) => ({ points: [p], simulated })),
  ]), req.body);
  const pts = body.points;
  const simulated = body.simulated === true; // positions fictives d'un simulateur : marquées et affichées « SIMULÉ »
  const d = await one(`SELECT id, code FROM drones WHERE code = $1`, [req.params.code]);
  if (!d) throw new HttpError(404, `Drone « ${req.params.code} » inconnu dans la plateforme : le créer dans Moyens de surveillance → Drones → Nouveau drone (même code exactement)`);
  const now = Date.now();
  const bad = pts.filter((p) => p.ts.getTime() > now + 5 * 60_000 || p.ts.getTime() < now - 7 * 86400_000);
  if (bad.length === pts.length) throw new HttpError(422, 'Horodatages hors de la fenêtre acceptée (7 jours passés à +5 min) : vérifier l\'horloge de la passerelle (UTC)');
  const ok = pts.filter((p) => !bad.includes(p));
  const mission = await one(
    `SELECT id FROM verification_missions WHERE resource_type = 'drone' AND resource_id = $1::text AND status IN ('en_cours','validee')
      ORDER BY (status = 'en_cours') DESC, proposed_at DESC LIMIT 1`, [d.id]);
  let n = 0;
  for (const p of ok) {
    const r = await query(
      `INSERT INTO drone_tracks (mission_id, drone_id, ts, geom, alt_m, battery_pct, speed_ms, heading_deg, source)
       VALUES ($1::uuid,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326),$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
      [mission?.id ?? null, d.id, p.ts, p.lon, p.lat, p.alt ?? null, p.battery ?? null, p.speed ?? null, p.heading ?? null, simulated ? 'simulation' : 'telemetrie']);
    n += r.length;
  }
  const last = ok.reduce((a, b) => (b.ts > a.ts ? b : a));
  await query(`UPDATE drones SET geom = ST_SetSRID(ST_MakePoint($2,$3),4326), altitude_m = COALESCE($4, altitude_m), battery_pct = COALESCE($5, battery_pct),
                 last_telemetry_at = GREATEST(COALESCE(last_telemetry_at, $6), $6), last_telemetry_simulated = $7 WHERE id = $1`,
    [d.id, last.lon, last.lat, last.alt ?? null, last.battery ?? null, last.ts, simulated]);
  emit('resource:update', { type: 'drone', id: d.id, telemetry: true });
  res.status(201).json({ recus: pts.length, inseres: n, ignores_horodatage: bad.length, mission: mission?.id ?? null, simule: simulated });
}));

// ---------------------------------------------------------------- stations automatiques
/**
 * POST /api/telemetry/stations/:code/observations
 *   { observations: [{ observed_at, temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg, gust_kmh, precip_mm, pressure_hpa, … }] }
 * Contrôle qualité identique à la saisie ; idempotent (station + date d'observation).
 */
machineRouter.post('/stations/:code/observations', requireKey('station_observations'), ah(async (req, res) => {
  await checkResource(req, req.params.code);
  const Obs = weatherValues.extend({ observed_at: z.coerce.date() });
  const obs = parse(z.union([z.object({ observations: z.array(Obs).min(1).max(1000) }), Obs.transform((o) => ({ observations: [o] }))]), req.body).observations;
  const s = await one(`SELECT id FROM weather_stations WHERE code = $1`, [req.params.code]);
  if (!s) throw new HttpError(404, `Station « ${req.params.code} » inconnue (la créer ou l'importer)`);
  const rep = { recues: obs.length, inserees: 0, doublons: 0, suspectes: 0, rejetees: 0 };
  for (const { observed_at, ...vals } of obs) {
    if (observed_at.getTime() > Date.now() + 10 * 60_000) { rep.rejetees++; continue; }
    const r = await insertWeather(s.id, observed_at, vals, 'api');
    if (!r.inserted) rep.doublons++;
    else { rep.inserees++; if (r.flag === 'suspect') rep.suspectes++; if (r.flag === 'rejete') rep.rejetees++; }
  }
  await query(`UPDATE weather_stations SET acquisition_mode = 'api' WHERE id = $1 AND acquisition_mode <> 'api'`, [s.id]);
  res.status(201).json(rep);
}));

// ---------------------------------------------------------------- prévisions météo (ONM ou autre fournisseur)
/**
 * POST /api/telemetry/forecasts
 *   { source?: "onm" | "api", issued_at, modele?, previsions: [{ station_code, valid_at, pas_h?: 1|3|6|24, temperature_c,
 *     humidity_pct, wind_speed_kmh, wind_dir_deg, gust_kmh, precip_mm }] }
 * Une émission plus récente remplace la précédente pour la même échéance ; le FWI prévu est recalculé.
 */
machineRouter.post('/forecasts', requireKey('station_forecasts'), ah(async (req, res) => {
  const F = weatherValues.pick({ temperature_c: true, humidity_pct: true, wind_speed_kmh: true, wind_dir_deg: true, gust_kmh: true, precip_mm: true })
    .extend({ station_code: z.string().min(1), valid_at: z.coerce.date(), pas_h: z.coerce.number().refine((x) => [1, 3, 6, 24].includes(x), 'pas_h : 1, 3, 6 ou 24').default(1) });
  const b = parse(z.object({ source: z.enum(['onm', 'api']).default('onm'), issued_at: z.coerce.date(), modele: z.string().max(80).optional(), previsions: z.array(F).min(1).max(20000) }), req.body);
  const byStation = new Map<string, typeof b.previsions>();
  for (const p of b.previsions) { if (!byStation.has(p.station_code)) byStation.set(p.station_code, []); byStation.get(p.station_code)!.push(p); }
  const rep = { recues: b.previsions.length, enregistrees: 0, ignorees_plus_anciennes: 0, rejetees: 0, erreurs: [] as string[] };
  for (const [code, rows] of byStation) {
    try { await checkResource(req, code, 'station'); } catch (e: any) { rep.erreurs.push(e.message); continue; }
    const s = await one(`SELECT id, is_demo FROM weather_stations WHERE code = $1`, [code]);
    if (!s) { rep.erreurs.push(`Station « ${code} » inconnue`); continue; }
    const x = await upsertForecasts(s.id, rows, { source: b.source, issuedAt: b.issued_at, modele: b.modele ?? null, isDemo: s.is_demo });
    rep.enregistrees += x.enregistrees; rep.ignorees_plus_anciennes += x.ignorees_plus_anciennes; rep.rejetees += x.rejetees;
  }
  await query(`INSERT INTO connector_status (name, configured, last_success_at, last_count) VALUES ($2, true, now(), $1)
               ON CONFLICT (name) DO UPDATE SET configured = true, last_success_at = now(), last_count = $1, updated_at = now()`,
  [rep.enregistrees, b.source === 'onm' ? 'ONM – prévisions reçues' : 'Fournisseur – prévisions reçues'])
    .catch(() => undefined);
  let fwi = null;
  if (rep.enregistrees) { fwi = await computeFwiForecast(); await generateForecastDangerMaps(); }
  res.status(rep.erreurs.length && !rep.enregistrees ? 422 : 201).json({ ...rep, fwi_prevu: fwi });
}));

// ---------------------------------------------------------------- import de journaux de vol (personnel connecté)
export type TrackPoint = { ts: Date; lat: number; lon: number; alt?: number; battery?: number; speed?: number; heading?: number };

const col = (r: Record<string, any>, names: string[]) => {
  const keys = Object.keys(r);
  for (const n of names) { const k = keys.find((x) => x.toLowerCase().replace(/\s+/g, '') === n); if (k && r[k] !== '' && r[k] != null) return r[k]; }
  return undefined;
};
const numv = (v: any) => (v === undefined ? undefined : Number(String(v).replace(',', '.')));

/**
 * Lecture d'une trajectoire : GPX, KML (gx:Track ou LineString horodatée impossible → refus), CSV générique
 * (ts/time, lat, lon, alt, battery) et CSV de journaux DJI exportés (AirData, PhantomHelp : « datetime(utc) »,
 * « latitude », « longitude », « altitude_above_sealevel(meters) » ou « altitude(m) », « battery_percent »).
 */
export function parseTrackFile(text: string): TrackPoint[] {
  let pts: TrackPoint[] = [];
  if (/<gpx/i.test(text)) {
    for (const mm of text.matchAll(/<trkpt[^>]*lat="([-\d.]+)"[^>]*lon="([-\d.]+)"[^>]*>([\s\S]*?)<\/trkpt>/g)) {
      const t = mm[3].match(/<time>([^<]+)<\/time>/)?.[1];
      const e = mm[3].match(/<ele>([^<]+)<\/ele>/)?.[1];
      if (t) pts.push({ lat: Number(mm[1]), lon: Number(mm[2]), ts: new Date(t), alt: e ? Number(e) : undefined });
    }
  } else if (/<kml/i.test(text)) {
    const whens = [...text.matchAll(/<when>([^<]+)<\/when>/g)].map((m) => new Date(m[1]));
    const coords = [...text.matchAll(/<gx:coord>([^<]+)<\/gx:coord>/g)].map((m) => m[1].trim().split(/\s+/).map(Number));
    pts = whens.map((ts, i) => ({ ts, lon: coords[i]?.[0], lat: coords[i]?.[1], alt: coords[i]?.[2] }));
  } else {
    const delimiter = text.split('\n')[0].includes(';') ? ';' : ',';
    const rows: any[] = parseCsv(text, { columns: true, skip_empty_lines: true, trim: true, delimiter, relax_column_count: true, bom: true });
    pts = rows.map((r) => {
      let t = col(r, ['ts', 'time', 'timestamp', 'datetime(utc)', 'datetime', 'date_time', 'gps_time']);
      if (t && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(String(t)) && !/[zZ+]/.test(String(t))) t = String(t).replace(' ', 'T') + 'Z'; // DJI : UTC sans fuseau
      return {
        ts: new Date(t), lat: numv(col(r, ['lat', 'latitude', 'osd.latitude']))!, lon: numv(col(r, ['lon', 'lng', 'longitude', 'osd.longitude']))!,
        alt: numv(col(r, ['alt', 'altitude', 'alt_m', 'altitude_above_sealevel(meters)', 'altitude(m)', 'height_above_takeoff(meters)'])),
        battery: numv(col(r, ['battery', 'battery_percent', 'battery_pct', 'battery.chargelevel'])),
        speed: numv(col(r, ['speed', 'speed_ms', 'speed(m/s)'])), heading: numv(col(r, ['heading', 'compass_heading(degrees)', 'yaw'])),
      };
    });
  }
  return pts.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && (p.lat !== 0 || p.lon !== 0) && !Number.isNaN(p.ts.getTime()));
}

telemetryRouter.post('/drones/:code/upload', requirePerm('missions.record_result'),
  multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } }).single('file'), ah(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Fichier manquant (GPX, KML, CSV générique ou journal DJI exporté en CSV)');
  const d = await one(`SELECT id FROM drones WHERE code = $1`, [req.params.code]);
  if (!d) throw new HttpError(404, 'Drone inconnu');
  const pts = parseTrackFile(req.file.buffer.toString('utf8'));
  if (!pts.length) throw new HttpError(400, 'Aucun point horodaté lisible (colonnes attendues : heure, latitude, longitude)');
  const missionId = req.body.mission_id || null;
  if (missionId && !(await one(`SELECT 1 FROM verification_missions WHERE id = $1`, [missionId]))) throw new HttpError(404, 'Mission introuvable');
  let n = 0;
  for (const p of pts.slice(0, 100_000)) {
    const r = await query(
      `INSERT INTO drone_tracks (mission_id, drone_id, ts, geom, alt_m, battery_pct, speed_ms, heading_deg, source)
       VALUES ($1::uuid,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326),$6,$7,$8,$9,'fichier') ON CONFLICT DO NOTHING RETURNING id`,
      [missionId, d.id, p.ts, p.lon, p.lat, p.alt ?? null, p.battery ?? null, p.speed ?? null, p.heading ?? null]);
    n += r.length;
  }
  const sorted = pts.sort((a, b) => a.ts.getTime() - b.ts.getTime());
  await audit(req, 'drone.track_upload', 'drones', d.id, { points: pts.length, inseres: n, mission: missionId });
  emit('resource:update', { type: 'drone', id: d.id });
  res.status(201).json({ recus: pts.length, inseres: n, debut: sorted[0].ts, fin: sorted.at(-1)!.ts, mission: missionId });
}));

/** Trajectoire d'un drone (dernières heures), pour affichage. */
telemetryRouter.get('/drones/:code/track', requirePerm('resources.read'), ah(async (req, res) => {
  const hours = Math.min(24 * 30, Number(req.query.hours ?? 24));
  const r = await one(
    `SELECT d.code, d.last_telemetry_at, count(t.id)::int AS points, min(t.ts) debut, max(t.ts) fin,
            ST_AsGeoJSON(ST_MakeLine(t.geom ORDER BY t.ts))::json AS ligne
       FROM drones d LEFT JOIN drone_tracks t ON t.drone_id = d.id AND t.ts > now() - make_interval(hours => $2)
      WHERE d.code = $1 GROUP BY d.code, d.last_telemetry_at`, [req.params.code, hours]);
  if (!r) throw new HttpError(404, 'Drone inconnu');
  res.json(r);
}));

// ---------------------------------------------------------------- images : photos à la demande et flux vidéo

const mediaDir = () => { const d = path.join(config.uploadDir, 'drones'); fs.mkdirSync(d, { recursive: true }); return d; };
const IMG_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
/** Dernière image du flux vidéo de chaque drone (en mémoire : un flux n'est pas archivé). */
const frames = new Map<string, { data: Buffer; mime: string; ts: Date; simulated: boolean; n: number }>();

async function droneByCode(code: string) {
  const d = await one(`SELECT id, code, is_demo FROM drones WHERE code = $1`, [code]);
  if (!d) throw new HttpError(404, `Drone « ${code} » inconnu dans la plateforme : le créer dans Moyens de surveillance → Drones → Nouveau drone (même code exactement)`);
  return d;
}

/** Passerelle : demandes de prise de vue en attente (elles passent à l'état « transmise »). */
machineRouter.get('/drones/:code/requests', requireKey('drone_telemetry'), ah(async (req, res) => {
  await checkResource(req, req.params.code);
  const d = await droneByCode(req.params.code);
  await query(`UPDATE drone_photo_requests SET status = 'expiree' WHERE drone_id = $1 AND status IN ('en_attente','transmise') AND expires_at < now()`, [d.id]);
  const rows = await query(
    `UPDATE drone_photo_requests SET status = 'transmise', delivered_at = COALESCE(delivered_at, now())
      WHERE drone_id = $1 AND status IN ('en_attente','transmise') RETURNING id, thermal, note, requested_at, expires_at`, [d.id]);
  res.json({ demandes: rows });
}));

/** Passerelle : envoi d'une photo (multipart : file, ts, lat, lon, alt, heading, thermal, simulated, request_id). */
machineRouter.post('/drones/:code/media', requireKey('drone_telemetry'),
  multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } }).single('file'), ah(async (req, res) => {
  await checkResource(req, req.params.code);
  const d = await droneByCode(req.params.code);
  if (!req.file) throw new HttpError(400, 'Image manquante (champ « file »)');
  if (!IMG_MIME.has(req.file.mimetype)) throw new HttpError(400, 'Format attendu : JPEG, PNG ou WebP');
  const b = req.body;
  const ts = b.ts ? new Date(b.ts) : new Date();
  if (Number.isNaN(ts.getTime())) throw new HttpError(400, 'Horodatage invalide');
  const lat = Number(b.lat), lon = Number(b.lon);
  const hasPos = Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon);
  const simulated = b.simulated === 'true' || b.simulated === true;
  const ext = req.file.mimetype === 'image/png' ? 'png' : req.file.mimetype === 'image/webp' ? 'webp' : 'jpg';
  const file = path.join(mediaDir(), `${d.code}_${ts.toISOString().replace(/[:.]/g, '-')}_${crypto.randomBytes(3).toString('hex')}.${ext}`);
  fs.writeFileSync(file, req.file.buffer);
  const reqId = b.request_id ? Number(b.request_id) : null;
  const mission = await one(`SELECT id FROM verification_missions WHERE resource_type = 'drone' AND resource_id = $1::text AND status IN ('en_cours','validee') ORDER BY (status = 'en_cours') DESC, proposed_at DESC LIMIT 1`, [d.id]);
  // copie dans la base : le disque du serveur ne survit pas aux redémarrages (Render)
  const blob = mission ? await keepCopy(req.file.buffer, req.file.mimetype) : { id: null };
  const m = await one(
    `INSERT INTO drone_media (drone_id, mission_id, request_id, path, mime, size_bytes, thermal, simulated, taken_at, geom, alt_m, heading_deg, blob_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $10::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($10,$11),4326) END, $12, $13, $14) RETURNING id`,
    [d.id, mission?.id ?? null, reqId, file, req.file.mimetype, req.file.size, b.thermal === 'true', simulated, ts,
     hasPos ? lon : null, hasPos ? lat : null, Number(b.alt) || null, Number.isFinite(Number(b.heading)) && b.heading !== undefined && b.heading !== '' ? Number(b.heading) : null, blob.id]);
  if (reqId) await query(`UPDATE drone_photo_requests SET status = 'recue', fulfilled_at = now() WHERE id = $1 AND drone_id = $2`, [reqId, d.id]);
  emit('drone:media', { drone: d.code, media_id: m.id, simulated, mission: mission?.id ?? null });
  if (mission) { emit('mission:media', { id: mission.id }); notifyMissionPhoto(mission.id).catch(() => {}); }
  res.status(201).json({ id: m.id, mission: mission?.id ?? null, simule: simulated, copie_base: !!blob.id });
}));

/** Passerelle : image du flux vidéo (corps brut image/jpeg, en-têtes X-Timestamp et X-Simulated). */
machineRouter.post('/drones/:code/frame', requireKey('drone_telemetry'), express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '3mb' }), ah(async (req, res) => {
  await checkResource(req, req.params.code);
  await droneByCode(req.params.code);
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'Corps attendu : image JPEG/PNG/WebP (Content-Type image/jpeg)');
  const prev = frames.get(req.params.code);
  const ts = req.header('x-timestamp') ? new Date(String(req.header('x-timestamp'))) : new Date();
  frames.set(req.params.code, { data: req.body, mime: String(req.header('content-type')), ts: Number.isNaN(ts.getTime()) ? new Date() : ts,
    simulated: req.header('x-simulated') === 'true', n: (prev?.n ?? 0) + 1 });
  res.status(204).end();
}));

// --- côté personnel
telemetryRouter.post('/drones/:code/photo-request', requirePerm('missions.propose'), ah(async (req, res) => {
  const d = await droneByCode(req.params.code);
  const b = parse(z.object({ thermal: z.boolean().default(false), note: z.string().max(300).optional() }), req.body ?? {});
  const mission = await one(`SELECT id FROM verification_missions WHERE resource_type = 'drone' AND resource_id = $1::text AND status IN ('en_cours','validee') ORDER BY proposed_at DESC LIMIT 1`, [d.id]);
  const r = await one(`INSERT INTO drone_photo_requests (drone_id, mission_id, thermal, note, requested_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, expires_at`,
    [d.id, mission?.id ?? null, b.thermal, b.note ?? null, req.user!.id]);
  await audit(req, 'drone.photo_request', 'drones', d.id, b);
  res.status(201).json({ ...r, remarque: 'Demande de prise de vue transmise à la passerelle du drone à sa prochaine interrogation (aucune commande de vol).' });
}));

telemetryRouter.get('/drones/:code/media', requirePerm('resources.read'), ah(async (req, res) => {
  const d = await droneByCode(req.params.code);
  const [media, requests] = await Promise.all([
    query(`SELECT id, request_id, mime, size_bytes, thermal, simulated, taken_at, received_at, ST_X(geom) lon, ST_Y(geom) lat, alt_m, heading_deg, mission_id
             FROM drone_media WHERE drone_id = $1 ORDER BY taken_at DESC LIMIT 60`, [d.id]),
    query(`SELECT r.id, r.thermal, r.status, r.requested_at, r.delivered_at, r.fulfilled_at, r.expires_at, u.full_name
             FROM drone_photo_requests r LEFT JOIN users u ON u.id = r.requested_by WHERE r.drone_id = $1 ORDER BY r.id DESC LIMIT 20`, [d.id]),
  ]);
  const f = frames.get(d.code);
  res.json({ media, demandes: requests, flux: f ? { derniere_image: f.ts, images: f.n, simule: f.simulated, age_s: Math.round((Date.now() - f.ts.getTime()) / 1000) } : null });
}));

telemetryRouter.get('/media/:id', requirePerm('resources.read'), ah(async (req, res) => {
  const m = await one(`SELECT path, mime, blob_id FROM drone_media WHERE id = $1`, [Number(req.params.id)]);
  if (!m) throw new HttpError(404, 'Image introuvable');
  await sendMedia(res, m);
}));

telemetryRouter.get('/drones/:code/frame', requirePerm('resources.read'), ah(async (req, res) => {
  const f = frames.get(req.params.code);
  if (!f) throw new HttpError(404, 'Aucun flux vidéo reçu pour ce drone');
  res.set({ 'Cache-Control': 'no-store', 'X-Frame-Time': f.ts.toISOString(), 'X-Simulated': String(f.simulated), 'X-Frame-Count': String(f.n) });
  res.type(f.mime).send(f.data);
}));

// ---------------------------------------------------------------- flotte et ordres de mission (poste de pilotage / simulateur)
/** Drones visibles par la clé : ses wilayas (wilaya_codes) et/ou ses codes (resources). */
function fleetFilter(req: Request, params: unknown[], alias = 'd') {
  const w: string[] = [];
  if (req.apiKey!.wilaya_codes?.length) { params.push(req.apiKey!.wilaya_codes); w.push(`${alias}.wilaya_code = ANY($${params.length}::int[])`); }
  if (req.apiKey!.resources?.length) { params.push(req.apiKey!.resources); w.push(`${alias}.code = ANY($${params.length}::text[])`); }
  return w.length ? w.join(' AND ') : 'TRUE';
}

/**
 * GET /api/telemetry/fleet : drones du territoire de la clé, contour du territoire, incendies actifs et alertes ouvertes
 * (pour situer les missions). Les données de démonstration sont marquées.
 */
machineRouter.get('/fleet', requireKey('drone_telemetry'), ah(async (req, res) => {
  const p: unknown[] = [];
  const cond = fleetFilter(req, p);
  const drones = await query(
    `SELECT d.code, d.modele, d.drone_type, d.organisme, d.status, d.battery_pct, d.endurance_min, d.max_range_km, d.cruise_speed_kmh,
            d.has_thermal_cam, d.has_visible_cam, d.wilaya_code, w.nom_fr wilaya, d.is_demo, d.last_telemetry_at, d.altitude_m,
            ST_X(d.home_geom) home_lon, ST_Y(d.home_geom) home_lat, ST_X(COALESCE(d.geom, d.home_geom)) lon, ST_Y(COALESCE(d.geom, d.home_geom)) lat
       FROM drones d LEFT JOIN wilayas w ON w.code = d.wilaya_code WHERE ${cond} ORDER BY d.code`, p);
  const terr = req.apiKey!.wilaya_codes?.length ? req.apiKey!.wilaya_codes : null;
  const zone = terr ? await one(`SELECT ST_AsGeoJSON(ST_SimplifyPreserveTopology(ST_Buffer(ST_Buffer(ST_Union(geom), 0.004), -0.004), 0.005), 5)::json g,
                                        json_build_array(ST_XMin(ST_Extent(bbox)), ST_YMin(ST_Extent(bbox)), ST_XMax(ST_Extent(bbox)), ST_YMax(ST_Extent(bbox))) b
                                   FROM wilaya_territories WHERE code = ANY($1::int[])`, [terr]) : null;
  const fires = await query(
    `SELECT f.code, f.status, f.is_demo, ST_X(f.ignition_geom) lon, ST_Y(f.ignition_geom) lat,
            ST_AsGeoJSON((SELECT geom FROM fire_perimeters WHERE fire_id = f.id ORDER BY observed_at DESC LIMIT 1), 5)::json perimetre
       FROM fires f WHERE f.status IN ('actif','maitrise') AND NOT f.is_historical AND ($1::int[] IS NULL OR f.wilaya_code = ANY($1))`, [terr]);
  const alerts = await query(
    `SELECT a.code, a.status, a.priority_level, a.is_demo, ST_X(a.geom) lon, ST_Y(a.geom) lat, a.location_uncertainty_m
       FROM alerts a WHERE a.status IN ('nouvelle','attente_verification','en_verification','confirmee') AND ($1::int[] IS NULL OR a.wilaya_code = ANY($1))
      ORDER BY a.priority_score DESC LIMIT 50`, [terr]);
  res.json({
    cle: req.apiKey!.nom,
    territoire: terr ? { wilayas: (await query(`SELECT code, nom_fr nom FROM wilayas WHERE code = ANY($1::int[]) ORDER BY code`, [terr])), contour: zone?.g ?? null, bbox: zone?.b ?? null } : null,
    drones, incendies: fires, alertes: alerts,
  });
}));

/** Cible d'une mission : centre de la zone, sinon alerte / dernier périmètre / éclosion. */
const MISSION_SELECT = `
  SELECT m.id, m.kind, m.status, m.executor_status, d.code drone_code, m.validated_at, m.started_at, m.closed_at, m.proposal, m.is_demo,
         m.titre, m.priorite, m.instructions, m.telepilote_nom, m.creneau_debut, m.creneau_fin,
         a.code alert_code, f.code fire_code,
         ST_X(c.pt) lon, ST_Y(c.pt) lat, ST_AsGeoJSON(m.zone, 6)::json zone,
         ST_AsGeoJSON((SELECT geom FROM fire_perimeters WHERE fire_id = m.fire_id ORDER BY observed_at DESC LIMIT 1), 6)::json perimetre
    FROM verification_missions m
    JOIN drones d ON m.resource_type = 'drone' AND d.id::text = m.resource_id
    LEFT JOIN alerts a ON a.id = m.alert_id LEFT JOIN fires f ON f.id = m.fire_id
    CROSS JOIN LATERAL (SELECT COALESCE(ST_PointOnSurface(m.zone), a.geom, f.ignition_geom) pt) c`;

/**
 * GET /api/telemetry/commands : ordres de mission des drones de la clé.
 * Seules les missions VALIDÉES par une personne habilitée (autorisations, météo, déconfliction confirmées) y figurent,
 * ainsi que celles closes ou annulées depuis moins de 30 min (pour interrompre un vol en cours).
 */
machineRouter.get('/commands', requireKey('drone_telemetry'), ah(async (req, res) => {
  const p: unknown[] = [];
  const cond = fleetFilter(req, p);
  const rows = await query(
    `${MISSION_SELECT}
      WHERE ${cond} AND (m.status IN ('validee','en_cours') OR (m.status IN ('terminee','annulee') AND m.closed_at > now() - interval '30 minutes'))
      ORDER BY m.validated_at`, p);
  res.json({
    ordres: rows.map((r) => {
      const suivi = r.proposal?.suivi ?? {};
      const actif = ['validee', 'en_cours'].includes(r.status);
      return {
        id: r.id, type: r.kind, drone: r.drone_code, statut: r.status, statut_execution: r.executor_status,
        action: !actif ? 'interrompre_et_rentrer' : r.kind === 'suivi_incendie' ? 'orbiter_et_photographier'
          : r.kind === 'reconnaissance' ? 'balayer_la_zone_et_photographier' : 'reconnaissance_et_photographier',
        cible: { lon: r.lon, lat: r.lat }, zone: r.zone, perimetre: r.perimetre,
        parametres: r.kind === 'suivi_incendie'
          ? { rayon_m: suivi.rayon_m ?? 600, altitude_m: suivi.altitude_m ?? 100, duree_min: suivi.duree_min ?? 30, intervalle_photo_s: suivi.intervalle_photo_s ?? 60 }
          : r.kind === 'reconnaissance'
            ? { altitude_m: 100, duree_min: r.proposal?.duree_sur_zone_min ?? 20, intervalle_photo_s: 30, ecart_passes_m: 250 }
            : { rayon_m: 400, altitude_m: 100, duree_min: 10, intervalle_photo_s: 30 },
        objet: r.titre ?? (r.kind === 'suivi_incendie' ? `Suivi de l'incendie ${r.fire_code}` : r.kind === 'reconnaissance' ? 'Reconnaissance de zone' : `Vérification de l'alerte ${r.alert_code}`),
        telepilote: r.telepilote_nom ?? null, priorite: r.priorite, consignes: r.instructions ?? null,
        creneau: r.creneau_debut || r.creneau_fin ? { debut: r.creneau_debut, fin: r.creneau_fin } : null,
        valide_le: r.validated_at, demo: r.is_demo,
      };
    }),
    rappel: 'Ordres validés par la plateforme. Un drone réel ne décolle que sur décision du télépilote, selon ses autorisations et procédures.',
  });
}));

/**
 * POST /api/telemetry/missions/:id/execution { statut, message? } : avancement déclaré par le poste de pilotage / simulateur.
 * « en_route » fait passer la mission à « en cours ». Le RÉSULTAT (feu confirmé ou non) reste saisi par un opérateur.
 */
const EXEC = ['recue', 'en_route', 'sur_zone', 'retour', 'terminee_drone', 'refusee'] as const;
machineRouter.post('/missions/:id/execution', requireKey('drone_telemetry'), ah(async (req, res) => {
  const b = parse(z.object({ statut: z.enum(EXEC), message: z.string().max(500).optional(), simulated: z.boolean().optional() }), req.body);
  const p: unknown[] = [req.params.id];
  const m = await one(`${MISSION_SELECT} WHERE m.id::text = $1 AND ${fleetFilter(req, p)}`, p);
  if (!m) throw new HttpError(404, 'Mission introuvable pour cette clé');
  await tx(async (c) => {
    await c.query(`UPDATE verification_missions SET executor_status = $2, executor_updated_at = now() WHERE id = $1`, [m.id, b.statut]);
    if (b.statut === 'en_route' && m.status === 'validee') {
      await c.query(`UPDATE verification_missions SET status = 'en_cours', started_at = now() WHERE id = $1`, [m.id]);
      await c.query(`UPDATE drones SET status = 'en_mission' WHERE code = $1`, [m.drone_code]);
      const a = await one(`SELECT a.id, a.status FROM verification_missions mm JOIN alerts a ON a.id = mm.alert_id WHERE mm.id = $1`, [m.id], c);
      if (a && ['nouvelle', 'attente_verification'].includes(a.status))
        await setAlertStatus(a.id, 'en_verification', null, `Drone ${m.drone_code} en route${b.simulated ? ' (SIMULATION)' : ''}`, c);
    }
    // « terminee_drone » : le drone a fini sa part (durée écoulée, retour) ; la mission reste ouverte : un opérateur
    // saisit le résultat de la vérification, ou clôt le suivi.
    await c.query(
      `INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES (NULL, 'mission.execution', 'mission', $1, $2)`,
      [m.id, JSON.stringify({ cle: req.apiKey!.nom, statut: b.statut, message: b.message ?? null, simulation: !!b.simulated })]);
  });
  emit('mission:upsert', { id: m.id });
  res.json({ ok: true });
}));
