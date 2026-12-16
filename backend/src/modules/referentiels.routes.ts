/**
 * Référentiels géographiques : import des données réelles (massifs forestiers DGF, enjeux exposés, points d'eau,
 * limites officielles des communes et wilayas) et modèles numériques de terrain pour la visibilité des vigies.
 *  - formats : GeoJSON, KML, Shapefile zippé (.shp/.dbf/.prj, reprojeté), CSV (points : colonnes latitude/longitude) ;
 *  - contrôle à blanc obligatoire possible (dry_run), rapport ligne par ligne ;
 *  - modes : ajout, remplacement des données de démonstration, remplacement complet de la couche.
 */
import { Router } from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { ah, HttpError } from '../api/http';
import { config } from '../config';
import { one, query, tx } from '../database/pool';
import { requireAnyPerm, requirePerm } from '../middleware/auth';
import { dataScope, overlapWithWilaya, targetWilaya } from '../services/dataScope';
import { markFactorsStale } from '../risk/factors';
import { bboxAround, depositRaster, dropDeposit, rasterSources, rasterUsage, storeRaster, type Bbox } from '../services/rasterStore';
import { audit } from '../services/audit';
import { science } from '../services/science';
import { readFile } from './history.routes';
import { normalizeName } from '../referentiels/admin';

export const referentielsRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 150 * 1024 * 1024 } });
const demUpload = multer({ dest: path.join(config.uploadDir, 'tmp'), limits: { fileSize: 2 * 1024 * 1024 * 1024 } });

const LAYERS = {
  forests: { table: 'forest_massifs', label: 'Massifs forestiers', geom: 'surface', demo: true },
  sensitive: { table: 'sensitive_sites', label: 'Infrastructures et enjeux exposés', geom: 'toute', demo: true },
  water: { table: 'water_points', label: 'Points d\'eau', geom: 'point', demo: true },
  communes: { table: 'communes', label: 'Limites communales', geom: 'surface', demo: false },
  wilayas: { table: 'wilayas', label: 'Limites des wilayas', geom: 'surface', demo: false },
  airspace: { table: 'restricted_airspace', label: 'Espace aérien réglementé', geom: 'surface', demo: true },
  stations: { table: 'weather_stations', label: 'Stations météorologiques (catalogue)', geom: 'point', demo: true },
} as const;
const FUEL_CODES = new Set(Array.from({ length: 13 }, (_, i) => `A${i + 1}`));
const num = (v: string | null) => { const n = Number(String(v ?? '').replace(',', '.')); return v != null && v !== '' && Number.isFinite(n) ? n : null; };
type LayerKey = keyof typeof LAYERS;

const pick = (p: Record<string, any>, field: string | undefined, cands: string[]) => {
  if (field && p[field] != null && String(p[field]).trim() !== '') return String(p[field]).trim();
  const keys = Object.keys(p);
  for (const c of cands) {
    const k = keys.find((x) => x.toLowerCase() === c.toLowerCase());
    if (k && p[k] != null && String(p[k]).trim() !== '') return String(p[k]).trim();
  }
  return null;
};

function pointFromProps(p: Record<string, any>) {
  const lat = Number(String(pick(p, undefined, ['latitude', 'lat', 'y']) ?? '').replace(',', '.'));
  const lon = Number(String(pick(p, undefined, ['longitude', 'lon', 'lng', 'x']) ?? '').replace(',', '.'));
  return Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon) ? { type: 'Point', coordinates: [lon, lat] } : null;
}

function bboxOf(g: any): [number, number, number, number] | null {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  const walk = (c: any) => { if (typeof c[0] === 'number') { w = Math.min(w, c[0]); e = Math.max(e, c[0]); s = Math.min(s, c[1]); n = Math.max(n, c[1]); } else c.forEach(walk); };
  if (g?.type === 'GeometryCollection') g.geometries.forEach((x: any) => walk(x.coordinates)); else if (g?.coordinates) walk(g.coordinates);
  return Number.isFinite(w) ? [w, s, e, n] : null;
}

const Opts = z.object({
  layer: z.enum(['forests', 'sensitive', 'water', 'communes', 'wilayas', 'airspace', 'stations']),
  mode: z.enum(['ajout', 'mettre_a_jour', 'remplacer_demo', 'remplacer_tout']).default('ajout'),
  dry_run: z.preprocess((v) => v === true || v === 'true', z.boolean()).default(true),
  source: z.string().max(300).optional(),
  licence: z.string().max(300).optional(),
  champ_nom: z.string().max(80).optional(),
  champ_categorie: z.string().max(80).optional(),
  champ_code: z.string().max(80).optional(),
});

referentielsRouter.get('/', requirePerm('resources.read'), ah(async (_req, res) => {
  const counts = await one(`SELECT
      (SELECT json_build_object('total', count(*), 'demo', count(*) FILTER (WHERE is_demo), 'ifn', count(code_ifn), 'combustible_fourni', count(modele_combustible),
              'derniere_annee', max(annee_inventaire)) FROM forest_massifs) AS forests,
      (SELECT json_build_object('total', count(*), 'demo', count(*) FILTER (WHERE is_demo)) FROM restricted_airspace) AS airspace,
      (SELECT json_build_object('total', count(*), 'demo', count(*) FILTER (WHERE is_demo)) FROM weather_stations) AS stations,
      (SELECT json_build_object('total', count(*), 'demo', count(*) FILTER (WHERE is_demo)) FROM sensitive_sites) AS sensitive,
      (SELECT json_build_object('total', count(*), 'demo', count(*) FILTER (WHERE is_demo)) FROM water_points) AS water,
      (SELECT json_build_object('total', count(*), 'avec_limites', count(geom), 'osm', count(*) FILTER (WHERE source LIKE 'geoBoundaries%'), 'rattachement_approx', count(*) FILTER (WHERE wilaya_is_approx)) FROM communes) AS communes,
      (SELECT json_build_object('total', count(*), 'avec_limites', count(geom), 'osm', count(*) FILTER (WHERE geom_source LIKE 'geoBoundaries%')) FROM wilayas) AS wilayas,
      (SELECT json_build_object('chargee', count(*) > 0, 'source', max(source), 'licence', max(licence)) FROM national_boundary) AS frontiere,
      (SELECT json_build_object('total', count(*), 'champ_calcule', count(viewshed)) FROM lookout_posts) AS vigies`);
  const imports = await query(`SELECT i.id, i.layer, i.filename, i.format, i.mode, i.dry_run, i.report->'resume' AS resume, i.source, i.created_at, u.full_name
                                 FROM reference_imports i LEFT JOIN users u ON u.id = i.user_id ORDER BY i.id DESC LIMIT 30`);
  const dems = await query(`SELECT d.id, d.nom, d.kind, d.unite, d.wilaya_code, w.nom_fr wilaya, d.resolution_m, d.crs, d.crs_origine, d.stockage, d.nb_tuiles,
                                   round(d.octets / 1e6, 1) taille_mo, d.valeurs, d.source, d.licence, d.active, d.created_at,
                                   ST_AsGeoJSON(d.emprise)::json AS emprise FROM dem_sources d LEFT JOIN wilayas w ON w.code = d.wilaya_code ORDER BY d.wilaya_code NULLS FIRST, d.kind, d.id DESC`);
  res.json({ ...counts, imports, mnt: dems, stockage_rasters: await rasterUsage() });
}));

referentielsRouter.post('/import', requireAnyPerm('referentiels.manage', 'referentiels.wilaya'), upload.single('file'), ah(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Fichier manquant (champ « file »)');
  const o = Opts.parse(req.body);
  const L = LAYERS[o.layer as LayerKey];
  const scope = dataScope(req);
  if (!scope.national && !['forests', 'sensitive', 'water', 'stations'].includes(o.layer)) {
    throw new HttpError(403, 'Limites administratives et espace aérien : couches nationales, gérées au niveau central');
  }
  if (o.mode === 'remplacer_demo' && !L.demo) throw new HttpError(400, 'Cette couche ne contient pas de données de démonstration.');
  if (o.layer === 'stations' && o.mode === 'remplacer_tout')
    throw new HttpError(400, 'Remplacer toutes les stations supprimerait leurs observations : utiliser « Mettre à jour par code » (ou « Remplacer les données de démonstration »).');
  const { format, records } = await readFile(req.file);
  if (records.length > 50_000) throw new HttpError(400, '50 000 entités maximum par import');

  const lignes: any[] = [];
  const valid: any[] = [];
  records.forEach((r, i) => {
    const err: string[] = [];
    let g = r.geometry ?? pointFromProps(r.props);
    if (!g) err.push('géométrie absente (pour un CSV : colonnes latitude et longitude)');
    const t = g?.type ?? '';
    if (g && L.geom === 'surface' && !/Polygon/.test(t)) err.push(`géométrie ${t} : polygone attendu`);
    if (g && L.geom === 'point' && t !== 'Point') {
      if (/Polygon|LineString/.test(t)) g = { ...g, __centroid: true }; else err.push(`géométrie ${t} : point attendu`);
    }
    const bb = g ? bboxOf(g) : null;
    if (bb && (bb[0] < -9.5 || bb[2] > 12.5 || bb[1] < 18.5 || bb[3] > 37.8))
      err.push('coordonnées hors de l\'Algérie : système de coordonnées non WGS84 ? (joindre le .prj au Shapefile)');
    const nom = pick(r.props, o.champ_nom, ['nom', 'name', 'nom_fr', 'libelle', 'designation', 'foret', 'nom_foret', 'massif', 'commune', 'NOM_COMM']);
    const categorie = pick(r.props, o.champ_categorie, ['categorie', 'category', 'type', 'nature', 'amenity', 'essence', 'essence_dominante', 'espece']);
    const code = pick(r.props, o.champ_code, ['code', 'code_onm', 'code_commune', 'codecom', 'wilaya_code', 'code_wilaya', 'id']);
    if (o.layer === 'wilayas' && !(Number(code) >= 1 && Number(code) <= 58)) err.push('code de wilaya (1 à 58) absent ou invalide');
    if (o.layer === 'communes' && !nom) err.push('nom de commune absent');
    if (o.mode === 'mettre_a_jour' && !code) err.push('code absent : la mise à jour se fait par code (code IFN, code de station…)');
    if (o.layer === 'stations' && (!code || !nom)) err.push('code et nom de station obligatoires');
    let ifn: any = null;
    if (o.layer === 'forests') {
      const fuel = pick(r.props, undefined, ['modele_combustible', 'combustible', 'fuel_model', 'fuel', 'modele'])?.toUpperCase().replace(/^(\d+)$/, 'A$1') ?? null;
      if (fuel && !FUEL_CODES.has(fuel)) err.push(`modèle de combustible « ${fuel} » inconnu (A1 à A13 attendus)`);
      const rec = num(pick(r.props, undefined, ['recouvrement', 'recouvrement_pct', 'taux_recouvrement', 'couvert', 'densite']));
      if (rec != null && (rec < 0 || rec > 100)) err.push('taux de recouvrement hors 0–100 %');
      ifn = {
        formation: pick(r.props, undefined, ['formation', 'type_peuplement', 'peuplement', 'structure', 'type_formation']),
        recouvrement: rec, hauteur: num(pick(r.props, undefined, ['hauteur', 'hauteur_m', 'h_moy', 'hauteur_moy'])),
        fuel, annee: num(pick(r.props, undefined, ['annee', 'annee_inventaire', 'year', 'date_inventaire'])),
      };
    }
    lignes.push({ ligne: i + 1, statut: err.length ? 'erreur' : 'valide', erreurs: err, nom });
    if (!err.length) valid.push({ g, nom, categorie, code, props: r.props, ifn, __ligne: i + 1 });
  });
  // Compte de wilaya : chaque entité doit toucher le territoire de la wilaya ; codes déjà utilisés ailleurs refusés
  if (!scope.national && valid.length) {
    const geoms = valid.map((v) => JSON.stringify({ type: v.g.type, coordinates: v.g.coordinates, geometries: v.g.geometries }));
    const inside = await query(
      `SELECT i, ST_Intersects(ST_SetSRID(ST_GeomFromGeoJSON(g), 4326), (SELECT geom FROM wilaya_territories WHERE code = $2)) ok
         FROM unnest($1::text[]) WITH ORDINALITY AS t(g, i)`, [geoms, scope.wilaya]);
    const outside = new Set(inside.filter((r) => !r.ok).map((r) => Number(r.i) - 1));
    const codes = valid.map((v) => v.code).filter(Boolean);
    const foreign = L.table === 'forest_massifs' || L.table === 'weather_stations' ? new Set((await query(
      `SELECT ${L.table === 'forest_massifs' ? 'code_ifn' : 'code'} c FROM ${L.table} WHERE ${L.table === 'forest_massifs' ? 'code_ifn' : 'code'} = ANY($1)
          AND COALESCE(wilaya_code, 0) <> $2`, [codes, scope.wilaya])).map((r) => r.c)) : new Set();
    for (let k = valid.length - 1; k >= 0; k--) {
      const why = outside.has(k) ? `hors de votre wilaya (${scope.wilaya})` : valid[k].code && foreign.has(valid[k].code) ? `code « ${valid[k].code} » déjà utilisé par une autre wilaya` : null;
      if (!why) continue;
      const l = lignes.find((x) => x.ligne === valid[k].__ligne);
      if (l) { l.statut = 'erreur'; l.erreurs.push(why); }
      valid.splice(k, 1);
    }
  }
  const resume = { lues: records.length, valides: valid.length, erreurs: records.length - valid.length };

  let importId: number | null = null;
  let inserted = 0, removed = 0, updated = 0;
  if (!o.dry_run && valid.length) {
    await tx(async (c) => {
      const src = o.source || req.file!.originalname;
      const imp = await one(`INSERT INTO reference_imports (layer, filename, format, mode, dry_run, report, source, licence, user_id)
                             VALUES ($1,$2,$3,$4,false,'{}',$5,$6,$7) RETURNING id`,
        [o.layer, req.file!.originalname, format, o.mode, src, o.licence ?? null, req.user!.id], c);
      importId = imp!.id;
      if ((o.mode === 'remplacer_demo' || o.mode === 'remplacer_tout') && o.layer !== 'wilayas') {
        const conds = [o.mode === 'remplacer_demo' ? 'is_demo' : 'TRUE'];
        const params: unknown[] = [];
        if (!scope.national) { params.push(scope.wilaya); conds.push(`ST_Intersects(geom, (SELECT geom FROM wilaya_territories WHERE code = $1))`); }
        removed = (await c.query(`DELETE FROM ${L.table} WHERE ${conds.join(' AND ')}`, params)).rowCount ?? 0;
      }
      const geo = (x: any) => `ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${x}),4326))`;
      for (const v of valid) {
        const gj = JSON.stringify({ type: v.g.type, coordinates: v.g.coordinates, geometries: v.g.geometries });
        if (o.layer === 'forests') {
          // IFN : code, essence, formation, recouvrement, hauteur, modèle de combustible, année ; autres champs conservés
          const r = await c.query(
            `WITH g AS (SELECT ST_Multi(ST_CollectionExtract(${geo('$1')},3)) AS g)
             INSERT INTO forest_massifs (nom, essence_dominante, geom, source, is_demo, import_id, surface_ha, wilaya_code,
                                         code_ifn, formation, recouvrement_pct, hauteur_m, modele_combustible, annee_inventaire, attributs)
             SELECT $2, $3, g, $4, false, $5, ST_Area(g::geography)/10000, (SELECT code FROM fn_wilaya_for_point(ST_PointOnSurface(g))),
                    $6, $7, $8, $9, $10, $11, $12 FROM g
             ${o.mode === 'mettre_a_jour' ? `ON CONFLICT (code_ifn) WHERE code_ifn IS NOT NULL DO UPDATE SET nom = EXCLUDED.nom, essence_dominante = COALESCE(EXCLUDED.essence_dominante, forest_massifs.essence_dominante),
                 geom = EXCLUDED.geom, source = EXCLUDED.source, import_id = EXCLUDED.import_id, surface_ha = EXCLUDED.surface_ha, wilaya_code = EXCLUDED.wilaya_code,
                 formation = COALESCE(EXCLUDED.formation, forest_massifs.formation), recouvrement_pct = COALESCE(EXCLUDED.recouvrement_pct, forest_massifs.recouvrement_pct),
                 hauteur_m = COALESCE(EXCLUDED.hauteur_m, forest_massifs.hauteur_m), modele_combustible = COALESCE(EXCLUDED.modele_combustible, forest_massifs.modele_combustible),
                 annee_inventaire = COALESCE(EXCLUDED.annee_inventaire, forest_massifs.annee_inventaire), attributs = EXCLUDED.attributs, is_demo = false, updated_at = now()` : ''}
             RETURNING (xmax = 0) AS nouveau`,
            [gj, v.nom ?? 'Massif sans nom', v.categorie, src, importId, v.code ?? null, v.ifn.formation, v.ifn.recouvrement, v.ifn.hauteur, v.ifn.fuel,
             v.ifn.annee, JSON.stringify(v.props)]);
          if (r.rows[0] && !r.rows[0].nouveau) { updated++; continue; }
        } else if (o.layer === 'airspace') {
          await c.query(
            `INSERT INTO restricted_airspace (nom, motif, plafond_m, plancher_m, reference, geom, source, import_id, is_demo)
             VALUES ($1,$2,$3,$4,$5,ST_Multi(ST_CollectionExtract(${geo('$6')},3)),$7,$8,false)`,
            [v.nom ?? 'Zone réglementée', v.categorie ?? 'non précisé', num(pick(v.props, undefined, ['plafond_m', 'plafond', 'upper', 'ceiling', 'alt_max'])),
             num(pick(v.props, undefined, ['plancher_m', 'plancher', 'lower', 'floor', 'alt_min'])), v.code, gj, src, importId]);
        } else if (o.layer === 'stations') {
          const org = pick(v.props, undefined, ['organisme', 'operateur', 'gestionnaire']) ?? 'non précisé';
          const typ = pick(v.props, undefined, ['type_station', 'type'])?.toLowerCase() ?? '';
          const stype = /mobile/.test(typ) ? 'mobile' : /onm|synop|fixe/.test(typ) || /onm/i.test(org) ? 'onm_fixe' : 'locale';
          const r = await c.query(
            `INSERT INTO weather_stations (code, nom, organisme, type, geom, wilaya_code, altitude_m, acquisition_mode, source, import_id, is_demo, wmo_id)
             VALUES ($1,$2,$3,$4::station_type, ${v.g.__centroid ? `ST_PointOnSurface(${geo('$5')})` : geo('$5')},
                     (SELECT code FROM fn_wilaya_for_point(${v.g.__centroid ? `ST_PointOnSurface(${geo('$5')})` : geo('$5')})), $6, $7, $8, $9, false, $10)
             ON CONFLICT (code) DO UPDATE SET nom = EXCLUDED.nom, organisme = EXCLUDED.organisme, type = EXCLUDED.type, geom = EXCLUDED.geom,
               wmo_id = COALESCE(EXCLUDED.wmo_id, weather_stations.wmo_id),
               wilaya_code = EXCLUDED.wilaya_code, altitude_m = COALESCE(EXCLUDED.altitude_m, weather_stations.altitude_m),
               acquisition_mode = EXCLUDED.acquisition_mode, source = EXCLUDED.source, import_id = EXCLUDED.import_id, is_demo = false
             RETURNING (xmax = 0) AS nouveau`,
            [v.code, v.nom, org, stype, gj, num(pick(v.props, undefined, ['altitude_m', 'altitude', 'alt', 'z'])),
             pick(v.props, undefined, ['acquisition', 'acquisition_mode', 'mode']) ?? 'saisie_manuelle', src, importId,
             ((w) => (w && /^\d{5}$/.test(w) ? w : v.code && /^\d{5}$/.test(v.code) ? v.code : null))(pick(v.props, undefined, ['omm', 'wmo', 'wmo_id', 'numero_omm', 'indicatif_omm']))]);
          if (r.rows[0] && !r.rows[0].nouveau) { updated++; continue; }
        } else if (o.layer === 'sensitive') {
          await c.query(`INSERT INTO sensitive_sites (nom, categorie, geom, source, import_id, is_demo) VALUES ($1,$2,${geo('$3')},$4,$5,false)`,
            [v.nom ?? 'Enjeu sans nom', v.categorie ?? 'non précisé', gj, src, importId]);
        } else if (o.layer === 'water') {
          await c.query(`INSERT INTO water_points (nom, type, capacite_m3, geom, source, import_id, is_demo)
                         VALUES ($1,$2,$3, ${v.g.__centroid ? `ST_PointOnSurface(${geo('$4')})` : geo('$4')}, $5,$6,false)`,
            [v.nom ?? 'Point d\'eau', v.categorie, Number(pick(v.props, undefined, ['capacite_m3', 'capacite', 'volume'])) || null, gj, src, importId]);
        } else if (o.layer === 'communes') {
          await c.query(
            `WITH g AS (SELECT ST_Multi(ST_CollectionExtract(${geo('$1')},3)) AS g)
             INSERT INTO communes (code, nom_fr, nom_normalise, geom, wilaya_code, wilaya_is_approx, source, licence)
             SELECT $2, $3, $4, g, (SELECT code FROM fn_wilaya_for_point(ST_PointOnSurface(g))),
                    (SELECT is_approx FROM fn_wilaya_for_point(ST_PointOnSurface(g))), $5, $6 FROM g
             ON CONFLICT (code) DO UPDATE SET geom = EXCLUDED.geom, nom_fr = EXCLUDED.nom_fr, nom_normalise = EXCLUDED.nom_normalise,
               source = EXCLUDED.source, licence = EXCLUDED.licence`,
            [gj, v.code ? `IMP-${v.code}` : `IMP-${crypto.randomUUID().slice(0, 8)}`, v.nom, normalizeName(v.nom), src, o.licence ?? null]);
        } else if (o.layer === 'wilayas') {
          await c.query(`UPDATE wilayas SET geom = ST_Multi(ST_CollectionExtract(${geo('$2')},3)), geom_source = $3, geom_licence = $4 WHERE code = $1`,
            [Number(v.code), gj, src, o.licence ?? null]);
        }
        inserted++;
      }
      await c.query(`UPDATE reference_imports SET report = $2 WHERE id = $1`, [importId, JSON.stringify({ resume: { ...resume, inserees: inserted, mises_a_jour: updated, supprimees: removed } })]);
    });
    if (o.layer === 'communes' || o.layer === 'wilayas') { await query(`SELECT refresh_wilaya_territories()`); (await import('../services/territory')).invalidateTerritories(); }
    if (inserted || updated || removed) await markFactorsStale(`source->>'type' = 'table' AND source->>'table' = $1`, [L.table], scope.wilaya);
    await audit(req, 'referentiels.import', 'reference_imports', String(importId), { layer: o.layer, mode: o.mode, ...resume, inserees: inserted, mises_a_jour: updated, supprimees: removed });
  }
  res.json({
    couche: L.label, format, mode: o.mode, controle_a_blanc: o.dry_run, import_id: importId,
    resume: { ...resume, inserees: inserted, mises_a_jour: updated, supprimees: removed },
    champs_detectes: records[0] ? Object.keys(records[0].props).slice(0, 40) : [],
    lignes: lignes.filter((l) => l.statut !== 'valide').slice(0, 200), apercu: lignes.slice(0, 10),
  });
}));

// ---------------------------------------------------------------- MNT et champ de vision des vigies

referentielsRouter.post('/mnt', requireAnyPerm('referentiels.manage', 'referentiels.wilaya'), demUpload.single('file'), ah(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Fichier GeoTIFF manquant (champ « file »)');
  const cleanup = () => fs.rmSync(req.file!.path, { force: true });
  const b = z.object({
    kind: z.enum(['mnt', 'pente', 'exposition']).default('mnt'), unite: z.enum(['degres', 'pourcent']).optional(),
    wilaya_code: z.coerce.number().int().min(1).max(58).optional(), nom: z.string().max(120).optional(),
    source: z.string().max(200).optional(), licence: z.string().max(200).optional(),
  }).safeParse(req.body);
  if (!b.success) { cleanup(); throw new HttpError(400, b.error.issues.map((i) => i.message).join(' ; ')); }
  if (b.data.kind === 'pente' && !b.data.unite) { cleanup(); throw new HttpError(400, 'Raster de pente : préciser l\'unité (degrés ou pourcentage)'); }
  if (!/\.(tif|tiff)$/i.test(req.file.originalname)) { cleanup(); throw new HttpError(400, 'Format attendu : GeoTIFF (.tif)'); }
  let scope, wilaya: number | null;
  try { scope = dataScope(req); wilaya = targetWilaya(scope, b.data.wilaya_code); } catch (e) { cleanup(); throw e; }
  // Rangement DANS la base (tuiles PostGIS), par lots : mémoire bornée sur la plateforme ET sur le moteur
  const t0 = Date.now();
  const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
  const label = `[relief] ${req.file.originalname} (${(req.file.size / 1e6).toFixed(1)} Mo, ${b.data.kind}, wilaya ${wilaya ?? 'nationale'}, ${req.user!.email})`;
  console.log(`${label} reçu, envoi au moteur scientifique`);
  let plan;
  try {
    plan = await depositRaster(req.file.path);
  } catch (e: any) {
    console.warn(`${label} refusé par le moteur après ${secs()} s : ${e.message}`);
    throw e;
  } finally {
    cleanup();
  }
  console.log(`${label} déposé en ${secs()} s : ${plan.largeur} × ${plan.hauteur} px, ${plan.tuiles_max} tuiles au plus, ${plan.crs_origine}`);
  try {
    const [w, s, e, n] = plan.bounds_4326;
    const info: any = { crs: plan.crs_origine, bounds_4326: plan.bounds_4326, resolution_m: plan.resolution_m, largeur: plan.largeur, hauteur: plan.hauteur };
    if (wilaya) {
      const ov = await overlapWithWilaya(wilaya, [w, s, e, n]);
      if (!ov.touche) throw new HttpError(400, `Le raster ne recouvre pas la wilaya ${wilaya} (emprise ${[w, s, e, n].map((x: number) => x.toFixed(3)).join(', ')}) : coordonnées ou projection à vérifier`);
      info.couverture_wilaya = Math.round(ov.couvre * 1000) / 10;
    }
    let lastLog = 0;
    const r = await storeRaster({ nom: b.data.nom || req.file.originalname, kind: b.data.kind, unite: b.data.kind === 'pente' ? b.data.unite! : null, wilaya,
      source: b.data.source || null, licence: b.data.licence || null, userId: req.user!.id }, plan, (done, total) => {
      if (Date.now() - lastLog > 10_000) { lastLog = Date.now(); console.log(`${label} tuiles ${done}/${total} (${secs()} s)`); }
    });
    Object.assign(info, { nb_tuiles: r.nb_tuiles, taille_mo: Math.round(r.octets / 1e5) / 10, valeurs: r.valeurs });
    // les facteurs de relief seront recalculés avec ce raster
    await markFactorsStale(`source->>'type' = 'relief'`, [], wilaya);
    info.occupation = await rasterUsage();
    console.log(`${label} enregistré (id ${r.id}) en ${secs()} s : ${r.nb_tuiles} tuiles, ${info.taille_mo} Mo`);
    await audit(req, 'referentiels.mnt', 'dem_sources', String(r.id), { ...info, kind: b.data.kind, wilaya });
    res.status(201).json({ id: r.id, kind: b.data.kind, wilaya_code: wilaya, ...info });
  } catch (e: any) {
    console.warn(`${label} refusé après ${secs()} s : ${e.message}`);
    throw e;
  } finally {
    void dropDeposit(plan.depot);
  }
}));

/** Calcule le champ de vision de chaque poste de vigie couvert par un MNT actif. */
referentielsRouter.post('/vigies/champ-de-vision', requireAnyPerm('referentiels.manage', 'referentiels.wilaya'), ah(async (req, res) => {
  const scope = dataScope(req);
  const b = z.object({
    target_height_m: z.number().min(0).max(500).default(0),
    observer_height_m: z.number().min(0).max(100).optional(),
    refraction_k: z.number().min(0).max(0.3).default(0.13),
    lookout_ids: z.array(z.string().uuid()).optional(),
  }).parse(req.body ?? {});
  const posts = await query(
    `SELECT l.id, l.nom, ST_X(l.geom) lon, ST_Y(l.geom) lat, l.visibility_radius_km,
            (SELECT d.id FROM dem_sources d WHERE d.active AND d.kind = 'mnt' AND ST_Contains(d.emprise, l.geom)
              ORDER BY (d.wilaya_code IS NOT DISTINCT FROM l.wilaya_code) DESC, d.resolution_m ASC NULLS LAST, d.id DESC LIMIT 1) AS dem_id
       FROM lookout_posts l WHERE ($1::uuid[] IS NULL OR l.id = ANY($1::uuid[])) AND ($2::int IS NULL OR l.wilaya_code = $2)`, [b.lookout_ids ?? null, scope.wilaya]);
  const byDem = new Map<number, any[]>();
  const sansMnt: string[] = [];
  for (const p of posts) {
    if (!p.dem_id) { sansMnt.push(p.nom); continue; }
    if (!byDem.has(p.dem_id)) byDem.set(p.dem_id, []);
    byDem.get(p.dem_id)!.push(p);
  }
  const resultats: any[] = [];
  for (const [demId, list] of byDem) {
    const dem = await one('SELECT id, nom, kind, unite, stockage, path FROM dem_sources WHERE id = $1', [demId]);
    // seulement les tuiles qui recouvrent les cercles de visibilité des postes
    const boxes = list.map((p) => bboxAround(p.lon, p.lat, Number(p.visibility_radius_km) * 1000 + 500));
    const bbox: Bbox = [Math.min(...boxes.map((x) => x[0])), Math.min(...boxes.map((x) => x[1])), Math.max(...boxes.map((x) => x[2])), Math.max(...boxes.map((x) => x[3]))];
    const [src] = await rasterSources([dem], bbox);
    if (!src) { for (const p of list) sansMnt.push(p.nom); continue; }
    const r = await science<{ resultats: any[] }>('/terrain/viewshed', {
      ...(src.tuiles ? { tuiles: src.tuiles } : { path: src.path }), target_height_m: b.target_height_m, refraction_k: b.refraction_k,
      observers: list.map((p) => ({ id: p.id, lon: p.lon, lat: p.lat, radius_m: Number(p.visibility_radius_km) * 1000, observer_height_m: b.observer_height_m ?? 10 })),
    }, 600_000);
    for (const x of r.resultats) {
      const p = list.find((q) => q.id === x.id);
      if (x.ok && x.geometry) {
        await query(
          `UPDATE lookout_posts SET viewshed = ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($2),4326)),3)),
                  viewshed_area_km2 = $3, viewshed_params = $4, viewshed_dem_id = $5, viewshed_computed_at = now() WHERE id = $1`,
          [x.id, JSON.stringify(x.geometry), x.area_km2, JSON.stringify({ target_height_m: b.target_height_m, observer_height_m: b.observer_height_m ?? 10, refraction_k: b.refraction_k, rayon_km: p.visibility_radius_km, part_visible: x.visible_ratio, altitude_poste_m: x.observer_altitude_m, resolution_mnt_m: x.dem_resolution_m }), demId]);
      }
      resultats.push({ vigie: p?.nom, ok: x.ok, surface_visible_km2: x.area_km2, part_visible: x.visible_ratio, erreur: x.erreur });
    }
  }
  await audit(req, 'referentiels.champ_de_vision', 'lookout_posts', null, { calcules: resultats.filter((r) => r.ok).length, sans_mnt: sansMnt.length });
  res.json({ resultats, sans_mnt: sansMnt, remarque: sansMnt.length ? 'Ces postes ne sont couverts par aucun MNT actif : leur couverture reste le cercle théorique.' : undefined });
}));

referentielsRouter.delete('/mnt/:id', requireAnyPerm('referentiels.manage', 'referentiels.wilaya'), ah(async (req, res) => {
  const scope = dataScope(req);
  const own = await one('SELECT wilaya_code FROM dem_sources WHERE id = $1', [Number(req.params.id)]);
  if (own && !scope.national && own.wilaya_code !== scope.wilaya) throw new HttpError(403, 'Raster d\'une autre wilaya (ou national) : suppression réservée à son responsable');
  // Les champs de vision calculés sur ce MNT redeviennent des cercles théoriques
  await query('UPDATE lookout_posts SET viewshed = NULL, viewshed_area_km2 = NULL, viewshed_computed_at = NULL WHERE viewshed_dem_id = $1', [Number(req.params.id)]);
  const d = await one('DELETE FROM dem_sources WHERE id = $1 RETURNING path', [Number(req.params.id)]);
  if (!d) throw new HttpError(404, 'MNT inconnu');
  if (d.path) fs.rmSync(d.path, { force: true }); // ancien stockage « fichier » ; les tuiles en base partent avec la ligne
  await audit(req, 'referentiels.mnt_delete', 'dem_sources', req.params.id, null);
  res.json({ ok: true });
}));
