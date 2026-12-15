/**
 * Générateur météo SYNTHÉTIQUE pour les stations de démonstration (is_demo = true).
 * Cycle diurne estival plausible pour le Tell algérien, avec épisodes de sirocco aléatoires.
 * Ces valeurs ne sont PAS des observations réelles et sont marquées source = 'demo'.
 */
import { query } from '../database/pool';

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967295;
}

export function syntheticWeather(stationCode: string, altitude: number, t: Date) {
  const hourUtc = t.getUTCHours() + t.getUTCMinutes() / 60;
  const local = (hourUtc + 1) % 24;
  const diurnal = Math.cos(((local - 15) / 24) * 2 * Math.PI); // max vers 15 h
  const dayKey = `${stationCode}:${t.toISOString().slice(0, 10)}`;
  const sirocco = hash(dayKey) > 0.75; // ~1 jour sur 4
  const noise = (k: string) => hash(`${stationCode}:${t.toISOString()}:${k}`) - 0.5;
  const base = 27 - altitude * 0.0065 + (sirocco ? 8 : 0);
  const temperature = base + 7 * diurnal + noise('t') * 1.5;
  const humidity = Math.max(8, Math.min(98, (sirocco ? 22 : 50) - 22 * diurnal + noise('h') * 8));
  const wind = Math.max(0, (sirocco ? 30 : 14) + 9 * diurnal + noise('w') * 8);
  return {
    temperature_c: Math.round(temperature * 10) / 10,
    humidity_pct: Math.round(humidity),
    wind_speed_kmh: Math.round(wind),
    wind_dir_deg: Math.round((sirocco ? 180 : 300) + noise('d') * 60 + 360) % 360,
    gust_kmh: Math.round(wind * (1.35 + Math.abs(noise('g')))),
    precip_mm: 0,
    pressure_hpa: Math.round((1013 - altitude * 0.12 + noise('p') * 4) * 10) / 10,
  };
}

/** Insère les observations synthétiques horaires manquantes jusqu'à `until` (idempotent). */
export async function fillDemoWeather(fromHoursAgo: number, until = new Date()) {
  const stations = await query(`SELECT id, code, COALESCE(altitude_m, 300) alt FROM weather_stations WHERE is_demo = true AND status <> 'hors_service'`);
  let n = 0;
  const end = new Date(Math.floor(until.getTime() / 3600_000) * 3600_000);
  for (const s of stations) {
    for (let h = fromHoursAgo; h >= 0; h--) {
      const t = new Date(end.getTime() - h * 3600_000);
      const w = syntheticWeather(s.code, s.alt, t);
      const r = await query(
        `INSERT INTO weather_observations (station_id, observed_at, received_at, processed_at, temperature_c, humidity_pct, wind_speed_kmh,
            wind_dir_deg, gust_kmh, precip_mm, pressure_hpa, quality_flag, source, is_demo)
         VALUES ($1,$2,$2,$2,$3,$4,$5,$6,$7,$8,$9,'ok','demo',true) ON CONFLICT DO NOTHING RETURNING id`,
        [s.id, t, w.temperature_c, w.humidity_pct, w.wind_speed_kmh, w.wind_dir_deg, w.gust_kmh, w.precip_mm, w.pressure_hpa]);
      n += r.length;
    }
    await query(`UPDATE weather_stations SET last_seen_at = $2, status = CASE WHEN status='hors_ligne' THEN 'operationnel' ELSE status END
                  WHERE id = $1 AND code NOT LIKE '%-HS'`, [s.id, end]);
  }
  return n;
}

/**
 * Prévisions SYNTHÉTIQUES de démonstration (pas horaires, de la veille à J+4) pour les stations de démonstration.
 * Source « api », modèle explicitement nommé « prévision SYNTHÉTIQUE », is_demo = true : jamais présentées comme ONM.
 */
export async function fillDemoForecasts(now = new Date()) {
  const { upsertForecasts } = await import('../risk/forecast');
  const stations = await query(`SELECT id, code, COALESCE(altitude_m, 300) alt FROM weather_stations WHERE is_demo = true AND status <> 'hors_service'`);
  const issued = new Date(Math.floor(now.getTime() / (6 * 3600_000)) * 6 * 3600_000); // une « émission » toutes les 6 h
  const t0 = Date.parse(`${new Date(now.getTime() - 86400_000).toISOString().slice(0, 10)}T00:00:00Z`);
  let n = 0;
  for (const s of stations) {
    const rows = [];
    for (let h = 1; h <= 24 * 5; h++) {
      const t = new Date(t0 + h * 3600_000);
      const w = syntheticWeather(s.code, s.alt, t);
      rows.push({ valid_at: t, pas_h: 1, temperature_c: w.temperature_c, humidity_pct: w.humidity_pct, wind_speed_kmh: w.wind_speed_kmh,
        wind_dir_deg: w.wind_dir_deg, gust_kmh: w.gust_kmh, precip_mm: w.precip_mm });
    }
    n += (await upsertForecasts(s.id, rows, { source: 'api', issuedAt: issued, modele: 'prévision SYNTHÉTIQUE (démonstration)', isDemo: true })).enregistrees;
  }
  return n;
}
