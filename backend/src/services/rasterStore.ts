/**
 * Rasters de relief rangés dans la base (PostGIS raster, tuiles int16) – voir scientific/terrain/store.py.
 *
 *  - import : le GeoTIFF est envoyé au moteur, qui le reprojette en WGS84 et le découpe en tuiles ; les tuiles sont
 *    insérées dans dem_tiles ; un quota protège la base (offre gratuite Neon : 1 Go pour toute la base) ;
 *  - lecture : seules les tuiles qui recouvrent la zone utile (feu, cellules d'une wilaya, rayon d'une vigie) sont
 *    renvoyées au moteur ; un petit cache en mémoire évite de relire la base pour des calculs rapprochés.
 *
 * Les rasters importés avant la v0.18 (stockage « fichier ») restent lus sur le disque, s'il existe encore.
 */
import path from 'node:path';
import { HttpError } from '../api/http';
import { one, query, tx } from '../database/pool';
import { getSetting } from './settings';
import { science, scienceDelete, scienceUploadFile } from './science';

export type RasterKind = 'mnt' | 'pente' | 'exposition';
export type Bbox = [number, number, number, number];

export interface RasterPlan {
  depot: string; octets_fichier: number; crs_origine: string; bounds_4326: Bbox; resolution_m: number; largeur: number; hauteur: number;
  transform: number[]; tuiles_max: number; tuiles_x: number; octets_max: number; nodata_source: number | null;
}
interface Batch { tuiles: { n: number; wkb: string }[]; suivant: number; fini: boolean; pixels_valides: number; pixels_hors_plage: number; min: number | null; max: number | null }

/** Étape 1 : le fichier est envoyé en flux au moteur, qui renvoie la grille cible (sans lire les pixels). */
export async function depositRaster(filePath: string) {
  return scienceUploadFile<RasterPlan>('/terrain/depot', filePath);
}
export async function dropDeposit(depot: string) { await scienceDelete(`/terrain/depot/${depot}`); }

const BATCH = 32;

/**
 * Étape 2 : tuiles produites par lots par le moteur (mémoire bornée de part et d'autre) et insérées dans UNE transaction ;
 * les contrôles (valeurs, quota) sont faits sur l'ensemble : en cas de refus, rien n'est enregistré.
 */
export async function storeRaster(meta: {
  nom: string; kind: RasterKind; unite: string | null; wilaya: number | null; source: string | null; licence: string | null; userId: string;
}, plan: RasterPlan, onProgress?: (done: number, total: number) => void) {
  const before = await rasterUsage();
  // refus immédiat d'un raster manifestement trop grand (même s'il était plein)
  if (plan.octets_max / 1e6 > 3 * Math.max(0, before.quota_mo - before.rasters_mo)) {
    throw new HttpError(413, `Raster trop volumineux : ${plan.largeur} × ${plan.hauteur} pixels (jusqu'à ${(plan.octets_max / 1e6).toFixed(0)} Mo une fois rangé) pour ${Math.max(0, before.quota_mo - before.rasters_mo).toFixed(0)} Mo encore disponibles sur le quota. `
      + 'Découper le MNT à l\'emprise de la wilaya, ou relever le quota (paramètre « stockage_rasters ») si l\'offre de la base le permet.');
  }
  const [w, s, e, n] = plan.bounds_4326;
  return tx(async (c) => {
    const row = (await c.query(
      `INSERT INTO dem_sources (nom, path, stockage, emprise, resolution_m, crs, crs_origine, source, licence, uploaded_by, kind, unite, wilaya_code, echelle)
       VALUES ($1, NULL, 'base', ST_MakeEnvelope($2,$3,$4,$5,4326), $6, 'EPSG:4326', $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [meta.nom, w, s, e, n, plan.resolution_m, plan.crs_origine, meta.source, meta.licence, meta.userId, meta.kind, meta.unite, meta.wilaya,
       meta.kind === 'mnt' ? 0.1 : meta.kind === 'pente' ? 0.01 : 0.1])).rows[0];
    let k = 0, octets = 0, tuiles = 0, valides = 0, hors = 0, vmin = Infinity, vmax = -Infinity;
    for (;;) {
      const b = await science<Batch>(`/terrain/depot/${plan.depot}/tuiles`, { plan, kind: meta.kind, unite: meta.unite, debut: k, nombre: BATCH }, 600_000);
      if (b.tuiles.length) {
        await c.query(`INSERT INTO dem_tiles (dem_id, rast) SELECT $1, ST_RastFromWKB(decode(t, 'base64')) FROM unnest($2::text[]) t`, [row.id, b.tuiles.map((t) => t.wkb)]);
        for (const t of b.tuiles) octets += (t.wkb.length * 3) / 4;
        tuiles += b.tuiles.length;
      }
      valides += b.pixels_valides; hors += b.pixels_hors_plage;
      if (b.min != null) vmin = Math.min(vmin, b.min);
      if (b.max != null) vmax = Math.max(vmax, b.max);
      k = b.suivant;
      onProgress?.(k, plan.tuiles_max);
      if (before.rasters_mo + octets / 1e6 > before.quota_mo) {
        throw new HttpError(413, `Place réservée aux rasters dépassée pendant l'import (${before.rasters_mo} Mo déjà utilisés, quota ${before.quota_mo} Mo) : rien n'a été enregistré. `
          + 'Supprimer d\'anciens rasters (pente et exposition peuvent être recalculées à partir du MNT), découper le MNT à la wilaya, ou relever le quota si l\'offre de la base le permet.');
      }
      if (b.fini) break;
    }
    if (!valides) throw new HttpError(422, 'Aucune valeur valide dans le raster (vérifier la valeur « sans donnée » et la projection)');
    if (meta.kind === 'mnt' && hors / (valides + hors) > 0.01) {
      throw new HttpError(422, `${Math.round((hors / (valides + hors)) * 100)} % des altitudes hors de −500…3270 m : vérifier l'unité (mètres attendus) et la valeur « sans donnée » du fichier`);
    }
    await c.query(`UPDATE dem_sources SET octets = $2, nb_tuiles = $3, valeurs = $4 WHERE id = $1`, [row.id, Math.round(octets), tuiles, { min: vmin, max: vmax }]);
    return { id: row.id as number, nb_tuiles: tuiles, octets: Math.round(octets), valeurs: { min: vmin, max: vmax }, pixels_hors_plage: hors };
  });
}

/** Place occupée : rasters (tuiles) et base entière, en Mo ; quota réglable. */
export async function rasterUsage() {
  const st = await getSetting<{ quota_mo: number }>('stockage_rasters');
  const r = await one(`SELECT pg_total_relation_size('dem_tiles') t, pg_database_size(current_database()) d`);
  return { rasters_mo: Math.round(Number(r!.t) / 1e5) / 10, base_mo: Math.round(Number(r!.d) / 1e5) / 10, quota_mo: st.quota_mo };
}

// ------------------------------------------------------------------ lecture (avec cache LRU par tuile)
const CACHE_MAX = 64 * 1024 * 1024;
const cache = new Map<number, string>();
let cacheBytes = 0;
function remember(id: number, b64: string) {
  if (cache.has(id)) return;
  cache.set(id, b64);
  cacheBytes += b64.length;
  while (cacheBytes > CACHE_MAX && cache.size) {
    const [k, v] = cache.entries().next().value as [number, string];
    cache.delete(k);
    cacheBytes -= v.length;
  }
}
export function clearRasterCache() { cache.clear(); cacheBytes = 0; }

/** Tuiles (base64 WKB) d'un raster qui recouvrent l'emprise ; toutes si bbox absent. */
export async function tilesFor(demId: number, bbox?: Bbox | null) {
  const ids = (await query(
    `SELECT id FROM dem_tiles WHERE dem_id = $1 AND ($2::float8 IS NULL OR ST_ConvexHull(rast) && ST_MakeEnvelope($2, $3, $4, $5, 4326)) ORDER BY id`,
    [demId, ...(bbox ?? [null, null, null, null])])).map((r) => Number(r.id));
  const missing = ids.filter((i) => !cache.has(i));
  if (missing.length) {
    const rows = await query(`SELECT id, encode(ST_AsBinary(rast), 'base64') b FROM dem_tiles WHERE id = ANY($1::bigint[])`, [missing]);
    for (const r of rows) remember(Number(r.id), String(r.b).replace(/\n/g, ''));
  }
  return ids.map((i) => cache.get(i)).filter((x): x is string => !!x);
}

/** Sources de relief à transmettre au moteur pour une emprise : { kind, nom, unite, wilaya, tuiles | path }. */
export async function rasterSources(rows: { id: number; nom: string; kind: string; unite: string | null; wilaya?: number | null; stockage: string; path: string | null }[], bbox?: Bbox | null) {
  const out: any[] = [];
  for (const r of rows) {
    const base = { kind: r.kind, nom: r.nom, unite: r.unite, wilaya: r.wilaya ?? null };
    if (r.stockage === 'base') {
      const tuiles = await tilesFor(r.id, bbox);
      if (tuiles.length) out.push({ ...base, tuiles });
    } else if (r.path) {
      out.push({ ...base, path: path.resolve(r.path) });
    }
  }
  return out;
}

/** Emprise (degrés) d'un cercle de rayon donné autour d'un point. */
export function bboxAround(lon: number, lat: number, radiusM: number): Bbox {
  const dy = radiusM / 110_574, dx = radiusM / (111_320 * Math.cos((lat * Math.PI) / 180));
  return [lon - dx, lat - dy, lon + dx, lat + dy];
}
