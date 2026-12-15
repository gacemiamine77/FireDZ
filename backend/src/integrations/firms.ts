/**
 * Adaptateur NASA FIRMS (VIIRS / MODIS).
 *  - parseFirmsCsv : format CSV standard FIRMS (latitude, longitude, bright_ti4|brightness, scan, track,
 *    acq_date, acq_time, satellite, instrument, confidence, frp, daynight). Testé hors ligne.
 *  - ingestDetections : import manuel d'un CSV FIRMS. L'interrogation automatique de l'API est dans satellite/sources.ts.
 */
import { parse as parseCsv } from 'csv-parse/sync';
import { config } from '../config';
import { one, query } from '../database/pool';
import { getSetting, type SatelliteFilterSettings } from '../services/settings';
import { ingestObservation } from '../alerts/engine';

export interface Detection {
  source: string;
  externalId: string;
  satellite: string | null;
  sensor: string;
  observedAt: Date;
  lon: number;
  lat: number;
  confidenceRaw: string;
  confidenceNorm: number;
  brightnessK: number | null;
  frpMw: number | null;
  pixelSizeM: number;
  daynight: string | null;
}

export function normalizeConfidence(raw: string): number {
  const s = String(raw).trim().toLowerCase();
  if (s === 'l' || s === 'low') return 0.3;
  if (s === 'n' || s === 'nominal') return 0.6;
  if (s === 'h' || s === 'high') return 0.9;
  const n = Number(s);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n / 100)) : 0.5;
}

export function parseFirmsCsv(text: string, source = 'FIRMS'): Detection[] {
  const rows: any[] = parseCsv(text, { columns: true, skip_empty_lines: true, trim: true });
  const out: Detection[] = [];
  for (const r of rows) {
    const lat = Number(r.latitude);
    const lon = Number(r.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !r.acq_date) continue;
    const t = String(r.acq_time ?? '0').padStart(4, '0');
    const observedAt = new Date(`${r.acq_date}T${t.slice(0, 2)}:${t.slice(2, 4)}:00Z`);
    if (Number.isNaN(observedAt.getTime())) continue;
    const instrument = String(r.instrument ?? (r.bright_ti4 !== undefined ? 'VIIRS' : 'MODIS')).toUpperCase();
    const nominal = instrument.includes('VIIRS') ? 375 : 1000;
    const scan = Number(r.scan) || 1;
    const track = Number(r.track) || 1;
    out.push({
      source,
      externalId: `${lat.toFixed(5)}_${lon.toFixed(5)}_${r.acq_date}_${t}_${r.satellite ?? ''}`,
      satellite: r.satellite ?? null,
      sensor: instrument,
      observedAt,
      lon,
      lat,
      confidenceRaw: String(r.confidence ?? ''),
      confidenceNorm: normalizeConfidence(r.confidence ?? ''),
      brightnessK: Number(r.bright_ti4 ?? r.brightness) || null,
      frpMw: Number(r.frp) || null,
      pixelSizeM: Math.round(nominal * Math.max(scan, track)),
      daynight: r.daynight ?? null,
    });
  }
  return out;
}

export interface IngestReport {
  recues: number;
  nouvelles: number;
  doublons: number;
  alertes: number;
  filtrees: { confiance_faible: number; hors_zone: number };
}

/** Enregistre les détections (idempotent) et transmet au moteur d'alertes celles qui passent le filtre. */
export async function ingestDetections(dets: Detection[], isDemo = false): Promise<IngestReport> {
  const f = await getSetting<SatelliteFilterSettings>('satellite_filter');
  const rep: IngestReport = { recues: dets.length, nouvelles: 0, doublons: 0, alertes: 0, filtrees: { confiance_faible: 0, hors_zone: 0 } };
  for (const d of dets) {
    const row = await one(
      `INSERT INTO satellite_detections (source, external_id, satellite, sensor, observed_at, geom, confidence, confidence_norm,
          brightness_k, frp_mw, pixel_size_m, daynight, in_forest, is_demo)
       VALUES ($1,$2,$3,$4,$5,ST_SetSRID(ST_MakePoint($6,$7),4326),$8,$9,$10,$11,$12,$13,
          EXISTS (SELECT 1 FROM forest_massifs fm WHERE ST_Intersects(fm.geom, ST_SetSRID(ST_MakePoint($6,$7),4326))), $14)
       ON CONFLICT (source, external_id) DO NOTHING
       RETURNING id, in_forest,
         (SELECT ST_Distance(fm.geom::geography, ST_SetSRID(ST_MakePoint($6,$7),4326)::geography) FROM forest_massifs fm
           ORDER BY fm.geom <-> ST_SetSRID(ST_MakePoint($6,$7),4326) LIMIT 1) AS forest_m`,
      [d.source, d.externalId, d.satellite, d.sensor, d.observedAt, d.lon, d.lat, d.confidenceRaw, d.confidenceNorm,
       d.brightnessK, d.frpMw, d.pixelSizeM, d.daynight, isDemo],
    );
    if (!row) { rep.doublons++; continue; }
    rep.nouvelles++;
    if (d.confidenceNorm < f.min_confidence) { rep.filtrees.confiance_faible++; continue; }
    const nearForest = row.forest_m !== null && row.forest_m <= f.alert_if_forest_within_m;
    if (!nearForest && d.lat < f.alert_north_of_lat) { rep.filtrees.hors_zone++; continue; }
    const r = await ingestObservation({
      sourceType: d.sensor.includes('VIIRS') ? 'satellite_viirs' : d.sensor.includes('MODIS') ? 'satellite_modis' : 'satellite_autre',
      sourceRef: String(row.id), observedAt: d.observedAt, lon: d.lon, lat: d.lat,
      uncertaintyM: Math.round(d.pixelSizeM * 0.71), confidence: d.confidenceNorm,
      description: `Anomalie thermique ${d.sensor}${d.satellite ? ' (' + d.satellite + ')' : ''}${d.frpMw ? `, FRP ${d.frpMw} MW` : ''}`,
      payload: { frp_mw: d.frpMw, brightness_k: d.brightnessK, confidence: d.confidenceRaw, pixel_m: d.pixelSizeM },
      isDemo, idempotencyKey: `sat:${d.source}:${d.externalId}`,
    });
    await query('UPDATE satellite_detections SET alert_id = $2 WHERE id = $1', [row.id, r.alertId]);
    rep.alertes++;
  }
  return rep;
}

// L'interrogation de l'API FIRMS (VIIRS/MODIS, plusieurs sources, latences) est faite par satellite/sources.ts.
