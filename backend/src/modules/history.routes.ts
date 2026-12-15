/**
 * Base historique nationale : import multi-format (CSV, Excel, GeoJSON, KML, Shapefile zippé),
 * contrôle de cohérence, détection des doublons, mode « à blanc », édition tracée, statistiques.
 */
import { geomCond, isUuid, scopeOf, territoryParam, wilayaCond, decisionWilaya, assertVisible } from '../services/territory';
import { Router } from 'express';
import multer from 'multer';
import { parse as parseCsv } from 'csv-parse/sync';
import { z } from 'zod';
import { isInAlgeriaBBox } from '@fdz/shared';
import { ah, HttpError, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';

export const historyRouter = Router();
historyRouter.param('id', territoryParam(`SELECT wilaya_code w FROM fires WHERE id::text = $1`, 'Incendie'));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

/** Synonymes de colonnes acceptés (après normalisation). */
const COLS: Record<string, string[]> = {
  // Les noms abrégés couvrent la limite de 10 caractères des champs DBF (Shapefile)
  external_ref: ['code_externe', 'code_extrn', 'code_ext', 'reference', 'ref', 'id_dgf', 'numero', 'code', 'id'],
  date: ['date', 'date_eclosion', 'date_debut', 'date_incendie'],
  heure: ['heure', 'heure_eclosion', 'heure_debut'],
  annee: ['annee', 'year'],
  wilaya: ['wilaya', 'code_wilaya', 'wilaya_code'],
  commune: ['commune'],
  lon: ['lon', 'longitude', 'x', 'lng'],
  lat: ['lat', 'latitude', 'y'],
  vegetation: ['vegetation', 'type_foret', 'type_de_foret', 'espece', 'essence', 'formation', 'type_foret'],
  cause: ['cause', 'cause_probable'],
  superficie_ha: ['superficie_ha', 'superficie', 'surface_ha', 'surface', 'superficie_brulee_ha', 'sup_ha', 'superf_ha'],
  statut: ['statut', 'statut_confirmation', 'confirmation'],
  temperature: ['temperature', 'temperature_c', 't'],
  humidite: ['humidite', 'humidite_relative', 'hr', 'rh'],
  vent_kmh: ['vent_kmh', 'vent', 'vitesse_vent'],
  precipitations_mm: ['precipitations_mm', 'precipitations', 'pluie'],
  fwi: ['fwi'], ffmc: ['ffmc'], dmc: ['dmc'], dc: ['dc'], isi: ['isi'], bui: ['bui'],
  superficie_forestiere_ha: ['superficie_forestiere_ha', 'surface_forestiere_ha'],
  vegetation_touchee: ['vegetation_touchee'],
  infrastructures: ['infrastructures', 'infrastructures_concernees'],
  zones_habitees: ['zones_habitees', 'habitations'],
  degats: ['degats', 'degats_connus', 'dommages'],
};

function mapRecord(props: Record<string, any>) {
  const n: Record<string, any> = {};
  for (const [k, v] of Object.entries(props)) n[norm(k)] = v;
  const out: Record<string, any> = {};
  for (const [field, syn] of Object.entries(COLS)) {
    for (const s of syn) if (n[s] !== undefined && n[s] !== null && n[s] !== '') { out[field] = n[s]; break; }
  }
  return out;
}

const num = (v: any) => (v === undefined || v === null || v === '' ? null : Number(String(v).replace(',', '.').replace(/\s/g, '')));

function parseDate(d: any, h: any): Date | null {
  if (d instanceof Date) return d;
  if (d === undefined || d === null) return null;
  const s = String(d).trim();
  let m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/);
  let iso = m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : s.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const hm = h ? String(h).match(/(\d{1,2})[:hH](\d{2})/) : null;
  const t = hm ? `${hm[1].padStart(2, '0')}:${hm[2]}` : '12:00';
  const date = new Date(`${iso}T${t}:00+01:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function readFile(file: Express.Multer.File): Promise<{ format: string; records: { props: Record<string, any>; geometry: any }[] }> {
  const name = file.originalname.toLowerCase();
  if (name.endsWith('.csv') || name.endsWith('.txt')) {
    const text = file.buffer.toString('utf8').replace(/^﻿/, '');
    const delimiter = text.split('\n')[0].includes(';') ? ';' : ',';
    const rows: any[] = parseCsv(text, { columns: true, skip_empty_lines: true, trim: true, delimiter });
    return { format: 'csv', records: rows.map((r) => ({ props: r, geometry: null })) };
  }
  if (name.endsWith('.xlsx')) {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.buffer as any);
    const ws = wb.worksheets[0];
    const header: string[] = [];
    ws.getRow(1).eachCell((c, i) => { header[i] = String(c.value ?? ''); });
    const records: { props: Record<string, any>; geometry: any }[] = [];
    ws.eachRow((row, i) => {
      if (i === 1) return;
      const props: Record<string, any> = {};
      row.eachCell((c, j) => { const v: any = c.value; props[header[j]] = v?.result ?? v?.text ?? v; });
      if (Object.keys(props).length) records.push({ props, geometry: null });
    });
    return { format: 'excel', records };
  }
  let fc: any;
  let format: string;
  if (name.endsWith('.geojson') || name.endsWith('.json')) {
    fc = JSON.parse(file.buffer.toString('utf8')); format = 'geojson';
  } else if (name.endsWith('.kml')) {
    const { DOMParser } = await import('@xmldom/xmldom');
    const { kml } = await import('@tmcw/togeojson');
    fc = kml(new DOMParser().parseFromString(file.buffer.toString('utf8'), 'text/xml') as any); format = 'kml';
  } else if (name.endsWith('.zip')) {
    const shp: any = (await import('shpjs')).default;
    const r = await shp(file.buffer);
    fc = Array.isArray(r) ? { type: 'FeatureCollection', features: r.flatMap((x: any) => x.features) } : r;
    format = 'shapefile';
  } else {
    throw new HttpError(400, 'Format non pris en charge : .csv, .xlsx, .geojson, .kml ou .zip (Shapefile : .shp + .dbf + .prj)');
  }
  const feats = fc.type === 'FeatureCollection' ? fc.features : fc.type === 'Feature' ? [fc] : [];
  return { format, records: feats.map((f: any) => ({ props: f.properties ?? {}, geometry: f.geometry })) };
}

interface Checked {
  ligne: number;
  statut: 'valide' | 'doublon' | 'erreur';
  erreurs: string[];
  avertissements: string[];
  doublon_de?: string;
  data?: any;
}

async function checkRecords(records: { props: Record<string, any>; geometry: any }[]) {
  const wilayas = await query(`SELECT code, nom_fr, ST_X(chef_lieu) lon, ST_Y(chef_lieu) lat FROM wilayas`);
  const byName = new Map(wilayas.map((w) => [norm(w.nom_fr), w]));
  const out: Checked[] = [];
  const seen: { date: Date; lon: number; lat: number; ref?: string; ligne: number }[] = [];
  for (const [i, rec] of records.entries()) {
    const r = mapRecord(rec.props);
    const c: Checked = { ligne: i + 2, statut: 'valide', erreurs: [], avertissements: [] };
    const date = parseDate(r.date ?? (r.annee ? `${r.annee}-07-01` : undefined), r.heure);
    if (!date) c.erreurs.push('Date absente ou illisible (attendu AAAA-MM-JJ ou JJ/MM/AAAA)');
    else if (date > new Date()) c.erreurs.push('Date dans le futur');
    if (!r.date && r.annee) c.avertissements.push('Seule l\'année est connue : date fixée au 1er juillet');
    if (date && r.annee && Number(r.annee) !== date.getFullYear()) c.avertissements.push(`Année (${r.annee}) incohérente avec la date`);

    let geom = rec.geometry;
    let lon = num(r.lon), lat = num(r.lat);
    let geoloc = 'coordonnees';
    let perimeter: any = null;
    if (geom && (geom.type === 'Polygon' || geom.type === 'MultiPolygon')) perimeter = geom;
    if (geom?.type === 'Point') [lon, lat] = geom.coordinates;
    const wraw = r.wilaya !== undefined ? String(r.wilaya).trim() : '';
    const w = wraw ? (/^\d+$/.test(wraw) ? wilayas.find((x) => x.code === Number(wraw)) : byName.get(norm(wraw))) : null;
    if (wraw && !w) c.avertissements.push(`Wilaya inconnue : « ${wraw} »`);
    if ((lon === null || lat === null) && perimeter) {
      const p = await one(`SELECT ST_X(ST_PointOnSurface(g)) lon, ST_Y(ST_PointOnSurface(g)) lat FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON($1),4326) g) x`, [JSON.stringify(perimeter)]);
      lon = p!.lon; lat = p!.lat; geoloc = 'point_interieur_perimetre';
      c.avertissements.push('Point d\'éclosion inconnu : point intérieur du périmètre utilisé');
    }
    if ((lon === null || lat === null) && w) {
      lon = w.lon; lat = w.lat; geoloc = 'chef_lieu_wilaya';
      c.avertissements.push('Aucune coordonnée : localisation approximative au chef-lieu de wilaya');
    }
    if (lon === null || lat === null || Number.isNaN(lon) || Number.isNaN(lat)) c.erreurs.push('Aucune localisation (coordonnées, géométrie ou wilaya)');
    else if (!isInAlgeriaBBox({ lon, lat })) c.erreurs.push(`Coordonnées hors d'Algérie (${lat}, ${lon}) : vérifier l'ordre lat/lon et le système (WGS84 attendu)`);

    const area = num(r.superficie_ha);
    if (area !== null && (Number.isNaN(area) || area < 0)) c.erreurs.push('Superficie invalide');
    if (area !== null && area > 100000) c.avertissements.push('Superficie très élevée (> 100 000 ha) : vérifier l\'unité');
    let perimArea: number | null = null;
    if (perimeter) {
      const pa = await one(`SELECT ST_Area(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($1),4326))::geography)/1e4 a, ST_IsValid(ST_SetSRID(ST_GeomFromGeoJSON($1),4326)) v`, [JSON.stringify(perimeter)]);
      perimArea = pa!.a;
      if (!pa!.v) c.avertissements.push('Géométrie de périmètre invalide : corrigée automatiquement (ST_MakeValid)');
      if (area && perimArea && (perimArea / area > 2 || perimArea / area < 0.5))
        c.avertissements.push(`Superficie déclarée (${area} ha) incohérente avec le périmètre (${perimArea.toFixed(1)} ha)`);
    }
    if (!c.erreurs.length && lon !== null && lat !== null && w && geoloc === 'coordonnees') {
      const calc = await one(`SELECT code, is_approx FROM fn_wilaya_for_point(ST_SetSRID(ST_MakePoint($1,$2),4326))`, [lon, lat]);
      if (calc && calc.code !== w.code) c.avertissements.push(`Wilaya déclarée (${w.code}) ≠ wilaya calculée (${calc.code}${calc.is_approx ? ', approximative' : ''})`);
    }
    const statut = r.statut ? norm(String(r.statut)) : 'confirme';
    const confirmation = statut.startsWith('non') ? 'non_confirme' : statut.startsWith('pres') ? 'presume' : 'confirme';

    // Doublons : référence externe, puis proximité (±1 jour, 2 km)
    if (!c.erreurs.length && date && lon !== null && lat !== null) {
      const ref = r.external_ref ? String(r.external_ref) : null;
      const dup = await one(
        `SELECT code FROM fires WHERE ($1::text IS NOT NULL AND external_ref = $1)
            OR (abs(extract(epoch FROM first_detected_at - $2::timestamptz)) <= 86400
                AND ST_DWithin(ignition_geom::geography, ST_SetSRID(ST_MakePoint($3,$4),4326)::geography, $5))
          LIMIT 1`, [ref, date, lon, lat, geoloc === 'coordonnees' ? 2000 : 500]);
      const inFile = seen.find((s) => (ref && s.ref === ref) || (Math.abs(s.date.getTime() - date.getTime()) <= 86400_000 && Math.hypot((s.lon - lon!) * 89, (s.lat - lat!) * 111) <= 2));
      if (dup) { c.statut = 'doublon'; c.doublon_de = dup.code; }
      else if (inFile) { c.statut = 'doublon'; c.doublon_de = `ligne ${inFile.ligne} du fichier`; }
      seen.push({ date, lon, lat, ref: ref ?? undefined, ligne: c.ligne });
    }
    if (c.erreurs.length) c.statut = 'erreur';
    c.data = {
      external_ref: r.external_ref ? String(r.external_ref) : null, date, lon, lat, geoloc, wilaya: w?.code ?? null, commune: r.commune ?? null,
      vegetation: r.vegetation ?? null, cause: r.cause ?? null, area, perimeter, perimArea, confirmation,
      weather: Object.fromEntries(['temperature', 'humidite', 'vent_kmh', 'precipitations_mm', 'fwi', 'ffmc', 'dmc', 'dc', 'isi', 'bui'].filter((k) => r[k] !== undefined).map((k) => [k, num(r[k])])),
      damages: Object.fromEntries(['superficie_forestiere_ha', 'vegetation_touchee', 'infrastructures', 'zones_habitees', 'degats'].filter((k) => r[k] !== undefined).map((k) => [k, k.endsWith('_ha') ? num(r[k]) : r[k]])),
    };
    out.push(c);
  }
  return out;
}

historyRouter.post('/import', requirePerm('imports.run'), upload.single('file'), ah(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Fichier manquant (champ "file")');
  const dryRun = req.body.dry_run !== 'false';
  const { format, records } = await readFile(req.file);
  if (!records.length) throw new HttpError(400, 'Aucun enregistrement lisible dans le fichier');
  if (records.length > 20000) throw new HttpError(400, 'Fichier trop volumineux (20 000 enregistrements maximum par import)');
  const checked = await checkRecords(records);
  const report = {
    fichier: req.file.originalname, format, enregistrements: checked.length,
    valides: checked.filter((c) => c.statut === 'valide').length,
    doublons: checked.filter((c) => c.statut === 'doublon').length,
    erreurs: checked.filter((c) => c.statut === 'erreur').length,
    avec_avertissements: checked.filter((c) => c.avertissements.length).length,
    importes: 0,
    lignes: checked.filter((c) => c.statut !== 'valide' || c.avertissements.length).slice(0, 500)
      .map(({ data, ...c }) => c),
  };
  const importId = await tx(async (c) => {
    const imp = await one(`INSERT INTO historical_imports (filename, format, dry_run, report, user_id) VALUES ($1,$2,$3,'{}',$4) RETURNING id`,
      [req.file!.originalname, format, dryRun, req.user!.id], c);
    if (!dryRun) {
      for (const r of checked.filter((x) => x.statut === 'valide')) {
        const d = r.data;
        const f = await one(
          `INSERT INTO fires (code, status, ignition_geom, first_detected_at, wilaya_code, commune, vegetation_type, cause_probable, is_historical,
              external_ref, import_id, confirmation_status, declared_area_ha, damages, weather_snapshot, quality_flags)
           VALUES ('HIST-' || EXTRACT(YEAR FROM $3::timestamptz)::int || '-' || lpad(nextval('fire_code_seq')::text, 6, '0'), 'eteint',
                   ST_SetSRID(ST_MakePoint($1,$2),4326), $3,
                   COALESCE($4, (SELECT code FROM fn_wilaya_for_point(ST_SetSRID(ST_MakePoint($1,$2),4326)))), $5, $6, $7, true, $8, $9, $10, $11, $12, $13, $14)
           RETURNING id`,
          [d.lon, d.lat, d.date, d.wilaya, d.commune, d.vegetation, d.cause, d.external_ref, imp!.id, d.confirmation, d.area,
           Object.keys(d.damages).length ? d.damages : null, Object.keys(d.weather).length ? d.weather : null,
           { geolocalisation: d.geoloc, avertissements: r.avertissements }], c);
        if (d.perimeter) await c.query(
          `INSERT INTO fire_perimeters (fire_id, observed_at, source, geom, is_final, comment, created_by)
           VALUES ($1, $2, 'import_fichier', ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($3),4326)),3)), true, $4, $5)`,
          [f!.id, d.date, JSON.stringify(d.perimeter), `Périmètre final importé (${req.file!.originalname})`, req.user!.id]);
        report.importes++;
      }
    }
    await c.query(`UPDATE historical_imports SET report = $2 WHERE id = $1`, [imp!.id, report]);
    return imp!.id;
  });
  await audit(req, dryRun ? 'history.import_dry_run' : 'history.import', 'import', String(importId), { ...report, lignes: undefined });
  res.status(dryRun ? 200 : 201).json({ importId, dryRun, ...report });
}));

historyRouter.get('/imports', requirePerm('fires.read'), ah(async (_req, res) => {
  res.json(await query(`SELECT i.id, i.filename, i.format, i.dry_run, i.created_at, u.full_name, i.report - 'lignes' AS report
                          FROM historical_imports i LEFT JOIN users u ON u.id = i.user_id ORDER BY i.created_at DESC LIMIT 50`));
}));

/** Statistiques agrégées de la base historique. */
historyRouter.get('/stats', requirePerm('fires.read'), ah(async (req, res) => {
  const group = parse(z.enum(['annee', 'mois', 'wilaya', 'cause', 'vegetation', 'classe_superficie']), req.query.group ?? 'annee');
  const expr = {
    annee: `EXTRACT(YEAR FROM f.first_detected_at)::int::text`,
    mois: `to_char(f.first_detected_at, 'MM')`,
    wilaya: `COALESCE(w.nom_fr, '?')`,
    cause: `COALESCE(f.cause_probable, 'Inconnue')`,
    vegetation: `COALESCE(f.vegetation_type, 'Non renseignée')`,
    classe_superficie: `CASE WHEN a.area IS NULL THEN 'inconnue' WHEN a.area < 1 THEN '< 1 ha' WHEN a.area < 10 THEN '1–10 ha' WHEN a.area < 100 THEN '10–100 ha' WHEN a.area < 1000 THEN '100–1 000 ha' ELSE '≥ 1 000 ha' END`,
  }[group];
  const rows = await query(
    `SELECT ${expr} AS cle, COUNT(*)::int AS incendies, ROUND(COALESCE(SUM(a.area),0)::numeric,1) AS superficie_ha,
            ROUND(AVG(a.area)::numeric,1) AS superficie_moyenne_ha
       FROM fires f LEFT JOIN wilayas w ON w.code = f.wilaya_code
       LEFT JOIN LATERAL (SELECT COALESCE((SELECT area_ha FROM fire_perimeters p WHERE p.fire_id = f.id ORDER BY is_final DESC, observed_at DESC LIMIT 1), f.declared_area_ha) AS area) a ON true
      WHERE ($1::boolean IS NULL OR f.is_demo = $1) AND ($2::int IS NULL OR f.wilaya_code = $2) AND ($3::int[] IS NULL OR f.wilaya_code = ANY($3))
      GROUP BY 1 ORDER BY ${group === 'annee' || group === 'mois' ? '1' : '3 DESC'}`,
    [req.query.demo === 'false' ? false : null, req.query.wilaya ? Number(req.query.wilaya) : null, await scopeOf(req)]);
  res.json({ group, rows, note: 'Superficie = dernier périmètre (final de préférence), à défaut superficie déclarée.' });
}));

/** Édition d'une fiche incendie : chaque modification est versionnée (avant / après). */
const EDITABLE = ['vegetation_type', 'cause_probable', 'commune', 'localite', 'confirmation_status', 'declared_area_ha', 'damages',
  'estimated_ignition_at', 'first_detected_at', 'wilaya_code', 'external_ref'] as const;

historyRouter.patch('/fires/:id', requirePerm('history.edit'), ah(async (req, res) => {
  const b = parse(z.object({
    vegetation_type: z.string().max(300).nullable().optional(), cause_probable: z.string().max(300).nullable().optional(),
    commune: z.string().max(200).nullable().optional(), localite: z.string().max(200).nullable().optional(),
    confirmation_status: z.enum(['confirme', 'presume', 'non_confirme']).optional(),
    declared_area_ha: z.number().min(0).nullable().optional(), damages: z.record(z.any()).nullable().optional(),
    estimated_ignition_at: z.coerce.date().nullable().optional(), first_detected_at: z.coerce.date().optional(),
    wilaya_code: z.number().int().min(1).max(58).nullable().optional(), external_ref: z.string().max(100).nullable().optional(),
    lon: z.number().optional(), lat: z.number().optional(), comment: z.string().max(1000).optional(),
  }), req.body);
  const r = await tx(async (c) => {
    const f = await one(`SELECT *, ST_X(ignition_geom) lon, ST_Y(ignition_geom) lat FROM fires WHERE id = $1 FOR UPDATE`, [req.params.id], c);
    if (!f) throw new HttpError(404, 'Incendie introuvable');
    const changes: Record<string, { avant: unknown; apres: unknown }> = {};
    const sets: string[] = [];
    const params: unknown[] = [req.params.id];
    for (const k of EDITABLE) {
      if ((b as any)[k] === undefined) continue;
      const before = f[k] instanceof Date ? f[k].toISOString() : f[k];
      const after = (b as any)[k] instanceof Date ? (b as any)[k].toISOString() : (b as any)[k];
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      changes[k] = { avant: before, apres: after };
      params.push(k === 'damages' && after ? JSON.stringify(after) : after);
      sets.push(`${k} = $${params.length}`);
    }
    if (b.lon !== undefined && b.lat !== undefined && (b.lon !== f.lon || b.lat !== f.lat)) {
      if (!isInAlgeriaBBox({ lon: b.lon, lat: b.lat })) throw new HttpError(400, 'Coordonnées hors d\'Algérie');
      changes.point_eclosion = { avant: [f.lon, f.lat], apres: [b.lon, b.lat] };
      params.push(b.lon, b.lat);
      sets.push(`ignition_geom = ST_SetSRID(ST_MakePoint($${params.length - 1},$${params.length}),4326)`);
    }
    if (!sets.length) return { version: f.version, changes };
    await c.query(`UPDATE fires SET ${sets.join(', ')}, version = version + 1, updated_at = now() WHERE id = $1`, params);
    await c.query(`INSERT INTO fire_history (fire_id, version, user_id, changes, comment) VALUES ($1,$2,$3,$4,$5)`,
      [f.id, f.version + 1, req.user!.id, changes, b.comment ?? null]);
    await audit(req, 'fire.edit', 'fire', f.id, changes, c);
    return { version: f.version + 1, changes };
  });
  res.json(r);
}));

historyRouter.get('/fires/:id/history', requirePerm('fires.read'), ah(async (req, res) => {
  res.json(await query(`SELECT h.*, u.full_name FROM fire_history h LEFT JOIN users u ON u.id = h.user_id WHERE fire_id = $1 ORDER BY version DESC`, [req.params.id]));
}));
