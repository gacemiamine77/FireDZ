/**
 * Connecteurs par source : interrogation, téléchargement, décodage, enregistrement, contrôle de disponibilité.
 *   EUMETSAT_MTG_FIR      – Data Store EUMETSAT, MTG FCI L2 FIR (netCDF, probabilité de feu)
 *   LSASAF_MTG_FRP        – serveur LSA SAF, MTG FRP-Pixel (puissance radiative, démonstration)
 *   FIRMS_<SOURCE>        – NASA FIRMS, VIIRS (SNPP, NOAA-20, NOAA-21) et MODIS, API « area » CSV
 */
import { config } from '../config';
import { one, query } from '../database/pool';
import { HttpError } from '../api/http';
import { SCIENCE_URL, ScienceUnavailable } from '../services/science';
import { getCredentials } from './credentials';
import * as ds from './eumetsat';
import * as lsa from './lsasaf';
import { providerFetch, ProviderError } from './http';
import { parseFirmsCsv } from '../integrations/firms';
import { markProduct, nrtSettings, registerProduct, storeDetections, type NrtDetection, type NrtReport } from './ingest';

export interface ParsedProduct {
  kind: string;
  sensing_start: string | null;
  sensing_end: string | null;
  platform: string | null;
  detections: Array<{
    lat: number; lon: number; pixel_count: number; fire_probability: number | null; fire_class: string | null;
    frp_mw: number | null; frp_uncertainty_mw: number | null; confidence: number | null; footprint: number[][] | null; pixel_size_m: number | null;
  }>;
  pixels_total: number;
  pixels_bbox: number;
  quality: Record<string, unknown>;
  warnings: string[];
}

/** Décodage d'un fichier par le service scientifique (netCDF/HDF5). */
export async function scienceParse(kind: 'mtg_fir' | 'lsasaf_frp', data: Buffer, fileName: string, params: Record<string, unknown>): Promise<ParsedProduct> {
  const fd = new FormData();
  fd.append('kind', kind);
  fd.append('params', JSON.stringify({ bbox: config.satellite.bbox, ...params }));
  fd.append('file', new Blob([new Uint8Array(data)]), fileName);
  let res: Response;
  try {
    res = await fetch(`${SCIENCE_URL}/satellite/parse`, { method: 'POST', body: fd, headers: process.env.SCIENCE_TOKEN ? { 'X-Science-Token': process.env.SCIENCE_TOKEN } : undefined, signal: AbortSignal.timeout(120_000) });
  } catch (e: any) {
    throw new ScienceUnavailable(e?.cause?.code ?? e?.message ?? 'connexion impossible');
  }
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(422, `Décodage impossible : ${j?.detail ?? res.status}`);
  return j;
}

const isoOrNull = (s: string | null | undefined) => (s && !Number.isNaN(Date.parse(s)) ? new Date(s) : null);

/** Traite un fichier MTG (FIR ou FRP-Pixel) déjà téléchargé : décodage, enregistrement, alertes. */
export async function processMtgFile(
  source: 'EUMETSAT_MTG_FIR' | 'LSASAF_MTG_FRP', productRowId: number, data: Buffer, fileName: string,
  meta: { publishedAt: Date | null; receivedAt: Date; isDemo?: boolean; sensingStart?: Date | null; sensingEnd?: Date | null },
): Promise<NrtReport> {
  const s = await nrtSettings();
  const kind = source === 'EUMETSAT_MTG_FIR' ? 'mtg_fir' : 'lsasaf_frp';
  const parsed = await scienceParse(kind, data, fileName, kind === 'mtg_fir'
    ? { min_probability: s.min_fire_probability_mtg_fir }
    : { cluster_distance_m: s.cluster_distance_m });
  const start = isoOrNull(parsed.sensing_start) ?? meta.sensingStart ?? null;
  const end = isoOrNull(parsed.sensing_end) ?? meta.sensingEnd ?? null;
  // Heure d'observation retenue : fin du balayage de la scène (borne prudente ; le pixel a été vu entre début et fin).
  const observedAt = end ?? start;
  if (!observedAt) throw new Error('Heure d\'acquisition introuvable (ni dans le fichier, ni dans les métadonnées du fournisseur)');
  const sensor = 'FCI';
  const satellite = parsed.platform ? String(parsed.platform) : 'MTG-I';
  const dets: NrtDetection[] = parsed.detections.map((d) => ({
    externalId: `${observedAt.toISOString()}_${d.lat.toFixed(4)}_${d.lon.toFixed(4)}`,
    sensor, satellite, observedAt, lat: d.lat, lon: d.lon,
    confidenceRaw: d.fire_probability != null ? `${Math.round(d.fire_probability)}%` : d.confidence != null ? String(d.confidence) : null,
    confidenceNorm: d.confidence, fireProbability: d.fire_probability, frpMw: d.frp_mw, frpUncertaintyMw: d.frp_uncertainty_mw,
    pixelSizeM: d.pixel_size_m ?? (kind === 'mtg_fir' ? 2000 : 1000), pixelCount: d.pixel_count, footprint: d.footprint, fireClass: d.fire_class,
  }));
  const rep = await storeDetections(source, productRowId, dets, { receivedAt: meta.receivedAt, publishedAt: meta.publishedAt, isDemo: meta.isDemo });
  await markProduct(productRowId, {
    status: 'traite', processed_at: new Date(), sensing_start: start, sensing_end: end,
    detections_total: parsed.pixels_total, detections_algeria: parsed.detections.length,
    alerts_touched: rep.alertes,
    quality: { ...parsed.quality, avertissements: parsed.warnings, pixels_emprise: parsed.pixels_bbox, decisions: rep.decisions }, error: null,
  });
  await query('UPDATE satellite_products SET detections_forest = (SELECT count(*) FROM satellite_detections WHERE product_ref = $1 AND in_forest) WHERE id = $1', [productRowId]);
  rep.produit = fileName;
  return rep;
}

async function guarded(productId: number, fn: () => Promise<NrtReport>): Promise<NrtReport | null> {
  try {
    return await fn();
  } catch (e: any) {
    await query(`UPDATE satellite_products SET status='echec', error=$2, attempts = attempts + 1 WHERE id=$1`, [productId, String(e?.message ?? e).slice(0, 500)]);
    if (e instanceof ScienceUnavailable) throw e; // inutile de poursuivre : le décodeur est arrêté
    return null;
  }
}

function merge(total: NrtReport, r: NrtReport | null) {
  if (!r) return;
  total.recues += r.recues; total.nouvelles += r.nouvelles; total.doublons += r.doublons; total.alertes += r.alertes;
  for (const [k, v] of Object.entries(r.decisions)) total.decisions[k] = (total.decisions[k] ?? 0) + v;
}

const empty = (): NrtReport & { produits: number; echecs: number } => ({ recues: 0, nouvelles: 0, doublons: 0, alertes: 0, decisions: {}, produits: 0, echecs: 0 });

async function cursorOf(name: string) {
  return one('SELECT cursor_published_at, cursor_sensing_at FROM satellite_sources WHERE name = $1', [name]);
}

// ------------------------------------------------------------------ EUMETSAT Data Store – MTG FIR
export async function pollEumetsatFir() {
  const s = await nrtSettings();
  const cur = await cursorOf('EUMETSAT_MTG_FIR');
  const lookback = new Date(Date.now() - s.initial_lookback_min * 60_000);
  const pubAfter = cur?.cursor_published_at ? new Date(cur.cursor_published_at) : lookback;
  const { products } = await ds.searchProducts(config.eumetsat.firCollection, pubAfter, lookback, s.max_products_per_poll);
  const total = empty();
  // 1) Découverte : enregistrement des produits et avancement du curseur de publication.
  for (const p of products) {
    await registerProduct('EUMETSAT_MTG_FIR', { productId: p.id, sensingStart: p.sensingStart, sensingEnd: p.sensingEnd, publishedAt: p.publishedAt });
    if (p.publishedAt) {
      await query(`UPDATE satellite_sources SET cursor_published_at = GREATEST(COALESCE(cursor_published_at, $1::timestamptz), $1::timestamptz),
                     cursor_sensing_at = GREATEST(COALESCE(cursor_sensing_at, $2::timestamptz), $2::timestamptz) WHERE name = 'EUMETSAT_MTG_FIR'`,
        [p.publishedAt, p.sensingEnd ?? p.sensingStart ?? p.publishedAt]);
    }
  }
  // 2) File de traitement : produits non traités (y compris échecs < 3 tentatives) des 6 dernières heures.
  const queue = await query(
    `SELECT id, product_id, sensing_start, sensing_end, published_at FROM satellite_products
      WHERE source = 'EUMETSAT_MTG_FIR' AND status IN ('decouvert','telecharge','echec') AND attempts < 3 AND discovered_at > now() - interval '6 hours'
      ORDER BY sensing_end NULLS LAST LIMIT $1`, [s.max_products_per_poll]);
  for (const q of queue) {
    total.produits++;
    const r = await guarded(q.id, async () => {
      const { data, fileName } = await ds.downloadProduct(config.eumetsat.firCollection, q.product_id);
      const receivedAt = new Date();
      await markProduct(q.id, { status: 'telecharge', downloaded_at: receivedAt, size_bytes: data.length, file_name: fileName });
      return processMtgFile('EUMETSAT_MTG_FIR', q.id, data, fileName, {
        publishedAt: q.published_at ? new Date(q.published_at) : null, receivedAt,
        sensingStart: q.sensing_start ? new Date(q.sensing_start) : null, sensingEnd: q.sensing_end ? new Date(q.sensing_end) : null });
    });
    if (!r) total.echecs++;
    merge(total, r);
  }
  return { ...total, decouverts: products.length };
}

export async function availabilityEumetsatFir() {
  const p = await ds.latestProduct(config.eumetsat.firCollection);
  if (!p) return { disponible: false, message: 'Aucun produit publié dans les dernières 24 h.' };
  const now = Date.now();
  return {
    disponible: true, dernier_produit: p.id, acquisition_fin: p.sensingEnd, publication: p.publishedAt,
    age_min: p.sensingEnd ? Math.round((now - p.sensingEnd.getTime()) / 60000) : null,
    delai_publication_min: p.publishedAt && p.sensingEnd ? Math.round((p.publishedAt.getTime() - p.sensingEnd.getTime()) / 60000) : null,
  };
}

// ------------------------------------------------------------------ LSA SAF – MTG FRP-Pixel
export async function pollLsasafFrp() {
  const s = await nrtSettings();
  const now = new Date();
  const days = [now];
  if (now.getUTCHours() < 2) days.unshift(new Date(now.getTime() - 86400_000)); // fichiers de fin de journée précédente
  const files = (await Promise.all(days.map((d) => lsa.listFiles(d)))).flat();
  const lookback = Date.now() - Math.max(s.initial_lookback_min, 180) * 60_000;
  const total = empty();
  // Ne considère que les fichiers non encore traités, les plus récents en dernier.
  const known = new Set((await query(`SELECT product_id FROM satellite_products WHERE source='LSASAF_MTG_FRP' AND status IN ('traite','ignore')
                                       AND discovered_at > now() - interval '3 days'`)).map((r) => r.product_id));
  const todo = files.filter((f) => !known.has(f.name) && (!f.lastModified || f.lastModified.getTime() > lookback))
    .sort((a, b) => a.name.localeCompare(b.name)).slice(-s.max_products_per_poll);
  for (const f of todo) {
    const row = await registerProduct('LSASAF_MTG_FRP', { productId: f.name, fileName: f.name, publishedAt: f.lastModified });
    if (!row) continue;
    total.produits++;
    const r = await guarded(row.id, async () => {
      const data = await lsa.downloadFile(f);
      const receivedAt = new Date();
      await markProduct(row.id, { status: 'telecharge', downloaded_at: receivedAt, size_bytes: data.length });
      return processMtgFile('LSASAF_MTG_FRP', row.id, data, f.name, { publishedAt: f.lastModified, receivedAt });
    });
    if (!r) total.echecs++;
    merge(total, r);
  }
  if (todo.length) await query(`UPDATE satellite_sources SET cursor_published_at = (SELECT max(published_at) FROM satellite_products WHERE source='LSASAF_MTG_FRP') WHERE name='LSASAF_MTG_FRP'`);
  return { ...total, fichiers_listes: files.length };
}

export async function availabilityLsasaf() {
  const files = await lsa.listFiles(new Date());
  const last = files.sort((a, b) => a.name.localeCompare(b.name)).at(-1);
  return { disponible: files.length > 0, fichiers_du_jour: files.length, dernier_fichier: last?.name ?? null, publication: last?.lastModified ?? null,
    repertoire: lsa.dirUrl(new Date()) };
}

// ------------------------------------------------------------------ NASA FIRMS – VIIRS / MODIS
export async function pollFirms(sourceName: string) {
  const cred = await getCredentials('NASA_FIRMS');
  if (!cred) throw new ProviderError('MAP_KEY FIRMS non configurée');
  const src = sourceName.replace(/^FIRMS_/, '');
  // 2 jours : évite de perdre les granules de fin de journée UTC publiés après minuit (2 transactions sur 5000/10 min).
  const url = `${config.firms.apiUrl}/api/area/csv/${encodeURIComponent(cred.mapKey)}/${src}/${config.firms.bbox}/2`;
  const res = await providerFetch(url, { label: `FIRMS ${src}`, timeoutMs: 90_000 });
  const text = await res.text();
  const receivedAt = new Date();
  if (!/^latitude/i.test(text.trim())) {
    if (/invalid|key/i.test(text)) throw new ProviderError(`FIRMS ${src} : ${text.slice(0, 160)}`);
    if (!text.trim()) return { ...empty(), granules: 0 };
    throw new ProviderError(`FIRMS ${src} : réponse inattendue (${text.slice(0, 120)})`);
  }
  const dets = parseFirmsCsv(text, sourceName);
  // Regroupement par granule (satellite + heure d'acquisition) = « produit » FIRMS
  const byGranule = new Map<string, typeof dets>();
  for (const d of dets) {
    const k = `${d.satellite ?? ''}_${d.observedAt.toISOString()}`;
    if (!byGranule.has(k)) byGranule.set(k, []);
    byGranule.get(k)!.push(d);
  }
  const total = empty();
  for (const [k, g] of byGranule) {
    const prod = await one(
      `INSERT INTO satellite_products (source, product_id, sensing_start, status, downloaded_at, processed_at)
       VALUES ($1,$2,$3,'traite',$4,now())
       ON CONFLICT (source, product_id) DO UPDATE SET processed_at = now() RETURNING id`,
      [sourceName, k, g[0].observedAt, receivedAt]);
    const r = await storeDetections(sourceName, prod.id, g.map((d) => ({
      externalId: d.externalId, sensor: d.sensor, satellite: d.satellite, observedAt: d.observedAt, lat: d.lat, lon: d.lon,
      confidenceRaw: d.confidenceRaw, confidenceNorm: d.confidenceNorm, brightnessK: d.brightnessK, frpMw: d.frpMw,
      pixelSizeM: d.pixelSizeM, daynight: d.daynight,
    })), { receivedAt });
    if (r.nouvelles) {
      total.produits++;
      await query(`UPDATE satellite_products SET detections_total = COALESCE(detections_total,0) + $2, alerts_touched = COALESCE(alerts_touched,0) + $3,
                     detections_algeria = COALESCE(detections_algeria,0) + $2 WHERE id = $1`, [prod.id, r.nouvelles, r.alertes]);
    }
    merge(total, r);
  }
  return { ...total, granules: byGranule.size };
}

export async function availabilityFirms(sourceName: string) {
  const cred = await getCredentials('NASA_FIRMS');
  if (!cred) throw new ProviderError('MAP_KEY FIRMS non configurée');
  const src = sourceName.replace(/^FIRMS_/, '');
  const res = await providerFetch(`${config.firms.apiUrl}/api/data_availability/csv/${encodeURIComponent(cred.mapKey)}/${src}`, { label: 'FIRMS disponibilité', attempts: 2 });
  const text = (await res.text()).trim();
  const lines = text.split(/\r?\n/);
  const hdr = lines[0]?.split(',') ?? [];
  const row = lines[1]?.split(',') ?? [];
  const obj = Object.fromEntries(hdr.map((h, i) => [h.trim(), row[i]?.trim()]));
  return { disponible: !!obj.max_date, premiere_date: obj.min_date ?? null, derniere_date: obj.max_date ?? null, brut: lines.length > 1 ? undefined : text.slice(0, 160) };
}

export async function testFirms() {
  const cred = await getCredentials('NASA_FIRMS');
  if (!cred) throw new ProviderError('MAP_KEY FIRMS non configurée');
  const res = await providerFetch(`${config.firms.apiUrl}/mapserver/mapkey_status/?MAP_KEY=${encodeURIComponent(cred.mapKey)}`, { label: 'FIRMS MAP_KEY', attempts: 2 });
  const j: any = await res.json().catch(() => null);
  if (!j || j.transaction_limit === undefined) throw new ProviderError('FIRMS : MAP_KEY non reconnue');
  return `MAP_KEY valide : ${j.current_transactions ?? '?'} / ${j.transaction_limit} transactions sur ${j.transaction_interval ?? '10 minutes'}.`;
}
