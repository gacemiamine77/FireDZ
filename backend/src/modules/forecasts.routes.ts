/**
 * Prévisions météorologiques par station et FWI prévu.
 *   GET  /api/previsions/etat                 sources, réglages, état des connecteurs, dernières réceptions
 *   GET  /api/previsions/stations?wilaya=     stations du territoire : prévision retenue à 12 h et FWI prévu J+1…J+3
 *   GET  /api/previsions/stations/:id         détail : toutes les sources et échéances, FWI observé et prévu
 *   PUT  /api/previsions/stations/:id/jours   saisie manuelle (12 h locale + pluie 24 h) pour un ou plusieurs jours
 *   POST /api/previsions/import-csv           import d'un fichier de prévisions (ONM ou saisie hors ligne)
 *   POST /api/previsions/calculer             recalcul immédiat du FWI prévu et des cartes prévues
 *   PUT  /api/previsions/reglages             priorité des sources, horizon, Open-Meteo
 *   POST /api/previsions/open-meteo           récupération immédiate depuis Open-Meteo
 */
import { parse as parseCsv } from 'csv-parse/sync';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { ah, HttpError, parse } from '../api/http';
import { one, query } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { emit } from '../realtime/io';
import { audit } from '../services/audit';
import { getSetting, invalidateSettings } from '../services/settings';
import { decisionWilaya, scopeOf, territoryParam, wilayaCond } from '../services/territory';
import { fetchOpenMeteo } from '../integrations/openMeteo';
import {
  FORECAST_SOURCES, addDays, computeFwiForecast, forecastNoonInputs, generateForecastDangerMaps, localDay, noonUtc, upsertForecasts,
  type ForecastSettings, type ForecastSource,
} from '../risk/forecast';

export const forecastsRouter = Router();
const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

forecastsRouter.param('id', territoryParam('SELECT wilaya_code w FROM weather_stations WHERE id::text = $1', 'Station'));

/** Une saisie ou un import ne vaut que pour les stations de sa propre wilaya (compte territorial). */
async function assertOwnStation(req: any, wilaya: number | null, code: string) {
  const own = await decisionWilaya(req);
  if (own !== null && wilaya !== own) throw new HttpError(403, `Station ${code} : hors de votre wilaya (saisie réservée à la wilaya ${own})`);
}

forecastsRouter.get('/etat', requirePerm('resources.read'), ah(async (_req, res) => {
  const st = await getSetting<ForecastSettings>('meteo_previsions');
  const recues = await query(
    `SELECT source, count(*)::int n, max(issued_at) derniere_emission, max(received_at) derniere_reception, max(valid_at) derniere_echeance
       FROM weather_forecasts WHERE valid_at > now() - interval '1 day' GROUP BY source`);
  const connecteurs = await query(`SELECT * FROM connector_status WHERE name IN ('Open-Meteo', 'ONM – prévisions reçues', 'Fournisseur – prévisions reçues')`);
  const cartes = await query(
    `SELECT id, valid_date::text jour, lead_days, base_date::text calcule_le, created_at, is_demo FROM risk_maps
      WHERE kind = 'danger_prevu' AND base_date = (SELECT max(base_date) FROM risk_maps WHERE kind = 'danger_prevu') ORDER BY lead_days`);
  res.json({ reglages: st, sources: FORECAST_SOURCES, recues, connecteurs, cartes, aujourd_hui: localDay() });
}));

forecastsRouter.get('/stations', requirePerm('resources.read'), ah(async (req, res) => {
  const st = await getSetting<ForecastSettings>('meteo_previsions');
  const params: unknown[] = [];
  const conds = [wilayaCond(await scopeOf(req), 's.wilaya_code', params)];
  if (req.query.wilaya) { params.push(Number(req.query.wilaya)); conds.push(`s.wilaya_code = $${params.length}`); }
  const stations = await query(
    `SELECT s.id, s.code, s.nom, s.organisme, s.wilaya_code, w.nom_fr wilaya, s.status, s.is_demo,
            (SELECT json_build_object('jour', day::text, 'fwi', fwi) FROM fwi_daily f WHERE f.station_id = s.id ORDER BY day DESC LIMIT 1) fwi_observe,
            (SELECT json_agg(json_build_object('jour', valid_day::text, 'echeance', lead_days, 'fwi', round(fwi::numeric, 1), 'source', source) ORDER BY valid_day)
               FROM fwi_forecast f WHERE f.station_id = s.id) fwi_prevu
       FROM weather_stations s LEFT JOIN wilayas w ON w.code = s.wilaya_code
      WHERE ${conds.join(' AND ')} ORDER BY s.wilaya_code, s.code`, params);
  const today = localDay();
  const days = Array.from({ length: st.horizon_jours + 1 }, (_, i) => addDays(today, i));
  for (const s of stations as any[]) {
    s.jours = [];
    for (const d of days) {
      const r = await forecastNoonInputs(s.id, d, st.priorite_sources);
      s.jours.push('ok' in r ? { jour: d, ...r.ok } : { jour: d, manque: r.manque });
    }
  }
  res.json({ jours: days, stations });
}));

forecastsRouter.get('/stations/:id', requirePerm('resources.read'), ah(async (req, res) => {
  const s = await one(`SELECT id, code, nom, wilaya_code, is_demo FROM weather_stations WHERE id = $1`, [req.params.id]);
  if (!s) throw new HttpError(404, 'Station introuvable');
  res.json({
    station: s,
    previsions: await query(
      `SELECT source, issued_at, valid_at, pas_h, temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg, gust_kmh, precip_mm, modele, quality_flag, received_at,
              (SELECT full_name FROM users u WHERE u.id = f.entered_by) saisi_par
         FROM weather_forecasts f WHERE station_id = $1 AND valid_at > now() - interval '30 hours' ORDER BY valid_at, source`, [s.id]),
    fwi_observe: await query(`SELECT day::text jour, ffmc, dmc, dc, isi, bui, fwi, startup FROM fwi_daily WHERE station_id = $1 ORDER BY day DESC LIMIT 3`, [s.id]),
    fwi_prevu: await query(`SELECT valid_day::text jour, base_day::text ancrage, lead_days echeance, source, issued_at, temp_c, rh_pct, wind_kmh, rain_24h_mm, ffmc, dmc, dc, isi, bui, fwi, inputs
                              FROM fwi_forecast WHERE station_id = $1 ORDER BY valid_day`, [s.id]),
  });
}));

const DayInput = z.object({
  jour: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  temperature_c: z.number().min(-20).max(55), humidity_pct: z.number().min(1).max(100),
  wind_speed_kmh: z.number().min(0).max(200), wind_dir_deg: z.number().min(0).max(360).nullable().optional(),
  gust_kmh: z.number().min(0).max(250).nullable().optional(), precip_24h_mm: z.number().min(0).max(500),
});

/** Saisie manuelle : valeurs prévues à 12 h locale et pluie prévue sur les 24 h précédentes (aujourd'hui … J+horizon). */
forecastsRouter.put('/stations/:id/jours', requirePerm('forecasts.manage'), ah(async (req, res) => {
  const b = parse(z.object({ jours: z.array(DayInput).min(1).max(7), issued_at: z.coerce.date().optional() }), req.body);
  const s = await one(`SELECT id, code, wilaya_code, is_demo FROM weather_stations WHERE id = $1`, [req.params.id]);
  if (!s) throw new HttpError(404, 'Station introuvable');
  await assertOwnStation(req, s.wilaya_code, s.code);
  const st = await getSetting<ForecastSettings>('meteo_previsions');
  const today = localDay();
  for (const j of b.jours) {
    if (j.jour < today || j.jour > addDays(today, st.horizon_jours)) throw new HttpError(400, `${j.jour} : seuls aujourd'hui et les ${st.horizon_jours} jours suivants sont acceptés`);
  }
  const rep = await upsertForecasts(s.id, b.jours.map((j) => ({
    valid_at: noonUtc(j.jour), pas_h: 24, temperature_c: j.temperature_c, humidity_pct: j.humidity_pct, wind_speed_kmh: j.wind_speed_kmh,
    wind_dir_deg: j.wind_dir_deg ?? null, gust_kmh: j.gust_kmh ?? null, precip_mm: j.precip_24h_mm,
  })), { source: 'manuel', issuedAt: b.issued_at ?? new Date(), modele: 'saisie', userId: req.user!.id, isDemo: s.is_demo });
  await audit(req, 'forecast.manual', 'station', s.id, { jours: b.jours.map((j) => j.jour), ...rep });
  const calc = await recompute();
  res.json({ ...rep, fwi_prevu: calc.fwi });
}));

/**
 * Import CSV (séparateur , ou ;). Colonnes : station_code ; valid_at (ISO 8601) OU jour (AAAA-MM-JJ, = 12 h locale) ;
 * pas_h (1, 3, 6 ou 24 ; défaut 24 si « jour », 1 sinon) ; temperature_c ; humidity_pct ; wind_speed_kmh ; wind_dir_deg ;
 * gust_kmh ; precip_mm (cumul sur pas_h) ; source (manuel | onm ; défaut manuel) ; issued_at (défaut : maintenant) ; modele.
 */
forecastsRouter.post('/import-csv', requirePerm('forecasts.manage'), memUpload.single('file'), ah(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Fichier CSV manquant (champ "file")');
  const text = req.file.buffer.toString('utf8').replace(/^﻿/, '');
  const delimiter = text.split('\n')[0].includes(';') ? ';' : ',';
  const records: any[] = parseCsv(text, { columns: true, skip_empty_lines: true, trim: true, delimiter });
  const stations = new Map((await query('SELECT id, code, wilaya_code, is_demo FROM weather_stations')).map((s) => [s.code, s]));
  const num = (x: any) => (x === undefined || x === '' ? null : Number(String(x).replace(',', '.')));
  const groups = new Map<string, { st: any; source: ForecastSource; issued: Date; modele: string | null; rows: any[] }>();
  const rep = { lignes: records.length, enregistrees: 0, ignorees_plus_anciennes: 0, rejetees: 0, erreurs: [] as string[] };
  for (const [i, r] of records.entries()) {
    const line = `Ligne ${i + 2}`;
    const s = stations.get(r.station_code);
    if (!s) { rep.erreurs.push(`${line} : station inconnue ${r.station_code}`); continue; }
    try { await assertOwnStation(req, s.wilaya_code, s.code); } catch (e: any) { rep.erreurs.push(`${line} : ${e.message}`); continue; }
    const source = (r.source || 'manuel') as ForecastSource;
    if (!['manuel', 'onm'].includes(source)) { rep.erreurs.push(`${line} : source « ${r.source} » (manuel ou onm)`); continue; }
    const at = r.jour ? noonUtc(r.jour) : new Date(r.valid_at);
    if (Number.isNaN(at.getTime())) { rep.erreurs.push(`${line} : date invalide (valid_at ou jour)`); continue; }
    const pas = Number(r.pas_h || (r.jour ? 24 : 1));
    if (![1, 3, 6, 24].includes(pas)) { rep.erreurs.push(`${line} : pas_h doit valoir 1, 3, 6 ou 24`); continue; }
    const issued = r.issued_at ? new Date(r.issued_at) : new Date();
    if (Number.isNaN(issued.getTime())) { rep.erreurs.push(`${line} : issued_at invalide`); continue; }
    const key = `${s.code}|${source}|${issued.toISOString()}|${r.modele ?? ''}`;
    if (!groups.has(key)) groups.set(key, { st: s, source, issued, modele: r.modele || null, rows: [] });
    groups.get(key)!.rows.push({
      valid_at: at, pas_h: pas, temperature_c: num(r.temperature_c), humidity_pct: num(r.humidity_pct), wind_speed_kmh: num(r.wind_speed_kmh),
      wind_dir_deg: num(r.wind_dir_deg), gust_kmh: num(r.gust_kmh), precip_mm: num(r.precip_mm),
    });
  }
  for (const g of groups.values()) {
    const x = await upsertForecasts(g.st.id, g.rows, { source: g.source, issuedAt: g.issued, modele: g.modele, userId: req.user!.id, isDemo: g.st.is_demo });
    rep.enregistrees += x.enregistrees; rep.ignorees_plus_anciennes += x.ignorees_plus_anciennes; rep.rejetees += x.rejetees;
  }
  await audit(req, 'forecast.import_csv', 'weather_forecasts', null, { ...rep, erreurs: rep.erreurs.length });
  const calc = rep.enregistrees ? await recompute() : null;
  res.json({ ...rep, fwi_prevu: calc?.fwi ?? null });
}));

async function recompute() {
  const fwi = await computeFwiForecast();
  const cartes = await generateForecastDangerMaps();
  emit('layers:refresh', { at: new Date().toISOString() });
  return { fwi, cartes };
}

forecastsRouter.post('/calculer', requirePerm('forecasts.manage'), ah(async (req, res) => {
  const r = await recompute();
  await audit(req, 'forecast.compute', 'fwi_forecast', null, { stations: r.fwi.stations, cartes: r.cartes.map((c) => c.carte ?? c.manque) });
  res.json(r);
}));

const SettingsBody = z.object({
  priorite_sources: z.array(z.enum(Object.keys(FORECAST_SOURCES) as [ForecastSource, ...ForecastSource[]])).min(1)
    .refine((a) => new Set(a).size === a.length, 'Sources en double'),
  horizon_jours: z.number().int().min(1).max(5),
  open_meteo: z.object({ actif: z.boolean(), url: z.string().url(), modele: z.string().max(60), intervalle_h: z.number().int().min(1).max(24) }),
  simulation: z.object({ rayon_km: z.number().min(5).max(100) }),
});

forecastsRouter.put('/reglages', requirePerm('settings.manage'), ah(async (req, res) => {
  const b = parse(SettingsBody, req.body);
  await query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('meteo_previsions', $1, now())
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(b)]);
  invalidateSettings();
  await audit(req, 'settings.update', 'app_settings', 'meteo_previsions', b);
  res.json(b);
}));

forecastsRouter.post('/open-meteo', requirePerm('settings.manage'), ah(async (req, res) => {
  try {
    const r = await fetchOpenMeteo();
    await query(`INSERT INTO connector_status (name, configured, last_success_at, last_count) VALUES ('Open-Meteo', true, now(), $1)
                 ON CONFLICT (name) DO UPDATE SET configured = true, last_success_at = now(), last_count = $1, updated_at = now()`, [r.enregistrees]);
    await audit(req, 'forecast.open_meteo', 'weather_forecasts', null, r);
    res.json({ ...r, calcul: await recompute() });
  } catch (e: any) {
    await query(`INSERT INTO connector_status (name, configured, last_error_at, last_error) VALUES ('Open-Meteo', true, now(), $1)
                 ON CONFLICT (name) DO UPDATE SET last_error_at = now(), last_error = $1, updated_at = now()`, [String(e.message ?? e)]);
    throw new HttpError(502, `Open-Meteo injoignable ou réponse invalide : ${e.message ?? e}`);
  }
}));
