/**
 * Connecteur Open-Meteo (prévisions de modèles numériques, accès ouvert) : https://open-meteo.com/en/docs
 *
 * - Une requête par lot de 50 stations (coordonnées séparées par des virgules) ; variables horaires à 2 m / 10 m.
 * - Heures en GMT ; « precipitation » = cumul de l'heure précédente (pas de 1 h).
 * - past_days=1 : la veille est incluse pour disposer de la pluie des 24 h précédant 12 h aujourd'hui.
 * - Date d'émission : Open-Meteo ne la fournit pas dans la réponse ; on enregistre la date de récupération.
 * - Licence : usage non commercial gratuit (attribution requise) ; l'usage commercial exige une clé
 *   (OPEN_METEO_API_KEY, serveur « customer-api ») ; l'auto-hébergement est possible (adresse réglable).
 */
import { config } from '../config';
import { query } from '../database/pool';
import { getSetting } from '../services/settings';
import { upsertForecasts, type ForecastSettings } from '../risk/forecast';

const HOURLY = ['temperature_2m', 'relative_humidity_2m', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'precipitation'];

export function openMeteoUrl(base: string, pts: { lat: number; lon: number }[], days: number, modele = '', apiKey = '') {
  const u = new URL(base);
  u.searchParams.set('latitude', pts.map((p) => p.lat.toFixed(4)).join(','));
  u.searchParams.set('longitude', pts.map((p) => p.lon.toFixed(4)).join(','));
  u.searchParams.set('hourly', HOURLY.join(','));
  u.searchParams.set('wind_speed_unit', 'kmh');
  u.searchParams.set('timezone', 'GMT');
  u.searchParams.set('past_days', '1');
  u.searchParams.set('forecast_days', String(days));
  if (modele) u.searchParams.set('models', modele);
  if (apiKey) u.searchParams.set('apikey', apiKey);
  return u.toString();
}

/** Récupère les prévisions de toutes les stations en service et les enregistre (source « open_meteo »). */
export async function fetchOpenMeteo(now = new Date()) {
  const st = await getSetting<ForecastSettings>('meteo_previsions');
  const om = st.open_meteo;
  const stations = await query(
    `SELECT id, code, ST_X(geom) lon, ST_Y(geom) lat, is_demo FROM weather_stations WHERE status <> 'hors_service' ORDER BY code`);
  const rep = { stations: stations.length, enregistrees: 0, ignorees_plus_anciennes: 0, rejetees: 0, erreurs: [] as string[] };
  for (let i = 0; i < stations.length; i += 50) {
    const batch = stations.slice(i, i + 50);
    const url = openMeteoUrl(om.url, batch, st.horizon_jours + 1, om.modele, config.openMeteo.apiKey);
    const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    const text = await r.text();
    if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status} : ${text.slice(0, 200)}`);
    const body = JSON.parse(text);
    const list = Array.isArray(body) ? body : [body];
    if (list.length !== batch.length) throw new Error(`Open-Meteo : ${list.length} réponse(s) pour ${batch.length} station(s)`);
    for (const [k, s] of batch.entries()) {
      const h = list[k]?.hourly;
      if (!h?.time?.length) { rep.erreurs.push(`${s.code} : réponse sans données horaires`); continue; }
      const rows = h.time.map((t: string, j: number) => ({
        valid_at: new Date(t.endsWith('Z') ? t : `${t}Z`), pas_h: 1,
        temperature_c: h.temperature_2m?.[j] ?? null, humidity_pct: h.relative_humidity_2m?.[j] ?? null,
        wind_speed_kmh: h.wind_speed_10m?.[j] ?? null, wind_dir_deg: h.wind_direction_10m?.[j] ?? null,
        gust_kmh: h.wind_gusts_10m?.[j] ?? null, precip_mm: h.precipitation?.[j] ?? null,
      }));
      const x = await upsertForecasts(s.id, rows, { source: 'open_meteo', issuedAt: now, modele: om.modele || 'open-meteo (meilleur modèle disponible)', isDemo: false });
      rep.enregistrees += x.enregistrees; rep.ignorees_plus_anciennes += x.ignorees_plus_anciennes; rep.rejetees += x.rejetees;
    }
  }
  return { ...rep, nouvelles: rep.enregistrees };
}
