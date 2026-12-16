/**
 * API de la surveillance satellitaire quasi temps réel (MTG-FCI, VIIRS, MODIS).
 * Les délais sont MESURÉS (horodatages réels) et distingués de la fréquence d'acquisition nominale.
 */
import { geomCond, scopeOf } from '../services/territory';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { ah, HttpError } from '../api/http';
import { config } from '../config';
import { one, query } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { science } from '../services/science';
import { credentialsStatus, deleteCredentials, PROVIDERS, setCredentials, type Provider } from '../satellite/credentials';
import { checkAvailability, pollSource, providerOf, testProvider } from '../satellite/poller';
import { familyOf, nrtSettings, registerProduct, markProduct } from '../satellite/ingest';
import { processMtgFile } from '../satellite/sources';

export const satelliteNrtRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

const LATENCY_SQL = `
  SELECT d.source_name AS source, count(*)::int AS n,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY d.delay_publication_s) AS pub_med,
         percentile_cont(0.9) WITHIN GROUP (ORDER BY d.delay_publication_s) AS pub_p90,
         count(d.delay_publication_s)::int AS pub_n,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY d.delay_reception_s) AS rec_med,
         percentile_cont(0.9) WITHIN GROUP (ORDER BY d.delay_reception_s) AS rec_p90,
         min(d.delay_reception_s) AS rec_min, max(d.delay_reception_s) AS rec_max,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY d.delay_processing_s) AS proc_med,
         percentile_cont(0.9) WITHIN GROUP (ORDER BY d.delay_processing_s) AS proc_p90
    FROM satellite_detections d
   WHERE d.source_name IS NOT NULL AND d.observed_at > now() - make_interval(hours => $1) AND ($2::boolean OR NOT d.is_demo)
   GROUP BY d.source_name`;

const ALERT_LATENCY_SQL = `
  WITH first_det AS (
    SELECT DISTINCT ON (a.id) a.id AS alert_id, d.source_name, d.observed_at, a.created_at AS alert_at,
           (SELECT min(n.created_at) FROM notifications n WHERE n.alert_id = a.id) AS notif_at
      FROM alerts a
      JOIN alert_observations o ON o.alert_id = a.id AND o.correlation->>'rattachement' = 'nouvelle_alerte'
      JOIN satellite_detections d ON d.id::text = o.source_ref AND o.source_type::text LIKE 'satellite%'
     WHERE a.created_at > now() - make_interval(hours => $1) AND ($2::boolean OR NOT a.is_demo)
     ORDER BY a.id, o.observed_at)
  SELECT source_name AS source, count(*)::int AS alertes,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM alert_at - observed_at)) AS alerte_med,
         percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM alert_at - observed_at)) AS alerte_p90,
         count(notif_at)::int AS notifiees,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM notif_at - observed_at)) AS notif_med
    FROM first_det GROUP BY source_name`;

const num = (v: any) => (v == null ? null : Math.round(Number(v)));

async function latency(hours: number, demo: boolean) {
  const [det, al] = await Promise.all([query(LATENCY_SQL, [hours, demo]), query(ALERT_LATENCY_SQL, [hours, demo])]);
  const out: Record<string, any> = {};
  for (const r of det) {
    out[r.source] = {
      detections: r.n,
      acquisition_publication_s: { mediane: num(r.pub_med), p90: num(r.pub_p90), n: r.pub_n },
      acquisition_reception_s: { mediane: num(r.rec_med), p90: num(r.rec_p90), min: num(r.rec_min), max: num(r.rec_max) },
      acquisition_traitement_s: { mediane: num(r.proc_med), p90: num(r.proc_p90) },
    };
  }
  for (const r of al) {
    out[r.source] = { ...(out[r.source] ?? {}),
      acquisition_alerte_s: { mediane: num(r.alerte_med), p90: num(r.alerte_p90), alertes: r.alertes },
      acquisition_notification_s: { mediane: num(r.notif_med), n: r.notifiees } };
  }
  return out;
}

function sourceState(s: any, configured: boolean, staleMin: number) {
  if (!s.enabled) return 'desactivee';
  if (!configured) return 'non_configuree';
  if (s.consecutive_errors >= 3) return 'erreur';
  if (!s.last_product_at) return s.last_success_at ? 'aucune_donnee' : 'en_attente';
  const age = (Date.now() - new Date(s.last_product_at).getTime()) / 60000;
  return age > staleMin ? 'retard' : 'operationnelle';
}

satelliteNrtRouter.get('/sources', requirePerm('alerts.read'), ah(async (req, res) => {
  const demo = req.query.demo !== 'false';
  const [rows, creds, lat, st] = await Promise.all([
    query(`SELECT s.*, (SELECT max(COALESCE(p.sensing_end, p.sensing_start)) FROM satellite_products p WHERE p.source = s.name AND p.status = 'traite') AS last_product_at,
                  (SELECT count(*)::int FROM satellite_products p WHERE p.source = s.name AND p.status = 'echec' AND p.discovered_at > now() - interval '24 hours') AS echecs_24h,
                  (SELECT count(*)::int FROM satellite_products p WHERE p.source = s.name AND p.discovered_at > now() - interval '24 hours') AS produits_24h,
                  (SELECT count(*)::int FROM satellite_detections d WHERE d.source_name = s.name AND d.observed_at > now() - interval '24 hours') AS detections_24h
             FROM satellite_sources s ORDER BY s.provider, s.name`),
    credentialsStatus(), latency(24, demo), nrtSettings(),
  ]);
  res.json({
    sources: rows.map((s) => {
      const cfg = creds.find((c) => c.provider === providerOf(s.name))!.configure;
      const stale = st.stale_after_min[familyOf(s.name)] ?? 60;
      return {
        ...s, cursor_published_at: undefined,
        identifiants_configures: cfg, etat: sourceState(s, cfg, stale), retard_tolere_min: stale,
        age_dernier_produit_min: s.last_product_at ? Math.round((Date.now() - new Date(s.last_product_at).getTime()) / 60000) : null,
        latence_24h: lat[s.name] ?? null,
      };
    }),
    avertissement: 'La fréquence d\'acquisition (10 min pour MTG-FCI) n\'est pas un délai de détection : le délai réel inclut le traitement et la publication par le fournisseur, l\'interrogation, le téléchargement, le décodage et la diffusion. Les valeurs affichées sont mesurées.',
  });
}));

satelliteNrtRouter.get('/latency', requirePerm('alerts.read'), ah(async (req, res) => {
  const hours = Math.min(24 * 30, Math.max(1, Number(req.query.hours ?? 24)));
  const demo = req.query.demo !== 'false';
  const series = await query(
    `SELECT source_name AS source, date_trunc('hour', observed_at) AS heure, count(*)::int AS n,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY delay_reception_s) AS rec_med,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY delay_publication_s) AS pub_med
       FROM satellite_detections WHERE source_name IS NOT NULL AND observed_at > now() - make_interval(hours => $1) AND ($2::boolean OR NOT is_demo)
      GROUP BY 1, 2 ORDER BY 2`, [hours, demo]);
  res.json({ heures: hours, par_source: await latency(hours, demo), serie: series.map((r) => ({ ...r, rec_med: num(r.rec_med), pub_med: num(r.pub_med) })) });
}));

satelliteNrtRouter.get('/products', requirePerm('alerts.read'), ah(async (req, res) => {
  const limit = Math.min(500, Number(req.query.limit ?? 100));
  res.json(await query(
    `SELECT id, source, product_id, file_name, sensing_start, sensing_end, published_at, discovered_at, downloaded_at, processed_at, status,
            size_bytes, detections_total, detections_algeria, detections_forest, alerts_touched, quality, error, attempts, is_demo,
            EXTRACT(EPOCH FROM (published_at - COALESCE(sensing_end, sensing_start)))::int AS delai_publication_s,
            EXTRACT(EPOCH FROM (downloaded_at - COALESCE(sensing_end, sensing_start)))::int AS delai_reception_s,
            EXTRACT(EPOCH FROM (processed_at - COALESCE(sensing_end, sensing_start)))::int AS delai_traitement_s
       FROM satellite_products WHERE ($1::text IS NULL OR source = $1) ORDER BY COALESCE(sensing_end, sensing_start, discovered_at) DESC LIMIT $2`,
    [req.query.source ?? null, limit]));
}));

/**
 * Détections récentes. Par défaut SANS celles situées hors d'Algérie (rectangle de requête plus large que le pays) ;
 * `hors_algerie=1` les ajoute. Le résumé des détections écartées accompagne toujours la liste.
 */
satelliteNrtRouter.get('/detections', requirePerm('alerts.read'), ah(async (req, res) => {
  const hours = Math.min(24 * 14, Number(req.query.hours ?? 24));
  const withOutside = req.query.hors_algerie === '1' || req.query.hors_algerie === 'true';
  const sp: unknown[] = [hours, req.query.source || null];
  const sc = geomCond(await scopeOf(req), 'geom', sp);
  const rows = await query(
    `SELECT id, source, source_name, sensor, satellite, observed_at, published_at, received_at, processed_at,
            ST_X(geom) lon, ST_Y(geom) lat, confidence, confidence_norm, fire_probability, frp_mw, frp_uncertainty_mw, pixel_size_m, pixel_count,
            in_forest, round(forest_distance_m) AS forest_distance_m, alert_id, alert_decision, round(border_distance_m) AS border_distance_m,
            delay_publication_s, delay_reception_s, delay_processing_s, is_demo
       FROM satellite_detections WHERE observed_at > now() - make_interval(hours => $1) AND ($2::text IS NULL OR source_name = $2) AND ${sc}
        ${withOutside ? '' : `AND alert_decision IS DISTINCT FROM 'hors_algerie'`}
      ORDER BY observed_at DESC LIMIT 2000`, sp);
  const out = await one(
    `SELECT count(*)::int n, round(min(border_distance_m) / 1000.0, 1) min_km, round((percentile_cont(0.5) WITHIN GROUP (ORDER BY border_distance_m) / 1000.0)::numeric, 1) mediane_km,
            count(*) FILTER (WHERE border_distance_m < 10000)::int pres_frontiere
       FROM satellite_detections WHERE observed_at > now() - make_interval(hours => $1) AND ($2::text IS NULL OR source_name = $2) AND alert_decision = 'hors_algerie'`,
    [hours, req.query.source || null]);
  const parSource = await query(
    `SELECT COALESCE(source_name, source) source, count(*)::int n FROM satellite_detections
      WHERE observed_at > now() - make_interval(hours => $1) AND ($2::text IS NULL OR source_name = $2) AND alert_decision = 'hors_algerie'
      GROUP BY 1 ORDER BY 2 DESC`, [hours, req.query.source || null]);
  res.setHeader('X-Hors-Algerie', String(out?.n ?? 0));
  res.json(req.query.format === 'liste' ? rows : {
    detections: rows,
    hors_algerie: { nombre: out?.n ?? 0, affichees: withOutside, distance_min_km: out?.min_km, distance_mediane_km: out?.mediane_km, a_moins_de_10_km: out?.pres_frontiere ?? 0, par_source: parSource },
  });
}));

// ---------------------------------------------------------------- administration des sources et identifiants
satelliteNrtRouter.get('/credentials', requirePerm('connectors.manage'), ah(async (_req, res) => {
  res.json(await credentialsStatus());
}));

const providerParam = (p: string): Provider => {
  if (!PROVIDERS.includes(p as Provider)) throw new HttpError(404, 'Fournisseur inconnu');
  return p as Provider;
};

satelliteNrtRouter.put('/credentials/:provider', requirePerm('connectors.manage'), ah(async (req, res) => {
  const p = providerParam(req.params.provider);
  try {
    await setCredentials(p, req.body ?? {}, req.user!.id);
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  await audit(req, 'satellite.credentials_set', 'api_credentials', p, { fournisseur: p }); // aucun secret dans l'audit
  res.json((await credentialsStatus()).find((c) => c.provider === p));
}));

satelliteNrtRouter.delete('/credentials/:provider', requirePerm('connectors.manage'), ah(async (req, res) => {
  const p = providerParam(req.params.provider);
  await deleteCredentials(p);
  await audit(req, 'satellite.credentials_delete', 'api_credentials', p, null);
  res.json({ ok: true });
}));

satelliteNrtRouter.post('/credentials/:provider/test', requirePerm('connectors.manage'), ah(async (req, res) => {
  res.json(await testProvider(providerParam(req.params.provider)));
}));

satelliteNrtRouter.patch('/sources/:name', requirePerm('connectors.manage'), ah(async (req, res) => {
  const b = z.object({ enabled: z.boolean().optional(), poll_interval_s: z.number().int().min(60).max(86400).optional() }).parse(req.body);
  if (b.poll_interval_s && req.params.name.startsWith('FIRMS_') && b.poll_interval_s < 300)
    throw new HttpError(400, 'FIRMS : intervalle minimal 300 s (quota de transactions de la MAP_KEY, données polaires peu fréquentes).');
  const row = await one(
    `UPDATE satellite_sources SET enabled = COALESCE($2, enabled), poll_interval_s = COALESCE($3, poll_interval_s), updated_at = now()
      WHERE name = $1 RETURNING name, enabled, poll_interval_s`, [req.params.name, b.enabled ?? null, b.poll_interval_s ?? null]);
  if (!row) throw new HttpError(404, 'Source inconnue');
  await audit(req, 'satellite.source_update', 'satellite_sources', req.params.name, b);
  res.json(row);
}));

satelliteNrtRouter.post('/sources/:name/poll', requirePerm('connectors.manage'), ah(async (req, res) => {
  if (!(await one('SELECT 1 FROM satellite_sources WHERE name = $1', [req.params.name]))) throw new HttpError(404, 'Source inconnue');
  res.json(await pollSource(req.params.name, true));
}));

satelliteNrtRouter.post('/sources/:name/availability', requirePerm('alerts.read'), ah(async (req, res) => {
  if (!(await one('SELECT 1 FROM satellite_sources WHERE name = $1', [req.params.name]))) throw new HttpError(404, 'Source inconnue');
  res.json(await checkAvailability(req.params.name));
}));

/** Import manuel d'un fichier MTG (FIR .zip/.nc ou FRP-Pixel .nc/.h5/.bz2) obtenu par un autre canal. */
satelliteNrtRouter.post('/upload', requirePerm('imports.run'), upload.single('file'), ah(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Fichier manquant (champ « file »)');
  const source = req.body.source === 'LSASAF_MTG_FRP' ? 'LSASAF_MTG_FRP' : 'EUMETSAT_MTG_FIR';
  const isDemo = req.body.demo === 'true';
  const pub = req.body.published_at && !Number.isNaN(Date.parse(req.body.published_at)) ? new Date(req.body.published_at) : null;
  const row = await registerProduct(source, { productId: `import:${req.file.originalname}`, fileName: req.file.originalname, publishedAt: pub, isDemo }, true);
  if (!row) throw new HttpError(409, 'Produit déjà importé');
  const receivedAt = new Date();
  await markProduct(row.id, { status: 'telecharge', downloaded_at: receivedAt, size_bytes: req.file.size });
  try {
    const rep = await processMtgFile(source, row.id, req.file.buffer, req.file.originalname, { publishedAt: pub, receivedAt, isDemo });
    await audit(req, 'satellite.upload', 'satellite_products', String(row.id), rep);
    res.json({ produit: row.id, ...rep, remarque: 'Import manuel : le délai acquisition → réception reflète l\'instant d\'import, pas la chaîne opérationnelle.' });
  } catch (e: any) {
    await markProduct(row.id, { status: 'echec', error: String(e.message).slice(0, 500) });
    throw e;
  }
}));

/** Démonstration : génère un fichier FIR SYNTHÉTIQUE (marqué démo) et le traite par la chaîne complète. */
satelliteNrtRouter.post('/demo', requirePerm('demo.run'), ah(async (req, res) => {
  if (!config.demoMode) throw new HttpError(403, 'Mode démonstration désactivé (DEMO_MODE=false)');
  const fires = z.array(z.tuple([z.number(), z.number(), z.number()])).max(50).parse(req.body?.fires ?? [[36.6586, 4.5461, 85], [36.42, 2.88, 65]]);
  const start = new Date(Math.floor((Date.now() - 25 * 60_000) / 600_000) * 600_000);
  const syn = await science<{ file_name: string; content_b64: string }>('/satellite/synthetic', { kind: 'mtg_fir', fires, start: start.toISOString() });
  const row = await registerProduct('EUMETSAT_MTG_FIR', { productId: `demo:${syn.file_name}:${Date.now()}`, fileName: syn.file_name, isDemo: true }, true);
  const receivedAt = new Date();
  await markProduct(row!.id, { status: 'telecharge', downloaded_at: receivedAt });
  const rep = await processMtgFile('EUMETSAT_MTG_FIR', row!.id, Buffer.from(syn.content_b64, 'base64'), syn.file_name, { publishedAt: null, receivedAt, isDemo: true });
  await audit(req, 'satellite.demo', 'satellite_products', String(row!.id), rep);
  res.json({ ...rep, synthetique: true, remarque: 'Fichier SYNTHÉTIQUE : détections et alertes marquées « démo ». Délais non représentatifs.' });
}));
