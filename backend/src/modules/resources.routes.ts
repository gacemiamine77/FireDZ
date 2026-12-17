import { filterByTerritory, geomCond, isUuid, scopeOf, territoryParam, wilayaCond, decisionWilaya, assertVisible } from '../services/territory';
import { Router } from 'express';
import multer from 'multer';
import { parse as parseCsv } from 'csv-parse/sync';
import { z } from 'zod';
import { destinationPoint, hasPermission, lookoutLocationUncertaintyM, SOURCE_TYPES, STATION_TYPES, RESOURCE_STATUSES } from '@fdz/shared';
import { ah, HttpError, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { dataScope, wilayaOfPoint } from '../services/dataScope';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { getSetting } from '../services/settings';
import { qualityCheck } from '../services/weatherQc';
import { ingestObservation } from '../alerts/engine';

export const resourcesRouter = Router();
// Compétence territoriale : listes filtrées, et tout objet /:id doit être dans le territoire
resourcesRouter.use(filterByTerritory('wilaya_code'));
resourcesRouter.param('id', territoryParam((id, req) => {
  const t = ({ stations: 'weather_stations', lookouts: 'lookout_posts', cameras: 'cameras', drones: 'drones' } as Record<string, string>)[req.path.split('/')[1]];
  return t ? { sql: `SELECT wilaya_code w FROM ${t} WHERE id::text = $1`, params: [id] } : null;
}, 'Moyen'));
const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const lon = z.coerce.number().min(-180).max(180);
const lat = z.coerce.number().min(-90).max(90);
const PT = (a: number, b: number) => `ST_SetSRID(ST_MakePoint($${a},$${b}),4326)`;

/**
 * Création d'un moyen (station, poste de vigie, caméra) : un compte de wilaya ne crée que dans SA wilaya ;
 * un profil national partout. Renvoie la wilaya du point.
 */
async function assertPointInScope(req: any, lon: number, lat: number) {
  const scope = dataScope(req);
  const w = (await wilayaOfPoint(lon, lat)).code;
  if (!scope.national && w !== scope.wilaya) {
    throw new HttpError(403, w ? `Ce point est dans la wilaya ${w} : vous ne pouvez ajouter des moyens que dans votre wilaya (${scope.wilaya})`
      : 'Ce point est hors du territoire national (coordonnées à vérifier : longitude négative à l\'ouest de Greenwich)');
  }
  if (scope.national && !w) throw new HttpError(400, 'Ce point est hors du territoire national (coordonnées à vérifier : longitude négative à l\'ouest de Greenwich)');
  return w;
}

/** Modification d'un moyen existant : un compte de wilaya ne modifie que ceux de SA wilaya (les voisines restent visibles). */
async function assertOwn(req: any, table: string, id: string) {
  const scope = dataScope(req);
  if (scope.national) return;
  const r = await one(`SELECT wilaya_code FROM ${table} WHERE id::text = $1`, [id]);
  if (r && r.wilaya_code !== scope.wilaya) throw new HttpError(403, `Moyen de la wilaya ${r.wilaya_code} : sa modification revient à cette wilaya (consultation seulement)`);
}

/**
 * Localisation d'un point pendant la saisie : wilaya trouvée, et indices d'erreur fréquents
 * (longitude sans signe moins à l'ouest de Greenwich, latitude et longitude inversées, nom qui évoque une autre wilaya).
 */
const norm = (x: string) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
resourcesRouter.get(
  '/localiser',
  requirePerm('resources.read'),
  ah(async (req, res) => {
    const q = parse(z.object({ lon: z.coerce.number().min(-180).max(180), lat: z.coerce.number().min(-90).max(90), nom: z.string().max(200).optional() }), req.query);
    const name = async (code: number | null) => (code ? (await one(`SELECT nom_fr FROM wilayas WHERE code = $1`, [code]))?.nom_fr ?? null : null);
    const here = await wilayaOfPoint(q.lon, q.lat);
    const out: any = { wilaya_code: here.code, wilaya: await name(here.code), approximatif: here.approx, hors_territoire: here.code == null, avertissements: [] as string[] };
    // la wilaya évoquée par le nom (ex. « Sidi Bel Abbès » dans « Station de Sidi Bel Abbès »)
    let named: { code: number; nom_fr: string } | null = null;
    if (q.nom) {
      const n = ` ${norm(q.nom)} `;
      const all = await query(`SELECT code, nom_fr FROM wilayas ORDER BY length(nom_fr) DESC`);
      named = all.find((w) => n.includes(` ${norm(w.nom_fr)} `)) ?? null;
    }
    const flip = q.lon > 0 ? await wilayaOfPoint(-q.lon, q.lat) : null;
    const swap = await wilayaOfPoint(q.lat, q.lon);
    if (out.hors_territoire) {
      out.avertissements.push(swap.code ? `Point hors d'Algérie ; latitude et longitude inversées ? (inversées, le point serait dans la wilaya ${await name(swap.code)})` : 'Point hors d\'Algérie : vérifier les coordonnées');
      if (flip?.code) out.avertissements.push(`Avec une longitude NÉGATIVE (${-q.lon}), le point serait dans la wilaya ${await name(flip.code)}.`);
    } else if (named && named.code !== here.code) {
      out.avertissements.push(`Le nom évoque ${named.nom_fr}, mais ce point est dans la wilaya ${out.wilaya}.`);
      if (flip?.code === named.code) out.avertissements.push(`Longitude sans signe moins ? Les wilayas à l'ouest de Greenwich (${named.nom_fr} en fait partie) ont une longitude NÉGATIVE : ${-q.lon} placerait le point dans la wilaya ${named.nom_fr}.`);
    }
    out.wilaya_du_nom = named?.nom_fr ?? null;
    res.json(out);
  }),
);

// ======================= Stations météorologiques =======================
resourcesRouter.get(
  '/stations',
  requirePerm('resources.read'),
  ah(async (_req, res) => {
    const rows = await query(
      `SELECT s.id, s.code, s.nom, s.organisme, s.type, s.wilaya_code, w.nom_fr wilaya, s.commune, s.altitude_m, s.status, s.wmo_id,
              s.last_seen_at, s.acquisition_mode, s.is_demo, ST_X(s.geom) lon, ST_Y(s.geom) lat,
              row_to_json(o) AS last_obs
         FROM weather_stations s LEFT JOIN wilayas w ON w.code = s.wilaya_code
         LEFT JOIN LATERAL (SELECT observed_at, temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg, gust_kmh,
                                   precip_mm, quality_flag FROM weather_observations
                             WHERE station_id = s.id ORDER BY observed_at DESC LIMIT 1) o ON true
        ORDER BY s.type, s.code`,
    );
    res.json(rows);
  }),
);

const stationSchema = z.object({
  code: z.string().min(2).max(40), nom: z.string().min(2).max(200), organisme: z.string().min(2).max(200),
  type: z.enum(STATION_TYPES), lon, lat, commune: z.string().max(200).optional(), altitude_m: z.coerce.number().optional(),
  wmo_id: z.string().regex(/^\d{5}$/, 'numéro OMM : 5 chiffres').optional().or(z.literal('').transform(() => undefined)),
  acquisition_mode: z.enum(['api', 'csv', 'excel', 'service_web', 'iot', 'saisie_manuelle', 'import_fichier']).default('saisie_manuelle'),
});

resourcesRouter.post(
  '/stations',
  requirePerm('resources.manage'),
  ah(async (req, res) => {
    const b = parse(stationSchema, req.body);
    await assertPointInScope(req, b.lon, b.lat);
    const r = await one(
      `INSERT INTO weather_stations (code, nom, organisme, type, geom, wilaya_code, commune, altitude_m, acquisition_mode, wmo_id)
       VALUES ($1,$2,$3,$4,${PT(5, 6)},(SELECT code FROM fn_wilaya_for_point(${PT(5, 6)})),$7,$8,$9,$10) RETURNING id`,
      [b.code, b.nom, b.organisme, b.type, b.lon, b.lat, b.commune ?? null, b.altitude_m ?? null, b.acquisition_mode, b.wmo_id ?? null],
    );
    await query(`INSERT INTO station_positions (station_id, geom, moved_by, comment) VALUES ($1, ${PT(2, 3)}, $4, 'Position initiale')`, [r!.id, b.lon, b.lat, req.user!.id]);
    await audit(req, 'station.create', 'station', r!.id, b);
    res.status(201).json(r);
  }),
);

resourcesRouter.patch(
  '/stations/:id/omm',
  requirePerm('resources.manage'),
  ah(async (req, res) => {
    const { wmo_id } = parse(z.object({ wmo_id: z.string().regex(/^\d{5}$/, 'numéro OMM : 5 chiffres').nullable() }), req.body);
    await assertOwn(req, 'weather_stations', req.params.id);
    await query('UPDATE weather_stations SET wmo_id = $2 WHERE id = $1', [req.params.id, wmo_id]).catch((e) => {
      if (e.code === '23505') throw new HttpError(409, `Le numéro OMM ${wmo_id} est déjà attribué à une autre station`);
      throw e;
    });
    await audit(req, 'station.wmo', 'station', req.params.id, { wmo_id });
    res.json({ ok: true });
  }),
);

resourcesRouter.patch(
  '/stations/:id/status',
  requirePerm('resources.manage'),
  ah(async (req, res) => {
    const { status } = parse(z.object({ status: z.enum(RESOURCE_STATUSES) }), req.body);
    await assertOwn(req, 'weather_stations', req.params.id);
    await query('UPDATE weather_stations SET status = $2 WHERE id = $1', [req.params.id, status]);
    await audit(req, 'station.status', 'station', req.params.id, { status });
    res.json({ ok: true });
  }),
);

/** Déplacement d'une station mobile : l'historique des positions est conservé. */
resourcesRouter.post(
  '/stations/:id/move',
  requirePerm('resources.manage'),
  ah(async (req, res) => {
    const b = parse(z.object({ lon, lat, comment: z.string().max(500).optional() }), req.body);
    await assertOwn(req, 'weather_stations', req.params.id);
    await assertPointInScope(req, b.lon, b.lat); // une station mobile ne quitte pas la wilaya de son gestionnaire
    await tx(async (c) => {
      const s = await one('SELECT type FROM weather_stations WHERE id = $1 FOR UPDATE', [req.params.id], c);
      if (!s) throw new HttpError(404, 'Station introuvable');
      if (s.type !== 'mobile') throw new HttpError(409, 'Seules les stations mobiles peuvent être déplacées');
      await c.query('UPDATE station_positions SET valid_to = now() WHERE station_id = $1 AND valid_to IS NULL', [req.params.id]);
      await c.query(`INSERT INTO station_positions (station_id, geom, moved_by, comment) VALUES ($1, ${PT(2, 3)}, $4, $5)`,
        [req.params.id, b.lon, b.lat, req.user!.id, b.comment ?? null]);
      await c.query(`UPDATE weather_stations SET geom = ${PT(2, 3)}, wilaya_code = (SELECT code FROM fn_wilaya_for_point(${PT(2, 3)})) WHERE id = $1`,
        [req.params.id, b.lon, b.lat]);
      await audit(req, 'station.move', 'station', req.params.id, b, c);
    });
    emit('resource:update', { type: 'station', id: req.params.id });
    res.json({ ok: true });
  }),
);

resourcesRouter.get(
  '/stations/:id/positions',
  requirePerm('resources.read'),
  ah(async (req, res) => {
    res.json(await query(
      `SELECT p.valid_from, p.valid_to, ST_X(p.geom) lon, ST_Y(p.geom) lat, p.comment, u.full_name moved_by
         FROM station_positions p LEFT JOIN users u ON u.id = p.moved_by WHERE station_id = $1 ORDER BY valid_from DESC`, [req.params.id]));
  }),
);

resourcesRouter.get(
  '/stations/:id/observations',
  requirePerm('resources.read'),
  ah(async (req, res) => {
    const hours = Math.min(24 * 30, Number(req.query.hours ?? 48));
    res.json(await query(
      `SELECT * FROM weather_observations WHERE station_id = $1 AND observed_at > now() - make_interval(hours => $2)
        ORDER BY observed_at`, [req.params.id, hours]));
  }),
);

export const weatherValues = z.object({
  temperature_c: z.coerce.number().nullable().optional(), humidity_pct: z.coerce.number().nullable().optional(),
  wind_speed_kmh: z.coerce.number().nullable().optional(), wind_dir_deg: z.coerce.number().nullable().optional(),
  gust_kmh: z.coerce.number().nullable().optional(), precip_mm: z.coerce.number().nullable().optional(),
  pressure_hpa: z.coerce.number().nullable().optional(), solar_rad_wm2: z.coerce.number().nullable().optional(),
  soil_moisture_pct: z.coerce.number().nullable().optional(),
});

export async function insertWeather(stationId: string, observedAt: Date, values: any, source: string, isDemo = false) {
  const bounds = await getSetting('weather_qc');
  const qc = qualityCheck(values, bounds);
  const v = qc.cleaned as any;
  const r = await one(
    `INSERT INTO weather_observations (station_id, observed_at, processed_at, temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg,
        gust_kmh, precip_mm, pressure_hpa, solar_rad_wm2, soil_moisture_pct, quality_flag, quality_notes, source, is_demo)
     VALUES ($1,$2,now(),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (station_id, observed_at) DO NOTHING RETURNING id, quality_flag`,
    [stationId, observedAt, v.temperature_c ?? null, v.humidity_pct ?? null, v.wind_speed_kmh ?? null, v.wind_dir_deg ?? null,
     v.gust_kmh ?? null, v.precip_mm ?? null, v.pressure_hpa ?? null, v.solar_rad_wm2 ?? null, v.soil_moisture_pct ?? null,
     qc.flag, JSON.stringify(qc.notes), source, isDemo],
  );
  if (r && qc.flag !== 'rejete') {
    // relance éventuelle de la propagation des feux actifs proches (changement de vent)
    await import('../services/propagationAuto').then((m) => m.onWeatherObservation(stationId, observedAt, v)).catch((e) => console.warn('propagation (vent)', e.message));
  }
  if (r) await query(
    `UPDATE weather_stations SET last_seen_at = GREATEST(COALESCE(last_seen_at, $2), $2),
        status = CASE WHEN status = 'hors_ligne' THEN 'operationnel' ELSE status END WHERE id = $1`, [stationId, observedAt]);
  return { inserted: !!r, flag: qc.flag, notes: qc.notes };
}

resourcesRouter.post(
  '/stations/:id/observations',
  requirePerm('observations.create'),
  ah(async (req, res) => {
    const b = parse(weatherValues.extend({ observed_at: z.coerce.date() }), req.body);
    const { observed_at, ...vals } = b;
    const r = await insertWeather(req.params.id, observed_at, vals, 'saisie_manuelle');
    if (!r.inserted) throw new HttpError(409, 'Une observation existe déjà pour cette station à cette date');
    await audit(req, 'weather.manual', 'station', req.params.id, { observed_at, flag: r.flag });
    res.status(201).json(r);
  }),
);

/**
 * Import CSV : colonnes station_code, observed_at (ISO 8601), temperature_c, humidity_pct, wind_speed_kmh,
 * wind_dir_deg, gust_kmh, precip_mm, pressure_hpa, solar_rad_wm2, soil_moisture_pct. Séparateur , ou ;
 * Import idempotent (clé station + date d'observation).
 */
resourcesRouter.post(
  '/stations/import-csv',
  requirePerm('imports.run'),
  memUpload.single('file'),
  ah(async (req, res) => {
    if (!req.file) throw new HttpError(400, 'Fichier CSV manquant (champ "file")');
    const text = req.file.buffer.toString('utf8');
    const delimiter = text.split('\n')[0].includes(';') ? ';' : ',';
    const records: any[] = parseCsv(text, { columns: true, skip_empty_lines: true, trim: true, delimiter });
    const stations = new Map((await query('SELECT id, code FROM weather_stations')).map((s) => [s.code, s.id]));
    const report = { lignes: records.length, inserees: 0, doublons: 0, suspectes: 0, rejetees: 0, erreurs: [] as string[] };
    for (const [i, rec] of records.entries()) {
      const sid = stations.get(rec.station_code);
      const d = new Date(rec.observed_at);
      if (!sid) { report.erreurs.push(`Ligne ${i + 2} : station inconnue ${rec.station_code}`); continue; }
      if (Number.isNaN(d.getTime())) { report.erreurs.push(`Ligne ${i + 2} : date invalide`); continue; }
      const vals: any = {};
      for (const k of Object.keys(weatherValues.shape)) {
        const raw = rec[k];
        vals[k] = raw === undefined || raw === '' ? null : Number(String(raw).replace(',', '.'));
      }
      const r = await insertWeather(sid, d, vals, 'csv');
      if (!r.inserted) report.doublons++;
      else { report.inserees++; if (r.flag === 'suspect') report.suspectes++; if (r.flag === 'rejete') report.rejetees++; }
    }
    await audit(req, 'weather.import_csv', 'station', null, { ...report, erreurs: report.erreurs.length });
    res.json(report);
  }),
);

// ======================= Postes de vigie =======================
resourcesRouter.get(
  '/lookouts',
  requirePerm('resources.read'),
  ah(async (_req, res) => {
    res.json(await query(
      `SELECT l.id, l.code, l.nom, l.wilaya_code, w.nom_fr wilaya, l.commune, l.altitude_m, l.visibility_radius_km, l.organisme,
              l.personnel, l.status, l.comm_means, l.is_demo, ST_X(l.geom) lon, ST_Y(l.geom) lat,
              (SELECT MAX(observed_at) FROM lookout_observations o WHERE o.lookout_id = l.id) last_observation
         FROM lookout_posts l LEFT JOIN wilayas w ON w.code = l.wilaya_code ORDER BY l.code`));
  }),
);

resourcesRouter.post(
  '/lookouts',
  requirePerm('resources.manage'),
  ah(async (req, res) => {
    const b = parse(z.object({
      code: z.string().min(2), nom: z.string().min(2), lon, lat, altitude_m: z.coerce.number().optional(),
      visibility_radius_km: z.coerce.number().positive().default(15), organisme: z.string().min(2),
      personnel: z.string().optional(), comm_means: z.string().optional(), commune: z.string().optional(),
    }), req.body);
    await assertPointInScope(req, b.lon, b.lat);
    if (await one('SELECT 1 FROM lookout_posts WHERE code = $1', [b.code])) throw new HttpError(409, `Le code « ${b.code} » existe déjà`);
    const r = await one(
      `INSERT INTO lookout_posts (code, nom, geom, wilaya_code, altitude_m, visibility_radius_km, organisme, personnel, comm_means, commune)
       VALUES ($1,$2,${PT(3, 4)},(SELECT code FROM fn_wilaya_for_point(${PT(3, 4)})),$5,$6,$7,$8,$9,$10) RETURNING id`,
      [b.code, b.nom, b.lon, b.lat, b.altitude_m ?? null, b.visibility_radius_km, b.organisme, b.personnel ?? null, b.comm_means ?? null, b.commune ?? null],
    );
    await audit(req, 'lookout.create', 'lookout', r!.id, b);
    res.status(201).json(r);
  }),
);

/** Observation de vigie : la position du phénomène est estimée par azimut + distance. */
resourcesRouter.post(
  '/lookouts/:id/observations',
  requirePerm('observations.create'),
  ah(async (req, res) => {
    const b = parse(z.object({
      observed_at: z.coerce.date().default(() => new Date()),
      smoke: z.boolean().default(false), flames: z.boolean().default(false),
      azimuth_deg: z.coerce.number().min(0).lt(360), distance_km: z.coerce.number().positive().max(60),
      visibility: z.enum(['bonne', 'moyenne', 'mauvaise']).optional(), description: z.string().max(2000).optional(),
    }).refine((x) => x.smoke || x.flames, 'Indiquer fumée et/ou flammes'), req.body);
    const post = await one('SELECT id, code, nom, ST_X(geom) lon, ST_Y(geom) lat, is_demo FROM lookout_posts WHERE id = $1', [req.params.id]);
    if (!post) throw new HttpError(404, 'Poste de vigie introuvable');
    const p = destinationPoint({ lon: post.lon, lat: post.lat }, b.azimuth_deg, b.distance_km * 1000);
    const unc = lookoutLocationUncertaintyM(b.distance_km * 1000) * (b.visibility === 'mauvaise' ? 1.5 : 1);
    const result = await ingestObservation({
      sourceType: 'vigie', sourceRef: post.id, observedAt: b.observed_at, lon: p.lon, lat: p.lat, uncertaintyM: unc,
      confidence: b.flames ? 0.95 : 0.8,
      description: `${post.nom} : ${[b.smoke && 'fumée', b.flames && 'flammes'].filter(Boolean).join(' et ')} à ${b.azimuth_deg}°, ~${b.distance_km} km`,
      payload: { ...b, lookout_code: post.code }, createdBy: req.user!.id, isDemo: post.is_demo,
    });
    await query(
      `INSERT INTO lookout_observations (lookout_id, observed_at, smoke, flames, azimuth_deg, distance_km, visibility, description, geom, created_by, alert_id, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,${PT(9, 10)},$11,$12,$13)`,
      [post.id, b.observed_at, b.smoke, b.flames, b.azimuth_deg, b.distance_km, b.visibility ?? null, b.description ?? null, p.lon, p.lat, req.user!.id, result.alertId, post.is_demo],
    );
    await audit(req, 'lookout.observation', 'alert', result.alertId, { lookout: post.code, ...b });
    res.status(201).json({ ...result, estimatedPosition: p, uncertaintyM: unc });
  }),
);

// ======================= Caméras =======================
resourcesRouter.get(
  '/cameras',
  requirePerm('resources.read'),
  ah(async (_req, res) => {
    // L'URL du flux n'est jamais renvoyée par la liste (accès restreint).
    res.json(await query(
      `SELECT c.id, c.code, c.nom, c.camera_type, c.azimuth_deg, c.fov_deg, c.range_km, c.resolution, c.stream_protocol,
              c.stream_available, c.status, c.organisme, c.wilaya_code, w.nom_fr wilaya, c.is_demo, ST_X(c.geom) lon, ST_Y(c.geom) lat
         FROM cameras c LEFT JOIN wilayas w ON w.code = c.wilaya_code ORDER BY c.code`));
  }),
);

/** Création d'une caméra (métadonnées ; l'adresse du flux est conservée mais jamais renvoyée par les listes). */
resourcesRouter.post(
  '/cameras',
  requirePerm('resources.manage'),
  ah(async (req, res) => {
    const b = parse(z.object({
      code: z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9_.-]+$/, 'Code : lettres, chiffres, tiret, point ou souligné uniquement'),
      nom: z.string().min(2).max(200), camera_type: z.enum(['visible', 'thermique', 'bispectrale']), lon, lat,
      azimuth_deg: z.coerce.number().min(0).max(360).default(0), fov_deg: z.coerce.number().min(1).max(360).default(60),
      range_km: z.coerce.number().positive().max(100).default(10), resolution: z.string().max(60).optional(),
      stream_protocol: z.enum(['rtsp', 'onvif', 'http_snapshot', 'autre']).optional(), stream_url: z.string().max(500).optional(),
      organisme: z.string().min(2).max(200),
    }), req.body);
    const w = await assertPointInScope(req, b.lon, b.lat);
    if (await one('SELECT 1 FROM cameras WHERE code = $1', [b.code])) throw new HttpError(409, `Le code « ${b.code} » existe déjà`);
    const r = await one(
      `INSERT INTO cameras (code, nom, camera_type, geom, azimuth_deg, fov_deg, range_km, resolution, stream_protocol, stream_url, organisme, wilaya_code)
       VALUES ($1,$2,$3,${PT(4, 5)},$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [b.code, b.nom, b.camera_type, b.lon, b.lat, b.azimuth_deg, b.fov_deg, b.range_km, b.resolution ?? null, b.stream_protocol ?? null,
       b.stream_url || null, b.organisme, w]);
    const { stream_url: _hidden, ...logged } = b;
    await audit(req, 'camera.create', 'camera', r!.id, { ...logged, flux_renseigne: !!b.stream_url });
    emit('resource:update', { type: 'camera', id: r!.id });
    res.status(201).json(r);
  }),
);

/** État d'un poste de vigie ou d'une caméra (opérationnel, maintenance, hors service…). */
resourcesRouter.patch(
  '/:kind(lookouts|cameras)/:id/status',
  requirePerm('resources.manage'),
  ah(async (req, res) => {
    const { status } = parse(z.object({ status: z.enum(RESOURCE_STATUSES) }), req.body);
    const table = req.params.kind === 'lookouts' ? 'lookout_posts' : 'cameras';
    await assertOwn(req, table, req.params.id);
    const r = await one(`UPDATE ${table} SET status = $2 WHERE id = $1 RETURNING id`, [req.params.id, status]);
    if (!r) throw new HttpError(404, 'Moyen introuvable');
    await audit(req, `${req.params.kind === 'lookouts' ? 'lookout' : 'camera'}.status`, req.params.kind, req.params.id, { status });
    emit('resource:update', { type: req.params.kind, id: req.params.id });
    res.json({ ok: true });
  }),
);

resourcesRouter.post(
  '/cameras/:id/detections',
  requirePerm('observations.create'),
  ah(async (req, res) => {
    const b = parse(z.object({
      observed_at: z.coerce.date().default(() => new Date()),
      detection_type: z.enum(['fumee', 'flamme', 'anomalie_thermique']),
      azimuth_deg: z.coerce.number().min(0).lt(360), distance_km: z.coerce.number().positive().max(50),
      confidence: z.coerce.number().min(0).max(1).default(0.8), method: z.enum(['operateur', 'ia']).default('operateur'),
    }), req.body);
    const cam = await one('SELECT id, code, nom, camera_type, range_km, ST_X(geom) lon, ST_Y(geom) lat, is_demo FROM cameras WHERE id = $1', [req.params.id]);
    if (!cam) throw new HttpError(404, 'Caméra introuvable');
    if (b.distance_km > cam.range_km * 1.2) throw new HttpError(400, `Distance supérieure à la portée de la caméra (${cam.range_km} km)`);
    const p = destinationPoint({ lon: cam.lon, lat: cam.lat }, b.azimuth_deg, b.distance_km * 1000);
    const src = b.method === 'ia' ? 'ia' : cam.camera_type === 'visible' ? 'camera_visible' : 'camera_thermique';
    const result = await ingestObservation({
      sourceType: src as any, sourceRef: cam.id, observedAt: b.observed_at, lon: p.lon, lat: p.lat,
      uncertaintyM: lookoutLocationUncertaintyM(b.distance_km * 1000, 1, 0.2), confidence: b.confidence,
      description: `${cam.nom} : ${b.detection_type.replace('_', ' ')} (${b.method})`, payload: { ...b, camera_code: cam.code },
      createdBy: req.user!.id, isDemo: cam.is_demo,
    });
    await query(
      `INSERT INTO camera_detections (camera_id, observed_at, detection_type, azimuth_deg, distance_km, confidence, method, geom, alert_id, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,${PT(8, 9)},$10,$11)`,
      [cam.id, b.observed_at, b.detection_type, b.azimuth_deg, b.distance_km, b.confidence, b.method, p.lon, p.lat, result.alertId, cam.is_demo],
    );
    res.status(201).json(result);
  }),
);

// ======================= Drones =======================
resourcesRouter.get(
  '/drones',
  requirePerm('resources.read'),
  ah(async (_req, res) => {
    res.json(await query(
      `SELECT d.id, d.code, d.organisme, d.drone_type, d.modele, d.endurance_min, d.max_range_km, d.cruise_speed_kmh,
              d.has_visible_cam, d.has_thermal_cam, d.payload, d.battery_pct, d.status, d.operator_name, d.wilaya_code,
              w.nom_fr wilaya, d.is_demo, ST_X(d.geom) lon, ST_Y(d.geom) lat, ST_X(d.home_geom) home_lon, ST_Y(d.home_geom) home_lat,
              d.last_telemetry_at, d.altitude_m, d.last_telemetry_simulated,
              (SELECT count(*)::int FROM drone_media m WHERE m.drone_id = d.id) AS photos,
              (SELECT count(*)::int FROM drone_tracks t WHERE t.drone_id = d.id AND t.ts > now() - interval '24 hours') AS points_24h
         FROM drones d LEFT JOIN wilayas w ON w.code = d.wilaya_code ORDER BY d.code`));
  }),
);

/** Création d'un drone (inventaire). Position initiale = base. */
resourcesRouter.post(
  '/drones',
  requirePerm('drones.manage'),
  ah(async (req, res) => {
    const b = parse(z.object({
      code: z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9_.-]+$/, 'Code : lettres, chiffres, tiret, point ou souligné uniquement'),
      organisme: z.string().min(2).max(200), drone_type: z.enum(['multirotor', 'voilure_fixe', 'vtol']), modele: z.string().max(200).optional(),
      endurance_min: z.coerce.number().int().min(5).max(1440), max_range_km: z.coerce.number().min(0.5).max(500),
      cruise_speed_kmh: z.coerce.number().min(5).max(300).default(50),
      has_visible_cam: z.boolean().default(true), has_thermal_cam: z.boolean().default(false),
      lon, lat, operator_name: z.string().max(200).optional(),
    }), req.body);
    if (await one('SELECT 1 FROM drones WHERE code = $1', [b.code])) throw new HttpError(409, `Le code « ${b.code} » existe déjà`);
    const r = await one(
      `INSERT INTO drones (code, organisme, drone_type, modele, endurance_min, max_range_km, cruise_speed_kmh, has_visible_cam, has_thermal_cam,
                           geom, home_geom, operator_name, wilaya_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, ${PT(10, 11)}, ${PT(10, 11)}, $12, (SELECT code FROM fn_wilaya_for_point(${PT(10, 11)}))) RETURNING id`,
      [b.code, b.organisme, b.drone_type, b.modele ?? null, b.endurance_min, b.max_range_km, b.cruise_speed_kmh, b.has_visible_cam, b.has_thermal_cam,
       b.lon, b.lat, b.operator_name ?? null]);
    await audit(req, 'drone.create', 'drone', r.id, b);
    emit('resource:update', { type: 'drone', id: r.id });
    res.status(201).json({ id: r.id });
  }),
);

resourcesRouter.patch(
  '/drones/:id',
  requirePerm('drones.manage'),
  ah(async (req, res) => {
    const b = parse(z.object({
      status: z.enum(RESOURCE_STATUSES).optional(), battery_pct: z.coerce.number().min(0).max(100).optional(),
      lon: lon.optional(), lat: lat.optional(), operator_name: z.string().max(200).optional(),
    }), req.body);
    await query(
      `UPDATE drones SET status = COALESCE($2, status), battery_pct = COALESCE($3, battery_pct),
          geom = CASE WHEN $4::float8 IS NULL THEN geom ELSE ${PT(4, 5)} END, operator_name = COALESCE($6, operator_name)
        WHERE id = $1`,
      [req.params.id, b.status ?? null, b.battery_pct ?? null, b.lon ?? null, b.lat ?? null, b.operator_name ?? null],
    );
    await audit(req, 'drone.update', 'drone', req.params.id, b);
    emit('resource:update', { type: 'drone', id: req.params.id });
    res.json({ ok: true });
  }),
);

// ======================= Modification des attributs d'un moyen =======================
/**
 * PUT /api/resources/:kind/:id – stations, postes de vigie, caméras, drones. Seuls les champs envoyés changent.
 * Un compte de wilaya ne modifie que les moyens de SA wilaya et ne peut pas les déplacer hors de celle-ci ;
 * un déplacement recalcule la wilaya (et, pour une station, est inscrit dans l'historique des positions).
 */
const txt = (min = 1, max = 200) => z.string().trim().min(min).max(max);
const optNum = (a: number, b: number) => z.union([z.coerce.number().min(a).max(b), z.literal('').transform(() => null), z.null()]).optional();
const optTxt = (max = 200) => z.union([z.string().trim().max(max), z.null()]).optional().transform((v) => (v === '' ? null : v));
const CODE = z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9_.-]+$/, 'Code : lettres, chiffres, tiret, point ou souligné uniquement');
const EDIT: Record<string, { table: string; perm: 'resources.manage' | 'drones.manage'; geom: string; label: string; schema: z.ZodObject<any> }> = {
  stations: { table: 'weather_stations', perm: 'resources.manage', geom: 'geom', label: 'station', schema: z.object({
    code: CODE.optional(), nom: txt(2).optional(), organisme: txt(2).optional(), type: z.enum(STATION_TYPES).optional(),
    altitude_m: optNum(-500, 5000), commune: optTxt(), acquisition_mode: z.enum(['api', 'csv', 'excel', 'service_web', 'iot', 'saisie_manuelle', 'import_fichier']).optional(),
    wmo_id: z.union([z.string().regex(/^\d{5}$/, 'numéro OMM : 5 chiffres'), z.literal('').transform(() => null), z.null()]).optional() }) },
  lookouts: { table: 'lookout_posts', perm: 'resources.manage', geom: 'geom', label: 'poste de vigie', schema: z.object({
    code: CODE.optional(), nom: txt(2).optional(), organisme: txt(2).optional(), altitude_m: optNum(-500, 5000),
    visibility_radius_km: z.coerce.number().positive().max(100).optional(), personnel: optTxt(), comm_means: optTxt(), commune: optTxt() }) },
  cameras: { table: 'cameras', perm: 'resources.manage', geom: 'geom', label: 'caméra', schema: z.object({
    code: CODE.optional(), nom: txt(2).optional(), organisme: txt(2).optional(), camera_type: z.enum(['visible', 'thermique', 'bispectrale']).optional(),
    azimuth_deg: z.coerce.number().min(0).max(360).optional(), fov_deg: z.coerce.number().min(1).max(360).optional(),
    range_km: z.coerce.number().positive().max(100).optional(), resolution: optTxt(60),
    stream_protocol: z.union([z.enum(['rtsp', 'onvif', 'http_snapshot', 'autre']), z.literal('').transform(() => null), z.null()]).optional(),
    stream_url: z.string().max(500).optional(), effacer_flux: z.boolean().optional() }) },
  drones: { table: 'drones', perm: 'drones.manage', geom: 'home_geom', label: 'drone', schema: z.object({
    organisme: txt(2).optional(), drone_type: z.enum(['multirotor', 'voilure_fixe', 'vtol']).optional(), modele: optTxt(),
    endurance_min: z.coerce.number().int().min(5).max(1440).optional(), max_range_km: z.coerce.number().min(0.5).max(500).optional(),
    cruise_speed_kmh: z.coerce.number().min(5).max(300).optional(), has_visible_cam: z.boolean().optional(), has_thermal_cam: z.boolean().optional(),
    operator_name: optTxt() }) },
};

/** Compte de wilaya (gestion des données limitée à sa wilaya) ? */
function wilayaAccount(req: any): number | null {
  const u = req.user!;
  return hasPermission(u.role, 'referentiels.wilaya') && !hasPermission(u.role, 'referentiels.manage') ? (u.wilayaCode ?? -1) : null;
}

resourcesRouter.put(
  '/:kind(stations|lookouts|cameras|drones)/:id',
  ah(async (req, res, next) => {
    const spec = EDIT[req.params.kind];
    return requirePerm(spec.perm)(req, res, async (err?: any) => {
      if (err) return next(err);
      try {
        const b: any = spec.schema.extend({ lon: lon.optional(), lat: lat.optional() }).parse(req.body);
        const cur = await one(`SELECT *, ST_X(${spec.geom}) _lon, ST_Y(${spec.geom}) _lat FROM ${spec.table} WHERE id::text = $1`, [req.params.id]);
        if (!cur) throw new HttpError(404, `${spec.label} introuvable`);
        const own = wilayaAccount(req);
        if (own != null && cur.wilaya_code !== own) throw new HttpError(403, `Ce ${spec.label} est rattaché à la wilaya ${cur.wilaya_code} : sa modification revient à cette wilaya`);
        const sets: string[] = [], vals: unknown[] = [req.params.id], avant: Record<string, unknown> = {}, apres: Record<string, unknown> = {};
        const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); avant[col] = cur[col]; apres[col] = v; };
        for (const [k, v] of Object.entries(b)) {
          if (['lon', 'lat', 'stream_url', 'effacer_flux'].includes(k) || v === undefined) continue;
          if (String(cur[k] ?? '') === String(v ?? '')) continue;
          if (k === 'code' && (await one(`SELECT 1 FROM ${spec.table} WHERE code = $1 AND id::text <> $2`, [v, req.params.id]))) throw new HttpError(409, `Le code « ${v} » existe déjà`);
          if (k === 'wmo_id' && v && (await one(`SELECT 1 FROM weather_stations WHERE wmo_id = $1 AND id::text <> $2`, [v, req.params.id]))) throw new HttpError(409, `Le numéro OMM ${v} est déjà attribué à une autre station`);
          set(k, v);
        }
        if (spec.table === 'cameras') {
          if (b.effacer_flux) { sets.push('stream_url = NULL', 'stream_available = false'); apres.flux = 'effacé'; }
          else if (b.stream_url && b.stream_url.trim()) { vals.push(b.stream_url.trim()); sets.push(`stream_url = $${vals.length}`); apres.flux = 'modifié'; }
        }
        let moved = false;
        if (b.lon !== undefined && b.lat !== undefined && (Math.abs(b.lon - cur._lon) > 1e-7 || Math.abs(b.lat - cur._lat) > 1e-7)) {
          const w = (await wilayaOfPoint(b.lon, b.lat)).code;
          if (!w) throw new HttpError(400, 'Ce point est hors du territoire national (coordonnées à vérifier : longitude négative à l\'ouest de Greenwich)');
          if (own != null && w !== own) throw new HttpError(403, `Ce point est dans la wilaya ${w} : un moyen de votre wilaya (${own}) ne peut pas y être placé`);
          vals.push(b.lon, b.lat);
          sets.push(`${spec.geom} = ST_SetSRID(ST_MakePoint($${vals.length - 1}, $${vals.length}), 4326)`);
          if (spec.table === 'drones') sets.push(`geom = CASE WHEN status IN ('disponible','operationnel','maintenance','hors_service') THEN ST_SetSRID(ST_MakePoint($${vals.length - 1}, $${vals.length}), 4326) ELSE geom END`);
          vals.push(w); sets.push(`wilaya_code = $${vals.length}`);
          avant.position = [cur._lon, cur._lat]; apres.position = [b.lon, b.lat]; avant.wilaya_code = cur.wilaya_code; apres.wilaya_code = w;
          moved = true;
        }
        if (!sets.length) return res.json({ ok: true, inchange: true });
        await tx(async (c) => {
          await c.query(`UPDATE ${spec.table} SET ${sets.join(', ')} WHERE id::text = $1`, vals);
          if (moved && spec.table === 'weather_stations') {
            await c.query(`INSERT INTO station_positions (station_id, geom, moved_by, comment) VALUES ($1, ST_SetSRID(ST_MakePoint($2,$3),4326), $4, 'Correction des coordonnées (modification)')`,
              [req.params.id, b.lon, b.lat, req.user!.id]);
          }
        });
        await audit(req, `${req.params.kind.replace(/s$/, '')}.edit`, req.params.kind, req.params.id, { avant, apres });
        emit('resource:update', { type: req.params.kind, id: req.params.id });
        res.json({ ok: true, modifie: Object.keys(apres) });
      } catch (e) { next(e); }
    });
  }),
);

// ======================= Observation générique (agent, drone, IA) =======================
resourcesRouter.post(
  '/observations',
  requirePerm('observations.create'),
  ah(async (req, res) => {
    const b = parse(z.object({
      source_type: z.enum(SOURCE_TYPES).refine((s) => !s.startsWith('satellite') && s !== 'citoyen', 'Utiliser les points d\'entrée dédiés'),
      lon, lat, observed_at: z.coerce.date().default(() => new Date()),
      uncertainty_m: z.coerce.number().positive().max(20000).default(100),
      confidence: z.coerce.number().min(0).max(1).default(0.9), description: z.string().max(2000).optional(),
      source_ref: z.string().max(100).optional(),
    }), req.body);
    const r = await ingestObservation({
      sourceType: b.source_type, sourceRef: b.source_ref ?? req.user!.id, observedAt: b.observed_at, lon: b.lon, lat: b.lat,
      uncertaintyM: b.uncertainty_m, confidence: b.confidence, description: b.description ?? null, createdBy: req.user!.id,
    });
    await audit(req, 'observation.create', 'alert', r.alertId, b);
    res.status(201).json(r);
  }),
);
