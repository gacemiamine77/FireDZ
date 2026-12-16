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
import { scienceRaw } from './science';

export type RasterKind = 'mnt' | 'pente' | 'exposition';
export type Bbox = [number, number, number, number];

export interface PreparedRaster {
  tuiles: string[]; crs_origine: string; bounds_4326: Bbox; resolution_m: number; largeur: number; hauteur: number;
  pixels_valides: number; octets: number; echelle: number; min: number; max: number;
}

export async function prepareRaster(data: Buffer, kind: RasterKind, unite?: string) {
  return scienceRaw<PreparedRaster>('/terrain/tiles', data, { kind, unite }, 900_000);
}

/** Place occupée : rasters (tuiles) et base entière, en Mo ; quota réglable. */
export async function rasterUsage() {
  const st = await getSetting<{ quota_mo: number }>('stockage_rasters');
  const r = await one(`SELECT pg_total_relation_size('dem_tiles') t, pg_database_size(current_database()) d`);
  return { rasters_mo: Math.round(Number(r!.t) / 1e5) / 10, base_mo: Math.round(Number(r!.d) / 1e5) / 10, quota_mo: st.quota_mo };
}

/** Refuse l'import si le quota serait dépassé (estimation : taille brute des tuiles). */
export async function checkQuota(octets: number) {
  const u = await rasterUsage();
  const apres = u.rasters_mo + octets / 1e6;
  if (apres > u.quota_mo) {
    throw new HttpError(413, `Place réservée aux rasters dépassée : ${u.rasters_mo} Mo utilisés + ${(octets / 1e6).toFixed(1)} Mo pour ce fichier > quota de ${u.quota_mo} Mo. `
      + 'Supprimer d\'anciens rasters (pente et exposition peuvent être recalculées à partir du MNT), relever le quota (paramètre « stockage_rasters ») si l\'offre de la base le permet, ou passer à un stockage objet.');
  }
  return u;
}

export async function insertRaster(meta: {
  nom: string; kind: RasterKind; unite: string | null; wilaya: number | null; source: string | null; licence: string | null; userId: string;
}, p: PreparedRaster) {
  const [w, s, e, n] = p.bounds_4326;
  return tx(async (c) => {
    const row = (await c.query(
      `INSERT INTO dem_sources (nom, path, stockage, emprise, resolution_m, crs, crs_origine, source, licence, uploaded_by, kind, unite, wilaya_code, echelle, octets, nb_tuiles, valeurs)
       VALUES ($1, NULL, 'base', ST_MakeEnvelope($2,$3,$4,$5,4326), $6, 'EPSG:4326', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
      [meta.nom, w, s, e, n, p.resolution_m, p.crs_origine, meta.source, meta.licence, meta.userId, meta.kind, meta.unite, meta.wilaya, p.echelle, p.octets, p.tuiles.length,
       { min: p.min, max: p.max }])).rows[0];
    for (let i = 0; i < p.tuiles.length; i += 50) {
      await c.query(`INSERT INTO dem_tiles (dem_id, rast) SELECT $1, ST_RastFromWKB(decode(t, 'base64')) FROM unnest($2::text[]) t`, [row.id, p.tuiles.slice(i, i + 50)]);
    }
    return row.id as number;
  });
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
