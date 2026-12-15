/**
 * API publique (sans authentification) : signalement citoyen, suivi d'un signalement,
 * incendies confirmés (position volontairement arrondie). Aucune donnée personnelle n'est exposée.
 */
import { Router } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { haversineM, isInAlgeriaBBox, sightingEstimate } from '@fdz/shared';

const CARD = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
const cardinal = (deg: number) => CARD[Math.round(deg / 45) % 8];
const fmtDistance = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1).replace('.', ',')} km` : `${Math.round(m)} m`);
import { ah, HttpError, parse } from '../api/http';
import { config } from '../config';
import { one, query } from '../database/pool';
import { ingestObservation } from '../alerts/engine';
import { publicNotices } from './notices.routes';

export const publicRouter = Router();

const reportDir = path.join(config.uploadDir, 'reports');
fs.mkdirSync(reportDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: reportDir,
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase().slice(0, 6)}`),
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)),
});

const reportLimiter = rateLimit({
  windowMs: 10 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Trop de signalements depuis cette connexion. Réessayez dans quelques minutes ou appelez la Protection civile (14).' },
});

export const hashIp = (ip: string) => crypto.createHash('sha256').update(`${config.ipHashSalt}:${ip}`).digest('hex').slice(0, 32);

const reportSchema = z.object({
  lon: z.coerce.number(), lat: z.coerce.number(),
  location_method: z.enum(['gps', 'carte']),
  gps_accuracy_m: z.coerce.number().positive().max(100000).optional(),
  smoke: z.preprocess((v) => v === true || v === 'true' || v === 'on', z.boolean()).default(false),
  flames: z.preprocess((v) => v === true || v === 'true' || v === 'on', z.boolean()).default(false),
  description: z.string().max(1000).optional(),
  observed_at: z.coerce.date().optional(),
  contact_phone: z.string().regex(/^[+0-9 ]{6,20}$/, 'Numéro invalide').optional().or(z.literal('')),
  lang: z.enum(['fr', 'ar']).default('fr'),
  website: z.string().optional(), // pot de miel anti-robot : doit rester vide
  client_uuid: z.string().uuid().optional(), // identifiant généré hors connexion (application mobile) : idempotence
  // Direction du feu vue par l'observateur (boussole du téléphone ou saisie) et distance estimée
  bearing_deg: z.coerce.number().min(0).lt(360).optional(),
  bearing_method: z.enum(['boussole', 'manuel']).optional(),
  compass_accuracy: z.enum(['bonne', 'moyenne', 'faible', 'inconnue']).optional(),
  distance_class: z.enum(['moins_500m', '500m_2km', '2_5km', '5_10km', 'plus_10km', 'precise', 'inconnue']).optional(),
  distance_m: z.coerce.number().min(20).max(40000).optional(),
});

/**
 * Triangulation : intersection de la ligne de visée d'un signalement avec celles d'autres témoins (autre source)
 * ou de vigies, dans les 90 dernières minutes et à moins de 30 km. Retenue seulement si : angle entre visées 25° à 155°,
 * croisement à plus de 300 m des deux observateurs, compatible avec les distances estimées, incertitude ≤ 3 km.
 */
async function triangulate(reportId: string, observer: { lon: number; lat: number }, bearing: number, errDeg: number, ipHash: string, ownRange: [number, number] | null) {
  const rows = await query(
    `WITH me AS (SELECT sighting_line AS l FROM public_reports WHERE id = $1),
     others AS (
       SELECT 'signalement ' || p.reference AS nom, p.geom AS obs, p.bearing_deg AS brg, p.sighting_line AS l, p.distance_min_m AS dmin, p.distance_max_m AS dmax,
              CASE p.bearing_method WHEN 'manuel' THEN 20 ELSE CASE p.compass_accuracy WHEN 'bonne' THEN 10 WHEN 'moyenne' THEN 15 WHEN 'faible' THEN 25 ELSE 20 END END AS err
         FROM public_reports p
        WHERE p.id <> $1 AND p.sighting_line IS NOT NULL AND p.ip_hash <> $2 AND p.observed_at > now() - interval '90 minutes'
          AND ST_DWithin(p.geom::geography, ST_SetSRID(ST_MakePoint($3,$4),4326)::geography, 30000)
       UNION ALL
       SELECT 'vigie ' || lp.nom, lp.geom, o.azimuth_deg, ST_MakeLine(lp.geom, ST_Project(lp.geom::geography, LEAST(o.distance_km * 1500, 30000), radians(o.azimuth_deg))::geometry),
              o.distance_km * 500, o.distance_km * 1500, 5
         FROM lookout_observations o JOIN lookout_posts lp ON lp.id = o.lookout_id
        WHERE o.observed_at > now() - interval '90 minutes' AND ST_DWithin(lp.geom::geography, ST_SetSRID(ST_MakePoint($3,$4),4326)::geography, 30000))
     SELECT o.nom, o.brg, o.err, o.dmin, o.dmax, ST_X(o.obs) olon, ST_Y(o.obs) olat, ST_X(x.p) lon, ST_Y(x.p) lat
       FROM others o, me, LATERAL (SELECT (ST_Dump(ST_Intersection(me.l, o.l))).geom AS p) x
      WHERE ST_Intersects(me.l, o.l) AND GeometryType(x.p) = 'POINT'`,
    [reportId, ipHash, observer.lon, observer.lat]);
  let best: { nom: string; lon: number; lat: number; unc: number } | null = null;
  for (const r of rows) {
    let d = Math.abs(((Number(r.brg) - bearing + 540) % 360) - 180);
    if (d < 25 || d > 155) continue; // visées presque parallèles : intersection trop imprécise
    const p = { lon: r.lon, lat: r.lat };
    const d1 = haversineM(observer, p), d2 = haversineM({ lon: r.olon, lat: r.olat }, p);
    if (d1 < 300 || d2 < 300) continue; // croisement collé à un observateur : pas un recoupement
    // Le croisement doit rester compatible avec les distances estimées (marge ×0,5 / ×1,5), quand elles sont connues
    if (ownRange && (d1 < ownRange[0] * 0.5 || d1 > ownRange[1] * 1.5)) continue;
    if (r.dmin !== null && r.dmax !== null && (d2 < Number(r.dmin) * 0.5 || d2 > Number(r.dmax) * 1.5)) continue;
    const e1 = d1 * Math.tan((errDeg * Math.PI) / 180);
    const e2 = d2 * Math.tan((Number(r.err) * Math.PI) / 180);
    const unc = Math.round(Math.max(150, Math.hypot(e1, e2) / Math.sin((d * Math.PI) / 180)));
    if (unc > 3000) continue; // trop imprécis pour être utile
    if (!best || unc < best.unc) best = { nom: r.nom, lon: r.lon, lat: r.lat, unc };
  }
  return best;
}

/** Score de confiance d'un signalement citoyen (0..1), explicable. */
export function citizenTrust(input: { method: 'gps' | 'carte'; gpsAccuracy?: number; hasPhoto: boolean; description?: string; recentFromSameSource: number }) {
  const details: Record<string, number> = { base: 0.4 };
  if (input.method === 'gps' && input.gpsAccuracy !== undefined) details.gps = input.gpsAccuracy <= 100 ? 0.15 : input.gpsAccuracy <= 500 ? 0.05 : 0;
  if (input.hasPhoto) details.photo = 0.1;
  if ((input.description ?? '').trim().length >= 20) details.description = 0.05;
  if (input.recentFromSameSource > 1) details.repetition = -0.1 * (input.recentFromSameSource - 1);
  const score = Math.max(0.1, Math.min(0.75, Object.values(details).reduce((a, b) => a + b, 0)));
  return { score: Math.round(score * 100) / 100, details };
}

publicRouter.post(
  '/reports',
  reportLimiter,
  upload.single('photo'),
  ah(async (req, res) => {
    const b = parse(reportSchema, req.body);
    if (b.website) throw new HttpError(400, 'Signalement refusé');
    if (!b.smoke && !b.flames) throw new HttpError(400, 'Indiquez la présence de fumée et/ou de flammes');
    if (b.client_uuid) {
      const again = await one(`SELECT reference FROM public_reports WHERE client_uuid = $1`, [b.client_uuid]);
      if (again) return res.status(200).json({ reference: again.reference, duplicate: true, resent: true });
    }
    if (!isInAlgeriaBBox({ lon: b.lon, lat: b.lat })) throw new HttpError(400, 'Position hors du territoire couvert');
    const observedAt = b.observed_at && b.observed_at <= new Date() ? b.observed_at : new Date();
    if (Date.now() - observedAt.getTime() > 24 * 3600_000) throw new HttpError(400, "L'observation doit dater de moins de 24 h");
    const ipHash = hashIp(req.ip ?? 'inconnu');

    // Doublon : même source (empreinte IP) < 30 min et < 1 km → rattaché au signalement précédent
    const dup = await one(
      `SELECT id, reference FROM public_reports WHERE ip_hash = $1 AND received_at > now() - interval '30 minutes'
         AND ST_DWithin(geom::geography, ST_SetSRID(ST_MakePoint($2,$3),4326)::geography, 1000) AND duplicate_of IS NULL
       ORDER BY received_at DESC LIMIT 1`,
      [ipHash, b.lon, b.lat],
    );
    const recent = await one(`SELECT COUNT(*)::int n FROM public_reports WHERE ip_hash = $1 AND received_at > now() - interval '24 hours'`, [ipHash]);
    const trust = citizenTrust({ method: b.location_method, gpsAccuracy: b.gps_accuracy_m, hasPhoto: !!req.file, description: b.description, recentFromSameSource: (recent?.n ?? 0) + 1 });
    const reference = `SIG-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    const rep = await one(
      `INSERT INTO public_reports (reference, geom, location_method, gps_accuracy_m, smoke, flames, description, observed_at,
          contact_phone, photo_path, lang, ip_hash, trust_score, trust_details, duplicate_of, client_uuid, transmitted_at)
       VALUES ($1, ST_SetSRID(ST_MakePoint($2,$3),4326), $4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, now()) RETURNING id`,
      [reference, b.lon, b.lat, b.location_method, b.gps_accuracy_m ?? null, b.smoke, b.flames, b.description ?? null, observedAt,
       b.contact_phone || null, req.file ? path.basename(req.file.path) : null, b.lang, ipHash, trust.score, JSON.stringify(trust.details), dup?.id ?? null, b.client_uuid ?? null],
    );

    // Direction et distance estimées : position probable du feu (et ligne de visée pour la triangulation)
    let target: { lon: number; lat: number; unc: number; method: 'direction_distance' | 'triangulation'; avec?: string } | null = null;
    let sightText = '';
    if (b.bearing_deg !== undefined) {
      const est = sightingEstimate({ lon: b.lon, lat: b.lat }, b.bearing_deg, { distanceClass: b.distance_class, distanceM: b.distance_m,
        accuracy: b.compass_accuracy, method: b.bearing_method, gpsAccuracyM: b.gps_accuracy_m });
      await query(
        `UPDATE public_reports SET bearing_deg = $2, bearing_method = $3, compass_accuracy = $4, distance_class = $5, distance_m = $6,
                distance_min_m = $7, distance_max_m = $8, sighting_line = ST_MakeLine(geom, ST_SetSRID(ST_MakePoint($9,$10),4326)),
                estimated_geom = CASE WHEN $11::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($11,$12),4326) END,
                estimated_uncertainty_m = $13, estimation_method = CASE WHEN $11::float8 IS NULL THEN NULL ELSE 'direction_distance' END WHERE id = $1`,
        [rep!.id, b.bearing_deg, b.bearing_method ?? 'manuel', b.compass_accuracy ?? 'inconnue', b.distance_class ?? 'inconnue',
         est.estimate ? Math.round(haversineM({ lon: b.lon, lat: b.lat }, est.estimate)) : null, est.rangeM?.[0] ?? null, est.rangeM?.[1] ?? null,
         est.lineEnd.lon, est.lineEnd.lat, est.estimate?.lon ?? null, est.estimate?.lat ?? null, est.uncertaintyM]);
      if (est.estimate) target = { ...est.estimate, unc: est.uncertaintyM!, method: 'direction_distance' };
      const tri = await triangulate(rep!.id, { lon: b.lon, lat: b.lat }, b.bearing_deg, est.bearingErrorDeg, ipHash, est.rangeM);
      if (tri && (!target || tri.unc < target.unc)) {
        target = { lon: tri.lon, lat: tri.lat, unc: tri.unc, method: 'triangulation', avec: tri.nom };
        await query(`UPDATE public_reports SET estimated_geom = ST_SetSRID(ST_MakePoint($2,$3),4326), estimated_uncertainty_m = $4,
                       estimation_method = 'triangulation', triangulated_with = $5 WHERE id = $1`, [rep!.id, tri.lon, tri.lat, tri.unc, tri.nom]);
      }
      const rng = est.rangeM ? `${fmtDistance(est.rangeM[0])} à ${fmtDistance(est.rangeM[1])}` : 'distance inconnue';
      sightText = ` – vu au ${Math.round(b.bearing_deg)}° (${cardinal(b.bearing_deg)}), ${rng}${target ? ` → position estimée ±${fmtDistance(target.unc)}${target.method === 'triangulation' ? ` par triangulation avec ${target.avec}` : ''}` : ''}`;
    }

    if (!dup) {
      // Sans direction : position GPS = position de l'OBSERVATEUR, pas du feu → incertitude élargie.
      const unc = target ? target.unc : b.location_method === 'gps' ? Math.max(2000, b.gps_accuracy_m ?? 0) : 800;
      const r = await ingestObservation({
        sourceType: 'citoyen', sourceRef: rep!.id, observedAt, lon: target?.lon ?? b.lon, lat: target?.lat ?? b.lat, uncertaintyM: unc, confidence: trust.score,
        description: `Signalement public ${reference} : ${[b.smoke && 'fumée', b.flames && 'flammes'].filter(Boolean).join(' et ')}${sightText}${b.description ? ' – ' + b.description.slice(0, 200) : ''}`,
        payload: { reference, has_photo: !!req.file, photo: req.file ? path.basename(req.file.path) : null, contact_phone: b.contact_phone || null, trust: trust.details, location_method: b.location_method,
          observateur: { lon: b.lon, lat: b.lat }, direction_deg: b.bearing_deg ?? null, direction_methode: b.bearing_method ?? null, distance: b.distance_class ?? null,
          position_estimee: target ? { lon: target.lon, lat: target.lat, incertitude_m: target.unc, methode: target.method, avec: target.avec ?? null } : null },
        idempotencyKey: `pub:${rep!.id}`,
      });
      await query('UPDATE public_reports SET alert_id = $2 WHERE id = $1', [rep!.id, r.alertId]);
    }
    res.status(201).json({ reference, duplicate: !!dup, position_estimee: target ? { lon: target.lon, lat: target.lat, incertitude_m: target.unc, methode: target.method, avec: target.avec ?? null } : null,
      message: 'Signalement reçu. En cas de danger immédiat, appelez la Protection civile (14).' });
  }),
);

const PUBLIC_STATUS: Record<string, { fr: string; ar: string }> = {
  recu: { fr: 'Reçu', ar: 'تم الاستلام' },
  verification: { fr: 'En cours de vérification', ar: 'قيد التحقق' },
  confirme: { fr: 'Incendie confirmé – pris en charge', ar: 'حريق مؤكد – قيد المعالجة' },
  non_confirme: { fr: 'Non confirmé après vérification', ar: 'غير مؤكد بعد التحقق' },
  cloture: { fr: 'Clôturé', ar: 'مغلق' },
};

publicRouter.get(
  '/reports/:reference',
  ah(async (req, res) => {
    const r = await one(
      `SELECT p.reference, p.received_at, p.observed_at, COALESCE(a.status, a2.status) AS status
         FROM public_reports p LEFT JOIN alerts a ON a.id = p.alert_id
         LEFT JOIN public_reports d ON d.id = p.duplicate_of LEFT JOIN alerts a2 ON a2.id = d.alert_id
        WHERE p.reference = $1`,
      [String(req.params.reference).toUpperCase()],
    );
    if (!r) throw new HttpError(404, 'Référence inconnue');
    const key = !r.status || r.status === 'nouvelle' ? 'recu'
      : ['attente_verification', 'en_verification'].includes(r.status) ? 'verification'
      : ['confirmee', 'incendie_actif', 'incendie_maitrise'].includes(r.status) ? 'confirme'
      : ['non_confirmee', 'faux_signalement'].includes(r.status) ? 'non_confirme' : 'cloture';
    res.json({ reference: r.reference, received_at: r.received_at, observed_at: r.observed_at, status: key, label: PUBLIC_STATUS[key] });
  }),
);

/** Incendies confirmés en cours : position arrondie à ~1 km, sans détail opérationnel. */
publicRouter.get(
  '/fires',
  ah(async (_req, res) => {
    res.json(await query(
      `SELECT f.code, f.status, w.nom_fr wilaya, w.nom_ar wilaya_ar, f.first_detected_at,
              round(ST_X(f.ignition_geom)::numeric, 2) lon, round(ST_Y(f.ignition_geom)::numeric, 2) lat, f.is_demo
         FROM fires f LEFT JOIN wilayas w ON w.code = f.wilaya_code
        WHERE f.status IN ('actif','maitrise') AND f.is_historical = false ORDER BY f.first_detected_at DESC`));
  }),
);

publicRouter.get(
  '/notices',
  ah(async (req, res) => {
    res.json(await publicNotices({ wilaya: req.query.wilaya ? Number(req.query.wilaya) : null, lon: req.query.lon ? Number(req.query.lon) : null, lat: req.query.lat ? Number(req.query.lat) : null }));
  }),
);

/**
 * Zones de vigilance publiques : wilayas au niveau « Élevé » ou plus du dernier bulletin de danger VALIDÉ.
 * (Depuis la v0.5, aucune carte non validée n'est exposée au public.)
 */
publicRouter.get(
  '/vigilance',
  ah(async (_req, res) => {
    const { publicBulletin } = await import('../population/bulletins');
    const b = await publicBulletin(null);
    if (!b.bulletin) return res.json({ date: null, wilayas: [] });
    res.json({ date: b.bulletin.date, is_demo: b.bulletin.is_demo, valide: true,
      wilayas: b.niveaux.filter((z: any) => z.niveau != null).map((z: any) => ({ code: z.code, nom: z.nom, nom_ar: z.nom_ar, niveau: z.niveau, classe: z.libelle_fr, classe_ar: z.libelle_ar })) });
  }),
);

publicRouter.get(
  '/wilayas',
  ah(async (_req, res) => {
    res.json(await query('SELECT code, nom_fr, nom_ar, ST_X(chef_lieu) lon, ST_Y(chef_lieu) lat FROM wilayas ORDER BY code'));
  }),
);

// ------------------------------------------------------------------ information de la population
const wilayaList = (q: unknown) => String(q ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 58);

/** Niveau de danger d'incendie du jour par wilaya (uniquement des bulletins VALIDÉS par une autorité). */
publicRouter.get('/danger', ah(async (req, res) => {
  const { publicBulletin } = await import('../population/bulletins');
  const w = wilayaList(req.query.wilayas);
  res.set('Cache-Control', 'public, max-age=120');
  res.json(await publicBulletin(w.length ? w : null));
}));

/** Conseils de sécurité (par niveau de danger et par consigne). */
publicRouter.get('/guidance', ah(async (_req, res) => {
  const { getSetting } = await import('../services/settings');
  res.set('Cache-Control', 'public, max-age=600');
  res.json(await getSetting('public_guidance'));
}));

/**
 * Ordres de mise en sécurité publiés et en vigueur (zones, itinéraires désignés, points de rassemblement),
 * plus les ordres levés depuis moins de 24 h. Le téléphone détermine LUI-MÊME s'il est dans une zone.
 */
publicRouter.get('/safety', ah(async (req, res) => {
  const w = wilayaList(req.query.wilayas);
  const orders = await query(
    `SELECT o.id, o.reference, o.status, o.instruction, o.title, o.title_ar, o.message, o.message_ar, ST_AsGeoJSON(o.zone, 5)::json AS zone,
            o.wilaya_codes, o.communes, o.approved_at, o.lifted_at, o.expires_at, o.is_demo,
            COALESCE((SELECT json_agg(json_build_object('id', r.id, 'nom', r.nom, 'nom_ar', r.nom_ar, 'consignes', r.consignes, 'consignes_ar', r.consignes_ar,
                       'assembly_point_id', r.assembly_point_id, 'coordinates', (ST_AsGeoJSON(r.geom, 5)::json)->'coordinates', 'longueur_m', round(ST_Length(r.geom::geography)))
                       ORDER BY r.ordre) FROM safety_routes r WHERE r.order_id = o.id), '[]') AS routes,
            COALESCE((SELECT json_agg(json_build_object('id', ap.id, 'nom', ap.nom, 'nom_ar', ap.nom_ar, 'type', ap.type, 'lon', ST_X(ap.geom), 'lat', ST_Y(ap.geom),
                       'adresse', ap.adresse, 'telephone', ap.telephone))
                       FROM safety_order_points sp JOIN assembly_points ap ON ap.id = sp.assembly_point_id WHERE sp.order_id = o.id), '[]') AS points
       FROM safety_orders o
      WHERE ((o.status = 'publiee' AND (o.expires_at IS NULL OR o.expires_at > now())) OR (o.status = 'levee' AND o.lifted_at > now() - interval '24 hours'))
        AND ($1::smallint[] IS NULL OR o.wilaya_codes && $1::smallint[])
      ORDER BY o.status = 'levee', CASE o.instruction WHEN 'evacuer' THEN 0 WHEN 'se_confiner' THEN 1 WHEN 'se_preparer' THEN 2 ELSE 3 END, o.approved_at DESC`,
    [w.length ? w : null]);
  res.set('Cache-Control', 'no-store');
  res.json({ maintenant: new Date().toISOString(), ordres: orders });
}));

/**
 * Commune et wilaya d'un point, pour aider l'utilisateur à choisir les wilayas qu'il suit.
 * Requête ponctuelle à l'initiative de l'utilisateur : la position n'est ni conservée ni journalisée (corps POST, pas d'URL).
 */
publicRouter.post('/locate', ah(async (req, res) => {
  const b = parse(z.object({ lon: z.number().min(-9).max(12.5), lat: z.number().min(18.5).max(37.8) }), req.body);
  const r = await one(
    `SELECT c.nom_fr AS commune, w.code AS wilaya_code, w.nom_fr AS wilaya, w.nom_ar AS wilaya_ar
       FROM fn_wilaya_for_point(ST_SetSRID(ST_MakePoint($1,$2),4326)) f JOIN wilayas w ON w.code = f.code
       LEFT JOIN LATERAL (SELECT nom_fr FROM communes c WHERE c.geom IS NOT NULL AND ST_Intersects(c.geom, ST_SetSRID(ST_MakePoint($1,$2),4326)) LIMIT 1) c ON true`,
    [b.lon, b.lat]);
  res.set('Cache-Control', 'no-store');
  res.json(r ?? {});
}));
