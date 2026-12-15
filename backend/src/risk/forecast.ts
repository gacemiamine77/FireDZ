/**
 * Prévisions météorologiques par station et FWI PRÉVU (J+1 à J+3).
 *
 * Principe :
 *  - les codes FFMC / DMC / DC partent du dernier FWI OBSERVÉ de la station (fwi_daily), jamais de valeurs inventées ;
 *  - chaque jour suivant est calculé avec la météo PRÉVUE à 12 h locale et la pluie prévue sur 24 h ;
 *  - les sources sont prises dans l'ordre de priorité réglé (défaut : saisie manuelle, ONM, Open-Meteo, autre API) ;
 *  - une donnée manquante (vent, humidité, pluie incomplète…) arrête la chaîne de la station : rien n'est complété en silence.
 */
import { NATIONAL_GRID, RISK_CLASS_LABELS } from '@fdz/shared';
import { createHash } from 'node:crypto';
import { one, query, type Db, pool } from '../database/pool';
import { getSetting } from '../services/settings';
import { qualityCheck } from '../services/weatherQc';
import { FWI_BREAKS, fwiDay } from './fwi';
import { idwGrid, NOON_UTC_HOUR } from './maps';

export const FORECAST_SOURCES = {
  manuel: 'Saisie manuelle (wilaya)',
  onm: 'ONM (envoi par clé d\'API)',
  open_meteo: 'Open-Meteo (source ouverte)',
  api: 'Autre fournisseur (clé d\'API)',
} as const;
export type ForecastSource = keyof typeof FORECAST_SOURCES;

export interface ForecastSettings {
  priorite_sources: ForecastSource[];
  horizon_jours: number;
  open_meteo: { actif: boolean; url: string; apikey?: string; modele: string; intervalle_h: number };
  simulation: { rayon_km: number };
}

export interface ForecastRow {
  valid_at: Date; pas_h?: number;
  temperature_c?: number | null; humidity_pct?: number | null; wind_speed_kmh?: number | null;
  wind_dir_deg?: number | null; gust_kmh?: number | null; precip_mm?: number | null;
}

/** Jour local (Algérie, UTC+1) d'un instant. */
export function localDay(d = new Date()) {
  return new Date(d.getTime() + 3600_000).toISOString().slice(0, 10);
}
export function addDays(day: string, n: number) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export const noonUtc = (day: string) => new Date(`${day}T${String(NOON_UTC_HOUR).padStart(2, '0')}:00:00Z`);

/**
 * Enregistre des prévisions (une émission). Une émission plus récente remplace l'ancienne pour la même échéance ;
 * une émission plus ancienne est ignorée. Contrôle qualité identique aux observations (bornes physiques).
 */
export async function upsertForecasts(stationId: string, rows: ForecastRow[], o: { source: ForecastSource; issuedAt: Date; modele?: string | null; userId?: string | null; isDemo?: boolean }, db: Db = pool) {
  const bounds = await getSetting('weather_qc', db);
  const rep = { recues: rows.length, enregistrees: 0, ignorees_plus_anciennes: 0, rejetees: 0, suspectes: 0 };
  for (const r of rows) {
    const qc = qualityCheck(r as any, bounds);
    const v = qc.cleaned as any;
    if (qc.flag === 'rejete') rep.rejetees++;
    else if (qc.flag === 'suspect' && (r.temperature_c != null || r.humidity_pct != null)) rep.suspectes++;
    const x = await one(
      `INSERT INTO weather_forecasts (station_id, source, issued_at, valid_at, pas_h, temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg,
          gust_kmh, precip_mm, modele, quality_flag, quality_notes, entered_by, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (station_id, source, valid_at, pas_h) DO UPDATE SET
          issued_at = EXCLUDED.issued_at, temperature_c = EXCLUDED.temperature_c, humidity_pct = EXCLUDED.humidity_pct,
          wind_speed_kmh = EXCLUDED.wind_speed_kmh, wind_dir_deg = EXCLUDED.wind_dir_deg, gust_kmh = EXCLUDED.gust_kmh,
          precip_mm = EXCLUDED.precip_mm, modele = EXCLUDED.modele, quality_flag = EXCLUDED.quality_flag,
          quality_notes = EXCLUDED.quality_notes, entered_by = EXCLUDED.entered_by, received_at = now(), is_demo = EXCLUDED.is_demo
        WHERE EXCLUDED.issued_at >= weather_forecasts.issued_at
       RETURNING id`,
      [stationId, o.source, o.issuedAt, r.valid_at, r.pas_h ?? 1, v.temperature_c ?? null, v.humidity_pct ?? null, v.wind_speed_kmh ?? null,
       v.wind_dir_deg ?? null, v.gust_kmh ?? null, v.precip_mm ?? null, o.modele ?? null, qc.flag, JSON.stringify(qc.notes), o.userId ?? null, o.isDemo ?? false], db);
    if (x) rep.enregistrees++; else rep.ignorees_plus_anciennes++;
  }
  return rep;
}

export type NoonInputs = {
  temp: number; rh: number; wind: number; wind_dir: number | null; rain: number;
  source: ForecastSource; issued_at: string; modele: string | null; detail: string;
};

/**
 * Entrées du FWI d'un jour prévu pour une station : 12 h locale (± 1 h) et pluie des 24 h précédentes.
 * Une source n'est retenue que si elle fournit TOUT (température, humidité, vent, pluie couvrant 24 h).
 */
export async function forecastNoonInputs(stationId: string, day: string, priority: ForecastSource[], db: Db = pool): Promise<{ ok: NoonInputs } | { manque: string }> {
  const noon = noonUtc(day);
  const reasons: string[] = [];
  for (const src of priority) {
    const at = await one(
      `SELECT valid_at, issued_at, temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg, modele FROM weather_forecasts
        WHERE station_id = $1 AND source = $2 AND quality_flag <> 'rejete' AND valid_at BETWEEN $3::timestamptz - interval '1 hour' AND $3::timestamptz + interval '1 hour'
          AND temperature_c IS NOT NULL AND humidity_pct IS NOT NULL AND wind_speed_kmh IS NOT NULL
        ORDER BY abs(extract(epoch FROM valid_at - $3::timestamptz)), pas_h DESC LIMIT 1`, [stationId, src, noon], db);
    if (!at) { reasons.push(`${src} : pas de prévision complète à 12 h`); continue; }
    // pluie : cumul journalier saisi à 12 h, sinon somme de pas réguliers couvrant exactement les 24 h
    const daily = await one(
      `SELECT precip_mm FROM weather_forecasts WHERE station_id = $1 AND source = $2 AND pas_h = 24 AND valid_at = $3 AND precip_mm IS NOT NULL`, [stationId, src, noon], db);
    let rain: number | null = daily ? Number(daily.precip_mm) : null;
    let rainDetail = 'cumul 24 h prévu';
    if (rain === null) {
      const steps = await query(
        `SELECT pas_h, count(*)::int n, sum(precip_mm) s FROM weather_forecasts
          WHERE station_id = $1 AND source = $2 AND pas_h < 24 AND precip_mm IS NOT NULL
            AND valid_at > $3::timestamptz - interval '24 hours' AND valid_at <= $3::timestamptz
          GROUP BY pas_h`, [stationId, src, noon], db);
      const full = steps.find((x) => x.n * x.pas_h >= 24);
      if (full) { rain = Number(full.s); rainDetail = `somme de ${full.n} pas de ${full.pas_h} h`; }
    }
    if (rain === null) { reasons.push(`${src} : pluie des 24 h incomplète`); continue; }
    return {
      ok: {
        temp: Number(at.temperature_c), rh: Number(at.humidity_pct), wind: Number(at.wind_speed_kmh),
        wind_dir: at.wind_dir_deg == null ? null : Number(at.wind_dir_deg), rain,
        source: src, issued_at: new Date(at.issued_at).toISOString(), modele: at.modele, detail: rainDetail,
      },
    };
  }
  return { manque: reasons.join(' ; ') || 'aucune source' };
}

/**
 * Calcule le FWI prévu de toutes les stations jusqu'à J+horizon. Point de départ : dernier FWI observé
 * (au plus tard hier). Sans ancrage observé récent, la station est ignorée (pas de codes de démarrage
 * déguisés en prévision).
 */
export async function computeFwiForecast(now = new Date(), db: Db = pool) {
  const st = await getSetting<ForecastSettings>('meteo_previsions', db);
  const today = localDay(now);
  const last = addDays(today, st.horizon_jours);
  const stations = await query(`SELECT id, code, is_demo FROM weather_stations WHERE status <> 'hors_service'`, [], db);
  const rep = { jour: today, jusqu_a: last, stations: 0, jours_calcules: 0, sans_ancrage: [] as string[], incompletes: [] as { station: string; jour: string; manque: string }[] };
  for (const s of stations) {
    const base = await one(`SELECT day::text d, ffmc, dmc, dc FROM fwi_daily WHERE station_id = $1 AND day <= $2 ORDER BY day DESC LIMIT 1`, [s.id, today], db);
    if (!base || base.d < addDays(today, -1)) {
      rep.sans_ancrage.push(s.code);
      await query(`DELETE FROM fwi_forecast WHERE station_id = $1`, [s.id], db);
      continue;
    }
    let prev = { ffmc: Number(base.ffmc), dmc: Number(base.dmc), dc: Number(base.dc) };
    const keep: string[] = [];
    for (let d = addDays(base.d, 1); d <= last; d = addDays(d, 1)) {
      const inp = await forecastNoonInputs(s.id, d, st.priorite_sources, db);
      if ('manque' in inp) { rep.incompletes.push({ station: s.code, jour: d, manque: inp.manque }); break; }
      const x = inp.ok;
      const r = fwiDay({ temp: x.temp, rh: x.rh, wind: x.wind, rain: x.rain, month: Number(d.slice(5, 7)) }, prev);
      const lead = Math.round((Date.parse(d) - Date.parse(today)) / 86400_000);
      await query(
        `INSERT INTO fwi_forecast (station_id, valid_day, base_day, lead_days, source, issued_at, temp_c, rh_pct, wind_kmh, rain_24h_mm,
            ffmc, dmc, dc, isi, bui, fwi, inputs, is_demo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
         ON CONFLICT (station_id, valid_day) DO UPDATE SET base_day = EXCLUDED.base_day, lead_days = EXCLUDED.lead_days, source = EXCLUDED.source,
            issued_at = EXCLUDED.issued_at, temp_c = EXCLUDED.temp_c, rh_pct = EXCLUDED.rh_pct, wind_kmh = EXCLUDED.wind_kmh,
            rain_24h_mm = EXCLUDED.rain_24h_mm, ffmc = EXCLUDED.ffmc, dmc = EXCLUDED.dmc, dc = EXCLUDED.dc, isi = EXCLUDED.isi,
            bui = EXCLUDED.bui, fwi = EXCLUDED.fwi, inputs = EXCLUDED.inputs, computed_at = now(), is_demo = EXCLUDED.is_demo`,
        [s.id, d, base.d, lead, x.source, x.issued_at, x.temp, x.rh, x.wind, x.rain, r.ffmc, r.dmc, r.dc, r.isi, r.bui, r.fwi,
         { pluie: x.detail, modele: x.modele, ancrage: `FWI observé du ${base.d}` }, s.is_demo], db);
      keep.push(d);
      prev = { ffmc: r.ffmc, dmc: r.dmc, dc: r.dc };
      rep.jours_calcules++;
    }
    // supprime ce qui n'est plus valable : jours déjà observés, ou au-delà d'une rupture de chaîne
    await query(`DELETE FROM fwi_forecast WHERE station_id = $1 AND NOT (valid_day::text = ANY($2::text[]))`, [s.id, keep], db);
    if (keep.length) rep.stations++;
  }
  return rep;
}

/**
 * Cartes de danger PRÉVUES pour J+1…J+horizon (≥ 3 stations). Une carte n'est refaite que si les valeurs
 * des stations ont changé ; l'ancienne carte de la même échéance et du même jour de calcul est remplacée.
 */
export async function generateForecastDangerMaps(now = new Date(), userId: string | null = null, db: Db = pool) {
  const st = await getSetting<ForecastSettings>('meteo_previsions', db);
  const today = localDay(now);
  const out: { echeance: string; jour: string; carte?: number; inchangee?: boolean; manque?: string }[] = [];
  for (let lead = 1; lead <= st.horizon_jours; lead++) {
    const day = addDays(today, lead);
    const rows = await query(
      `SELECT s.code, ST_X(s.geom) lon, ST_Y(s.geom) lat, f.fwi, f.source, f.base_day::text base, f.issued_at, f.is_demo
         FROM fwi_forecast f JOIN weather_stations s ON s.id = f.station_id WHERE f.valid_day = $1 ORDER BY s.code`, [day], db);
    if (rows.length < 3) { out.push({ echeance: `J+${lead}`, jour: day, manque: `FWI prévu pour ${rows.length} station(s) : au moins 3 sont nécessaires` }); continue; }
    const sig = createHash('sha1').update(JSON.stringify(rows.map((r) => [r.code, Math.round(Number(r.fwi) * 100), r.source, r.base]))).digest('hex');
    const ex = await one(`SELECT id, metadata->>'signature' sig FROM risk_maps WHERE kind = 'danger_prevu' AND valid_date = $1 AND base_date = $2 ORDER BY id DESC LIMIT 1`, [day, today], db);
    if (ex?.sig === sig) { out.push({ echeance: `J+${lead}`, jour: day, carte: ex.id, inchangee: true }); continue; }
    if (ex) await query(`DELETE FROM risk_maps WHERE kind = 'danger_prevu' AND valid_date = $1 AND base_date = $2`, [day, today], db);
    const isDemo = rows.every((r) => r.is_demo);
    const sources = [...new Set(rows.map((r) => r.source))];
    const r = await one(
      `INSERT INTO risk_maps (kind, valid_date, valid_from, valid_to, grid, "values", classes, metadata, created_by, is_demo, lead_days, base_date)
       VALUES ('danger_prevu', $1, $1::date + time '12:00', $1::date + interval '1 day' + time '12:00', $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [day, NATIONAL_GRID, idwGrid(rows), {
        breaks: FWI_BREAKS, labels: RISK_CLASS_LABELS, method: 'seuils fixes FWI (EFFIS, Europe)', calibrated: false, unit: 'FWI',
      }, {
        titre: `Danger météorologique PRÉVU (FWI) – J+${lead} (${day})`,
        prevision: true, echeance: `J+${lead}`, signature: sig, calcule_le: today,
        methode: 'FWI canadien (Van Wagner 1987) : codes du dernier jour observé, puis météo PRÉVUE à 12 h locale et pluie prévue sur 24 h ; interpolation inverse de la distance (puissance 2, rayon 150 km)',
        sources: sources.map((s) => FORECAST_SOURCES[s as ForecastSource] ?? s),
        resolution: `${NATIONAL_GRID.step}° (~5 km)`,
        stations: rows.map((x) => ({ code: x.code, fwi: Math.round(Number(x.fwi) * 10) / 10, source: x.source, ancrage: x.base })),
        limites: [
          'PRÉVISION : l\'incertitude croît avec l\'échéance ; la carte observée du jour fait foi.',
          'Seuils de classes européens (EFFIS) non calibrés pour l\'Algérie.',
          'Interpolation sans prise en compte du relief.',
          sources.includes('open_meteo') ? 'Open-Meteo : prévision de modèle au point de la station, non corrigée localement.' : null,
          isDemo ? 'Calculé à partir de données SYNTHÉTIQUES de démonstration.' : null,
        ].filter(Boolean),
      }, userId, isDemo, lead, today], db);
    out.push({ echeance: `J+${lead}`, jour: day, carte: r!.id });
  }
  return out;
}

/**
 * Météo horaire prévue près d'un point (station la plus proche ayant des prévisions dans le rayon), pour le
 * modèle de propagation : vent (vitesse, direction), température et humidité à chaque échéance.
 */
export async function forecastNear(lon: number, lat: number, from: Date, hours: number, db: Db = pool) {
  const st = await getSetting<ForecastSettings>('meteo_previsions', db);
  const until = new Date(from.getTime() + hours * 3600_000);
  const stations = await query(
    `SELECT s.id, s.code, s.nom, ST_Distance(s.geom::geography, ST_SetSRID(ST_MakePoint($1,$2),4326)::geography) / 1000 km
       FROM weather_stations s WHERE ST_DWithin(s.geom::geography, ST_SetSRID(ST_MakePoint($1,$2),4326)::geography, $3)
        AND EXISTS (SELECT 1 FROM weather_forecasts f WHERE f.station_id = s.id AND f.pas_h < 24 AND f.valid_at > $4 AND f.valid_at <= $5
                      AND f.wind_speed_kmh IS NOT NULL AND f.wind_dir_deg IS NOT NULL)
      ORDER BY km LIMIT 1`, [lon, lat, st.simulation.rayon_km * 1000, from, until], db);
  const s = stations[0];
  if (!s) return null;
  for (const src of st.priorite_sources) {
    const rows = await query(
      `SELECT valid_at, wind_speed_kmh, wind_dir_deg, temperature_c, humidity_pct, issued_at, modele FROM weather_forecasts
        WHERE station_id = $1 AND source = $2 AND pas_h < 24 AND quality_flag <> 'rejete' AND valid_at > $3 AND valid_at <= $4
          AND wind_speed_kmh IS NOT NULL AND wind_dir_deg IS NOT NULL ORDER BY valid_at`, [s.id, src, from, until], db);
    if (rows.length) {
      return {
        station: s.code, km: Number(s.km), source: src, issued_at: new Date(rows[0].issued_at).toISOString(), modele: rows[0].modele,
        points: rows.map((r) => ({
          at: new Date(r.valid_at).toISOString(), wind_speed_kmh: Number(r.wind_speed_kmh), wind_from_deg: Number(r.wind_dir_deg),
          temp_c: r.temperature_c == null ? null : Number(r.temperature_c), rh_pct: r.humidity_pct == null ? null : Number(r.humidity_pct),
        })),
      };
    }
  }
  return null;
}
