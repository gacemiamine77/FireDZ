/**
 * Chaîne commune d'enregistrement des détections satellitaires quasi temps réel :
 *   produit (fichier/granule) → détections géolocalisées → filtrage (confiance, zone forestière)
 *   → historique PostGIS → moteur d'alertes (jamais de confirmation automatique) → diffusion temps réel.
 * Appartenance au territoire : frontière nationale (OpenStreetMap, tampon 2 km) si chargée ; sinon emprise rectangulaire
 * (le filtre forestier – massifs situés en Algérie – écarte alors les détections des pays voisins).
 * Chaque détection porte quatre horodatages : acquisition, publication fournisseur (si connue),
 * réception par la plateforme, fin de traitement ; les délais réels en sont déduits.
 */
import { one, query } from '../database/pool';
import { getSetting } from '../services/settings';
import { ingestObservation } from '../alerts/engine';
import { emit } from '../realtime/io';
import type { SourceType } from '@fdz/shared';

export interface NrtSettings {
  forest_buffer_m: Record<string, number>;
  min_fire_probability_mtg_fir: number;
  min_confidence_firms: number;
  min_confidence_lsasaf: number;
  cluster_distance_m: number;
  alert_only_in_forest: boolean;
  geo_pixel_stretch: number;
  stale_after_min: Record<string, number>;
  max_products_per_poll: number;
  initial_lookback_min: number;
}

export async function nrtSettings(): Promise<NrtSettings> {
  const s = await getSetting<Partial<NrtSettings>>('satellite_nrt');
  return {
    forest_buffer_m: { EUMETSAT_MTG_FIR: 2000, LSASAF_MTG_FRP: 1000, FIRMS: 500, ...(s.forest_buffer_m ?? {}) },
    min_fire_probability_mtg_fir: s.min_fire_probability_mtg_fir ?? 50,
    min_confidence_firms: s.min_confidence_firms ?? 0.3,
    min_confidence_lsasaf: s.min_confidence_lsasaf ?? 0.5,
    cluster_distance_m: s.cluster_distance_m ?? 3000,
    alert_only_in_forest: s.alert_only_in_forest ?? true,
    geo_pixel_stretch: s.geo_pixel_stretch ?? 1.4,
    stale_after_min: { EUMETSAT_MTG_FIR: 40, LSASAF_MTG_FRP: 60, FIRMS: 720, ...(s.stale_after_min ?? {}) },
    max_products_per_poll: s.max_products_per_poll ?? 12,
    initial_lookback_min: s.initial_lookback_min ?? 60,
  };
}

export const familyOf = (source: string) => (source.startsWith('FIRMS') ? 'FIRMS' : source);

export interface NrtDetection {
  externalId: string;
  sensor: string;                 // FCI, VIIRS, MODIS
  satellite: string | null;
  observedAt: Date;
  lat: number;
  lon: number;
  confidenceRaw?: string | null;
  confidenceNorm?: number | null; // 0–1 ou null si le produit n'en fournit pas
  fireProbability?: number | null;
  frpMw?: number | null;
  frpUncertaintyMw?: number | null;
  brightnessK?: number | null;
  pixelSizeM: number;
  pixelCount?: number;
  daynight?: string | null;
  footprint?: number[][] | null;  // anneau [lon, lat]
  fireClass?: string | null;
}

export interface ProductMeta {
  productId: string;
  fileName?: string | null;
  sensingStart?: Date | null;
  sensingEnd?: Date | null;
  publishedAt?: Date | null;
  isDemo?: boolean;
}

export interface NrtReport {
  produit?: string;
  recues: number;
  nouvelles: number;
  doublons: number;
  alertes: number;
  decisions: Record<string, number>;
  delai_reception_s?: number | null;
}

const emptyReport = (): NrtReport => ({ recues: 0, nouvelles: 0, doublons: 0, alertes: 0, decisions: {} });

export function sourceTypeOf(source: string, sensor: string): SourceType {
  if (source.includes('MTG') || sensor === 'FCI') return 'satellite_mtg';
  if (sensor.includes('VIIRS')) return 'satellite_viirs';
  if (sensor.includes('MODIS')) return 'satellite_modis';
  return 'satellite_autre';
}

/** Enregistre (ou retrouve) un produit. Renvoie null s'il a déjà été traité (idempotence). */
export async function registerProduct(source: string, m: ProductMeta, reprocessable = false) {
  const row = await one(
    `INSERT INTO satellite_products (source, product_id, file_name, sensing_start, sensing_end, published_at, is_demo)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (source, product_id) DO UPDATE SET published_at = COALESCE(satellite_products.published_at, EXCLUDED.published_at)
     RETURNING id, status, attempts`,
    [source, m.productId, m.fileName ?? null, m.sensingStart ?? null, m.sensingEnd ?? null, m.publishedAt ?? null, m.isDemo ?? false],
  );
  if (!reprocessable && (row.status === 'traite' || row.status === 'ignore')) return null;
  if (row.status === 'echec' && row.attempts >= 3) return null; // abandon après 3 échecs (visible dans l'interface)
  return row as { id: number; status: string; attempts: number };
}

export async function markProduct(id: number, patch: Record<string, unknown>) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}${k === 'quality' ? '::jsonb' : ''}`).join(', ');
  await query(`UPDATE satellite_products SET ${sets} WHERE id = $1`, [id, ...keys.map((k) => (k === 'quality' ? JSON.stringify(patch[k]) : patch[k]))]);
}

/**
 * Enregistre les détections d'un produit et alimente le moteur d'alertes.
 * receivedAt = instant de réception du produit par la plateforme (téléchargement terminé).
 */
export async function storeDetections(
  source: string, productRef: number | null, dets: NrtDetection[],
  opts: { receivedAt: Date; publishedAt?: Date | null; isDemo?: boolean },
): Promise<NrtReport> {
  const s = await nrtSettings();
  const fam = familyOf(source);
  const buffer = s.forest_buffer_m[fam] ?? 1000;
  const rep = emptyReport();
  rep.recues = dets.length;
  const bump = (k: string) => { rep.decisions[k] = (rep.decisions[k] ?? 0) + 1; };

  for (const d of dets) {
    const pt = 'ST_SetSRID(ST_MakePoint($6::float8,$7::float8),4326)';
    const row = await one(
      `WITH f AS (SELECT ST_Distance(fm.geom::geography, ${pt}::geography) AS m FROM forest_massifs fm ORDER BY fm.geom <-> ${pt} LIMIT 1),
            dz AS (SELECT CASE WHEN EXISTS (SELECT 1 FROM national_boundary)
                             THEN EXISTS (SELECT 1 FROM national_boundary nb WHERE ST_DWithin(nb.geom::geography, ${pt}::geography, 2000))
                             ELSE true END AS in_dz)
       INSERT INTO satellite_detections (source, source_name, external_id, satellite, sensor, observed_at, geom, confidence, confidence_norm,
          brightness_k, frp_mw, pixel_size_m, daynight, in_forest, is_demo, product_ref, published_at, received_at,
          forest_distance_m, fire_probability, frp_uncertainty_mw, pixel_count, footprint,
          delay_publication_s, delay_reception_s)
       VALUES ($1,$1,$2,$3,$4,$5,${pt},$8,$9,$10,$11,$12,$13,
          COALESCE((SELECT m FROM f),1e9) <= $14::float8, $15, $16, $17::timestamptz, $18::timestamptz,
          (SELECT m FROM f), $19, $20, $21, CASE WHEN $22::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($22::text),4326) END,
          CASE WHEN $17::timestamptz IS NULL THEN NULL ELSE EXTRACT(EPOCH FROM ($17::timestamptz - $5::timestamptz))::int END,
          EXTRACT(EPOCH FROM ($18::timestamptz - $5::timestamptz))::int)
       ON CONFLICT (source, external_id) DO NOTHING
       RETURNING id, forest_distance_m, (SELECT in_dz FROM dz) AS in_dz`,
      [source, d.externalId, d.satellite, d.sensor, d.observedAt, d.lon, d.lat, d.confidenceRaw ?? null, d.confidenceNorm ?? null,
       d.brightnessK ?? null, d.frpMw ?? null, Math.round(d.pixelSizeM), d.daynight ?? null, buffer, opts.isDemo ?? false,
       productRef, opts.publishedAt ?? null, opts.receivedAt, d.fireProbability ?? null, d.frpUncertaintyMw ?? null, d.pixelCount ?? 1,
       d.footprint ? JSON.stringify({ type: 'Polygon', coordinates: [d.footprint] }) : null],
    );
    if (!row) { rep.doublons++; continue; }
    rep.nouvelles++;

    // Décision (explicable, enregistrée avec la détection)
    let decision = 'alerte';
    if (!row.in_dz) decision = 'hors_algerie';
    else if (source === 'EUMETSAT_MTG_FIR' && (d.fireProbability ?? 0) < s.min_fire_probability_mtg_fir) decision = 'confiance_faible';
    else if (fam === 'FIRMS' && (d.confidenceNorm ?? 0) < s.min_confidence_firms) decision = 'confiance_faible';
    else if (source === 'LSASAF_MTG_FRP' && d.confidenceNorm != null && d.confidenceNorm < s.min_confidence_lsasaf) decision = 'confiance_faible';
    else if (s.alert_only_in_forest && (row.forest_distance_m == null || Number(row.forest_distance_m) > buffer)) decision = 'hors_foret';

    let alertId: string | null = null;
    if (decision === 'alerte') {
      const stretch = sourceTypeOf(source, d.sensor) === 'satellite_mtg' ? s.geo_pixel_stretch : 1;
      const conf = d.confidenceNorm ?? (d.fireProbability != null ? d.fireProbability / 100 : 0.5);
      const parts = [
        `Anomalie thermique ${d.sensor}${d.satellite ? ` (${d.satellite})` : ''}`,
        d.fireProbability != null ? `probabilité de feu ${Math.round(d.fireProbability)} %` : null,
        d.frpMw != null ? `FRP ${Math.round(d.frpMw * 10) / 10} MW` : null,
        (d.pixelCount ?? 1) > 1 ? `${d.pixelCount} pixels` : null,
        `acquise à ${d.observedAt.toISOString().slice(11, 16)} UTC, reçue ${Math.round((opts.receivedAt.getTime() - d.observedAt.getTime()) / 60000)} min plus tard`,
      ].filter(Boolean);
      const r = await ingestObservation({
        sourceType: sourceTypeOf(source, d.sensor), sourceRef: String(row.id), observedAt: d.observedAt, lon: d.lon, lat: d.lat,
        uncertaintyM: Math.round(d.pixelSizeM * 0.71 * stretch), confidence: Math.max(0, Math.min(1, conf)),
        description: parts.join(', '),
        payload: {
          source, frp_mw: d.frpMw ?? null, fire_probability: d.fireProbability ?? null, pixel_m: d.pixelSizeM, pixel_count: d.pixelCount ?? 1,
          observed_at: d.observedAt, published_at: opts.publishedAt ?? null, received_at: opts.receivedAt, forest_distance_m: row.forest_distance_m,
        },
        isDemo: opts.isDemo ?? false, idempotencyKey: `sat:${source}:${d.externalId}`,
      });
      alertId = r.alertId;
      rep.alertes++;
    }
    bump(decision);
    await query(
      `UPDATE satellite_detections SET alert_id = $2, alert_decision = $3, processed_at = now(),
              delay_processing_s = EXTRACT(EPOCH FROM (now() - observed_at))::int,
              border_distance_m = CASE WHEN $3 = 'hors_algerie'
                THEN (SELECT min(ST_Distance(nb.geom::geography, satellite_detections.geom::geography)) FROM national_boundary nb) END
        WHERE id = $1`,
      [row.id, alertId, decision],
    );
  }
  if (rep.nouvelles) emit('satellite:detections', { source, nouvelles: rep.nouvelles, alertes: rep.alertes });
  return rep;
}
