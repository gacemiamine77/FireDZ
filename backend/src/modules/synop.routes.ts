/**
 * Observations SYNOP (stations synoptiques du réseau OMM, ex. ONM) – voir integrations/synop.ts.
 *   GET  /api/synop/etat          état : réglages, dernière récupération, stations reliées, derniers messages
 *   PUT  /api/synop/reglages      réglages (activation, service, fréquence)
 *   POST /api/synop/recuperer     récupération immédiate
 *   POST /api/synop/import        import d'un texte de messages (lignes Ogimet ou bulletin « AAXX … = ») ;
 *                                 compte de wilaya : stations de son territoire seulement
 *   POST /api/synop/stations/import  liste OFFICIELLE de stations (NOAA isd-history.csv ou export WMO OSCAR/Surface) :
 *                                 stations synoptiques actives d'un pays → stations de la plateforme avec numéro OMM
 */
import { Router } from 'express';
import multer from 'multer';
import { parse as parseCsv } from 'csv-parse/sync';
import { haversineM } from '@fdz/shared';
import { z } from 'zod';
import { ah, HttpError, parse } from '../api/http';
import { requireAnyPerm, requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { one, query, tx } from '../database/pool';
import { dataScope, wilayaOfPoint } from '../services/dataScope';
import { getSetting, invalidateSettings } from '../services/settings';
import { scopeOf } from '../services/territory';
import { fetchSynop, ingestSynop, parseBulletin, parseOgimet, type SynopSettings } from '../integrations/synop';

export const synopRouter = Router();

synopRouter.get('/etat', requirePerm('resources.read'), ah(async (req, res) => {
  const scope = await scopeOf(req);
  res.json({
    reglages: await getSetting<SynopSettings>('observations_synop'),
    connecteur: await one(`SELECT * FROM connector_status WHERE name = 'SYNOP'`),
    stations: await query(
      `SELECT s.id, s.code, s.nom, s.wmo_id, s.wilaya_code, r.observed_at dernier_message, r.raw dernier_brut,
              (SELECT count(*)::int FROM synop_reports x WHERE x.station_id = s.id AND x.observed_at > now() - interval '24 hours') messages_24h
         FROM weather_stations s
         LEFT JOIN LATERAL (SELECT observed_at, raw FROM synop_reports WHERE station_id = s.id ORDER BY observed_at DESC LIMIT 1) r ON true
        WHERE s.wmo_id IS NOT NULL AND ($1::int[] IS NULL OR s.wilaya_code = ANY($1::int[])) ORDER BY s.wmo_id`, [scope]),
  });
}));

synopRouter.put('/reglages', requirePerm('settings.manage'), ah(async (req, res) => {
  const b = parse(z.object({ actif: z.boolean(), url: z.string().url(), intervalle_h: z.number().int().min(1).max(24), fenetre_h: z.number().int().min(6).max(72) }), req.body);
  await query(`INSERT INTO app_settings (key, value) VALUES ('observations_synop', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [b]);
  invalidateSettings();
  await audit(req, 'synop.settings', 'app_settings', 'observations_synop', b);
  res.json(b);
}));

synopRouter.post('/recuperer', requirePerm('settings.manage'), ah(async (req, res) => {
  const { connector } = await import('../scheduler/cycle');
  const r = await connector('SYNOP', true, () => fetchSynop(new Date()));
  await audit(req, 'synop.fetch', 'synop_reports', null, r);
  if (r.status === 'error') throw new HttpError(502, `Récupération SYNOP impossible : ${r.detail}`);
  res.json(r.detail);
}));

synopRouter.post('/import', requireAnyPerm('imports.run', 'resources.manage'), ah(async (req, res) => {
  const now = new Date();
  const b = parse(z.object({ texte: z.string().min(10).max(2_000_000), annee: z.number().int().min(2000).max(2100).default(now.getUTCFullYear()),
    mois: z.number().int().min(1).max(12).default(now.getUTCMonth() + 1) }), req.body);
  const items = /^\d{5},\d{4},/m.test(b.texte) ? parseOgimet(b.texte) : parseBulletin(b.texte, b.annee, b.mois);
  if (!items.length) throw new HttpError(400, 'Aucun message SYNOP reconnu (lignes Ogimet « 60520,2026,12,16,12,00,AAXX … » ou bulletin « AAXX 16121 60520 … = »)');
  const future = items.filter((x) => x.at.getTime() > now.getTime() + 3600_000);
  if (future.length) throw new HttpError(400, `${future.length} message(s) datés dans le futur : vérifier l'année et le mois indiqués`);
  const r = await ingestSynop(items, 'import', await scopeOf(req));
  await audit(req, 'synop.import', 'synop_reports', null, { ...r, messages: items.length });
  res.json(r);
}));

/* ------------------------------------------------------------------ liste officielle des stations */
const listUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024 } });

/** Ligne de liste de stations, quel que soit le format (NOAA isd-history ou WMO OSCAR/Surface). */
export function parseStationList(text: string, opts: { pays: string; actifDepuis: string }) {
  const rows: any[] = parseCsv(text.replace(/^\uFEFF/, ''), { columns: true, skip_empty_lines: true, relax_column_count: true, trim: true });
  if (!rows.length) throw new HttpError(400, 'Fichier vide');
  const keys = Object.keys(rows[0]);
  const col = (...re: RegExp[]) => keys.find((k) => re.some((r) => r.test(k)));
  const isNoaa = !!col(/^USAF$/i) && !!col(/^WBAN$/i);
  const cId = isNoaa ? col(/^USAF$/i) : col(/WIGOS/i, /^(wmo|omm|index|station.?id)/i);
  const cName = col(/STATION NAME/i, /^name$/i, /^nom$/i, /station.?name/i);
  const cLat = col(/^LAT/i), cLon = col(/^LON/i), cElev = col(/^ELEV/i, /^alt/i, /elevation/i, /height/i);
  const cCtry = col(/^CTRY$/i, /territory/i, /^country/i, /^pays$/i);
  const cEnd = isNoaa ? col(/^END$/i) : col(/^end/i, /closed/i);
  const cType = isNoaa ? null : col(/station.?type/i);
  if (!cId || !cLat || !cLon) throw new HttpError(400, `Format non reconnu : colonnes attendues USAF/WBAN/LAT/LON (NOAA isd-history.csv) ou WIGOS Station Identifier/Latitude/Longitude (OSCAR/Surface). Colonnes lues : ${keys.slice(0, 12).join(', ')}`);
  const out = new Map<string, { wmo: string; nom: string; lat: number; lon: number; altitude_m: number | null; fin: string | null }>();
  let ignorees = { pays: 0, inactives: 0, sans_omm: 0, sans_coordonnees: 0 };
  const paysRe = new RegExp(`^(${opts.pays})$`, 'i');
  for (const r of rows) {
    if (cCtry && opts.pays && !paysRe.test(String(r[cCtry] ?? '').trim())) { ignorees.pays++; continue; }
    let wmo: string | null = null;
    const id = String(r[cId] ?? '').trim();
    if (isNoaa) { if (/^\d{5}0$/.test(id) && String(r[col(/^WBAN$/i)!] ?? '') === '99999') wmo = id.slice(0, 5); }
    else { const m = id.match(/(?:^|-)(\d{5})$/); if (m) wmo = m[1]; }
    if (!wmo) { ignorees.sans_omm++; continue; }
    const end = cEnd ? String(r[cEnd] ?? '').replace(/-/g, '').slice(0, 8) : '';
    if (end && /^\d{8}$/.test(end) && end < opts.actifDepuis) { ignorees.inactives++; continue; }
    if (cType && r[cType] && !/land|terrestre|synop/i.test(String(r[cType]))) { ignorees.sans_omm++; continue; }
    const lat = Number(String(r[cLat]).replace(',', '.')), lon = Number(String(r[cLon]).replace(',', '.'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0) || Math.abs(lat) > 90 || Math.abs(lon) > 180) { ignorees.sans_coordonnees++; continue; }
    const el = cElev ? Number(String(r[cElev]).replace(',', '.')) : NaN;
    const nom = String(r[cName ?? cId] ?? wmo).trim().toLowerCase().replace(/(^|[\s/(-])([a-zà-ÿ])/g, (_m, a, b) => a + b.toUpperCase());
    const prev = out.get(wmo);
    if (prev && (prev.fin ?? '') > end) continue; // doublons NOAA : on garde la période la plus récente
    out.set(wmo, { wmo, nom, lat, lon, altitude_m: Number.isFinite(el) && el > -400 && el < 9000 ? el : null, fin: end || null });
  }
  return { format: isNoaa ? 'NOAA isd-history' : 'WMO OSCAR/Surface', stations: [...out.values()], ignorees };
}

synopRouter.post('/stations/import', requireAnyPerm('resources.manage', 'referentiels.manage'), listUpload.single('file'), ah(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Fichier manquant (NOAA isd-history.csv ou export CSV de WMO OSCAR/Surface)');
  const two = new Date(Date.now() - 730 * 86400_000).toISOString().slice(0, 10).replace(/-/g, '');
  const b = parse(z.object({ pays: z.string().max(40).default('AG|Algeria|Algérie|DZ'), actif_depuis: z.string().regex(/^\d{8}$/).default(two),
    appliquer: z.preprocess((v) => v === true || v === 'true', z.boolean()).default(false),
    mettre_a_jour: z.preprocess((v) => v === true || v === 'true', z.boolean()).default(false),
    organisme: z.string().max(120).default('ONM') }), req.body);
  const scope = dataScope(req);
  const list = parseStationList(req.file.buffer.toString('utf8'), { pays: b.pays, actifDepuis: b.actif_depuis });
  const lignes: any[] = [];
  for (const st of list.stations) {
    const w = (await wilayaOfPoint(st.lon, st.lat)).code;
    const ex = await one(`SELECT id, code, ST_X(geom) lon, ST_Y(geom) lat, altitude_m FROM weather_stations WHERE wmo_id = $1 OR code = $1 LIMIT 1`, [st.wmo]);
    let action: string;
    if (!w) action = 'hors territoire national (ignorée)';
    else if (!scope.national && w !== scope.wilaya) action = 'autre wilaya (ignorée)';
    else if (ex) action = b.mettre_a_jour ? 'mise à jour' : 'existe déjà (inchangée)';
    else action = 'création';
    lignes.push({ ...st, wilaya_code: w, action, existante: ex ? { code: ex.code, ecart_m: Math.round(haversineM({ lon: Number(ex.lon), lat: Number(ex.lat) }, { lon: st.lon, lat: st.lat })) } : null });
  }
  const resume = { format: list.format, lues: list.stations.length, ignorees: list.ignorees,
    creations: lignes.filter((l) => l.action === 'création').length, mises_a_jour: lignes.filter((l) => l.action === 'mise à jour').length,
    inchangees: lignes.filter((l) => l.action === 'existe déjà (inchangée)').length, hors_champ: lignes.filter((l) => /ignorée/.test(l.action)).length };
  if (!b.appliquer) return res.json({ apercu: true, resume, lignes });
  const src = `${list.format} (${req.file.originalname})`;
  await tx(async (c) => {
    for (const l of lignes) {
      if (l.action === 'création') {
        const code = (await c.query(`SELECT 1 FROM weather_stations WHERE code = $1`, [l.wmo])).rowCount ? `OMM-${l.wmo}` : l.wmo;
        const r = await c.query(
          `INSERT INTO weather_stations (code, nom, organisme, type, geom, wilaya_code, altitude_m, acquisition_mode, source, wmo_id, status)
           VALUES ($1,$2,$3,'onm_fixe',ST_SetSRID(ST_MakePoint($4,$5),4326),$6,$7,'service_web',$8,$9,'operationnel') RETURNING id`,
          [code, l.nom, b.organisme, l.lon, l.lat, l.wilaya_code, l.altitude_m, src, l.wmo]);
        await c.query(`INSERT INTO station_positions (station_id, geom, moved_by, comment) VALUES ($1, ST_SetSRID(ST_MakePoint($2,$3),4326), $4, $5)`,
          [r.rows[0].id, l.lon, l.lat, req.user!.id, `Position initiale (${list.format})`]);
      } else if (l.action === 'mise à jour') {
        await c.query(`UPDATE weather_stations SET geom = ST_SetSRID(ST_MakePoint($2,$3),4326), wilaya_code = $4, altitude_m = COALESCE($5, altitude_m), wmo_id = $1, source = $6
                        WHERE wmo_id = $1 OR code = $1`, [l.wmo, l.lon, l.lat, l.wilaya_code, l.altitude_m, src]);
      }
    }
  });
  await audit(req, 'stations.import_officiel', 'weather_stations', null, resume);
  res.json({ apercu: false, resume, lignes });
}));
