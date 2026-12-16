/**
 * Catalogue ouvert des facteurs d'éclosion : calcul des facteurs STATIQUES sur la grille de modélisation.
 *
 *  source.type          calcul         méthode
 *  couche | table       distance       distance (km) à l'objet le plus proche (PostGIS, index spatial)
 *  couche | table       densite        objets par km² (points) ou km de lignes par km² dans un rayon
 *  couche | table       part_surface   part de la surface couverte par des polygones dans un rayon (0 = la cellule seule)
 *  couche               attribut       valeur numérique d'un champ du polygone contenant le centre de la cellule
 *  cote                 distance       distance (km) au trait de côte approximatif
 *  occupation_sol       part_surface   part des classes demandées dans un rayon (moteur scientifique)
 *  relief               valeur         altitude moyenne ou pente moyenne (MNT importé, moteur scientifique)
 * Les facteurs dynamiques (météo du jour, calendrier, historique) sont calculés par le moteur à chaque échantillon.
 */
import crypto from 'node:crypto';
import { cellCenter, COAST_APPROX, haversineM, inNationalMask, NATIONAL_EAST_LIMIT, NATIONAL_GRID, type GridDef } from '@fdz/shared';
import type pg from 'pg';
import { one, pool, query } from '../database/pool';
import { science } from '../services/science';
import { rasterSources } from '../services/rasterStore';
import { getSetting } from '../services/settings';

export const SOURCE_TABLES: Record<string, { label: string; geom: string }> = {
  forest_massifs: { label: 'Massifs forestiers (inventaire)', geom: 'geom' },
  sensitive_sites: { label: 'Enjeux (habitat, infrastructures)', geom: 'geom' },
  water_points: { label: 'Points d\'eau', geom: 'geom' },
  assembly_points: { label: 'Points de rassemblement', geom: 'geom' },
  restricted_airspace: { label: 'Espace aérien réglementé', geom: 'geom' },
};

/** Grille de modélisation : même emprise que la grille nationale, pas réglable. */
export function modelGrid(step: number): GridDef {
  const north = NATIONAL_GRID.south + NATIONAL_GRID.nrows * NATIONAL_GRID.step;
  const east = NATIONAL_EAST_LIMIT;
  return { west: NATIONAL_GRID.west, south: NATIONAL_GRID.south, step, ncols: Math.ceil((east - NATIONAL_GRID.west) / step), nrows: Math.ceil((north - NATIONAL_GRID.south) / step) };
}
export const gridKey = (g: GridDef) => String(g.step);

export function maskCells(g: GridDef) {
  const idx: number[] = [], lon: number[] = [], lat: number[] = [];
  for (let r = 0; r < g.nrows; r++) {
    for (let c = 0; c < g.ncols; c++) {
      const x = g.west + (c + 0.5) * g.step, y = g.south + (g.nrows - r - 0.5) * g.step;
      if (inNationalMask(x, y)) { idx.push(r * g.ncols + c); lon.push(x); lat.push(y); }
    }
  }
  return { idx, lon, lat };
}
export const cellOf = (g: GridDef, lon: number, lat: number) => {
  const c = Math.floor((lon - g.west) / g.step), r = g.nrows - 1 - Math.floor((lat - g.south) / g.step);
  return r < 0 || c < 0 || r >= g.nrows || c >= g.ncols ? -1 : r * g.ncols + c;
};

export async function currentGrid() {
  const st = await getSetting<any>('modele_eclosion');
  return modelGrid(Number(st.grille_pas) || 0.02);
}

/** Table temporaire des centres de cellules (session du client). */
async function cellsTable(client: pg.PoolClient, g: GridDef) {
  const m = maskCells(g);
  await client.query(`CREATE TEMP TABLE IF NOT EXISTS tmp_cells (idx INT PRIMARY KEY, geom geometry(Point,4326)) ON COMMIT DROP`);
  await client.query(`TRUNCATE tmp_cells`);
  await client.query(`INSERT INTO tmp_cells SELECT i, ST_SetSRID(ST_MakePoint(x, y), 4326) FROM unnest($1::int[], $2::float8[], $3::float8[]) AS t(i, x, y)`, [m.idx, m.lon, m.lat]);
  await client.query(`CREATE INDEX ON tmp_cells USING gist (geom)`);
  await client.query(`ANALYZE tmp_cells`);
  return m;
}

/** Sous-requête des objets source d'un facteur (géométrie « geom »). */
function sourceSql(src: any, params: unknown[]) {
  if (src.type === 'couche') { params.push(src.layer_id); return `SELECT geom FROM factor_features WHERE layer_id = $${params.length}`; }
  if (src.type === 'theme') {
    // toutes les couches de ce thème, fournies wilaya par wilaya
    params.push(src.theme);
    return `SELECT ff.geom FROM factor_features ff JOIN factor_layers fl ON fl.id = ff.layer_id WHERE fl.theme = $${params.length}`;
  }
  if (src.type === 'table') {
    const t = SOURCE_TABLES[src.table];
    if (!t) throw new Error(`Table source non autorisée : ${src.table}`);
    return `SELECT ${t.geom} AS geom FROM ${src.table}`;
  }
  if (src.type === 'cote') {
    const wkt = `LINESTRING(${COAST_APPROX.map((p: number[]) => `${p[0]} ${p[1]}`).join(', ')})`;
    return `SELECT ST_GeomFromText('${wkt}', 4326) AS geom`;
  }
  throw new Error(`Source ${src.type} non calculable par la base`);
}

/** Moyenne / somme glissante sur un disque (grille complète). */
function windowSum(g: GridDef, cellVals: Float64Array, rayonM: number, mode: 'mean' | 'sum') {
  const lat0 = g.south + (g.nrows * g.step) / 2;
  const dx = g.step * 111320 * Math.cos((lat0 * Math.PI) / 180), dy = g.step * 110574;
  const rx = Math.ceil(rayonM / dx), ry = Math.ceil(rayonM / dy);
  const offs: [number, number][] = [];
  for (let a = -ry; a <= ry; a++) for (let b = -rx; b <= rx; b++) if ((a * dy) ** 2 + (b * dx) ** 2 <= rayonM ** 2) offs.push([a, b]);
  const out = new Float64Array(cellVals.length).fill(NaN);
  for (let r = 0; r < g.nrows; r++) {
    for (let c = 0; c < g.ncols; c++) {
      let s = 0, n = 0;
      for (const [a, b] of offs) {
        const rr = r + a, cc = c + b;
        if (rr < 0 || cc < 0 || rr >= g.nrows || cc >= g.ncols) continue;
        const v = cellVals[rr * g.ncols + cc];
        if (Number.isFinite(v)) { s += v; n++; }
      }
      out[r * g.ncols + c] = mode === 'sum' ? s : n ? s / n : NaN;
    }
  }
  return { out, areaKm2: (offs.length * dx * dy) / 1e6 };
}

/** Cellules de la wilaya, et cellules utiles au calcul (wilaya + marge de voisinage pour les fenêtres). */
function wilayaCells(g: GridDef, wil: (number | null)[], w: number, maskIdx: number[], marginM: number) {
  const sel = maskIdx.filter((i) => wil[i] === w);
  const k = Math.ceil(marginM / (g.step * 90_000)) + 1;
  const near = new Uint8Array(g.ncols * g.nrows);
  for (const i of sel) {
    const r = Math.floor(i / g.ncols), c = i % g.ncols;
    for (let a = -k; a <= k; a++) for (let b = -k; b <= k; b++) {
      const rr = r + a, cc = c + b;
      if (rr >= 0 && cc >= 0 && rr < g.nrows && cc < g.ncols) near[rr * g.ncols + cc] = 1;
    }
  }
  return { sel, work: maskIdx.filter((i) => near[i]) };
}

/**
 * Calcule et enregistre la grille d'un facteur statique.
 * Avec `wilaya` : mise à jour PARTIELLE – seules les cellules de cette wilaya sont recalculées puis fusionnées
 * dans la grille nationale existante (les autres wilayas sont conservées telles quelles).
 */
export async function computeFactor(factorId: number, opts: { wilaya?: number } = {}) {
  const f = await one(`SELECT * FROM risk_factors WHERE id = $1`, [factorId]);
  if (!f) throw new Error('Facteur introuvable');
  if (f.dynamique) return { dynamique: true };
  const g = await currentGrid();
  const partial = opts.wilaya ?? null;
  const previous = partial ? await one(`SELECT "values" FROM factor_grids WHERE factor_id = $1 AND grid_key = $2 AND grid = $3::jsonb`, [factorId, gridKey(g), JSON.stringify(g)]) : null;
  if (partial && !previous) return { statut: 'ignore', raison: 'facteur jamais calculé sur la grille nationale actuelle : premier calcul à faire par un profil national' };
  if (!partial) await query(`UPDATE risk_factors SET statut = 'en_cours', erreur = NULL WHERE id = $1`, [factorId]);
  const client = await pool.connect();
  const full = new Float64Array(g.ncols * g.nrows).fill(NaN);
  let note = '';
  try {
    await client.query('BEGIN');
    const m = await cellsTable(client, g);
    const src = f.source, p = f.params ?? {};
    let sel = m.idx;
    if (partial) {
      const ws = wilayaCells(g, await gridWilayas(g), partial, m.idx, Number(p.rayon_m ?? 0));
      if (!ws.sel.length) throw new Error(`Aucune cellule de la grille dans la wilaya ${partial}`);
      sel = ws.sel;
      m.idx = ws.work;
      await client.query(`DELETE FROM tmp_cells WHERE NOT (idx = ANY($1::int[]))`, [ws.work]);
    }
    if (['couche', 'theme', 'table', 'cote'].includes(src.type)) {
      const params: unknown[] = [];
      const s = sourceSql(src, params);
      if (f.calcul === 'distance') {
        const rows = (await client.query(
          `SELECT c.idx, (SELECT ST_Distance(c.geom::geography, o.geom::geography) FROM (${s}) o ORDER BY o.geom <-> c.geom LIMIT 1) / 1000 d FROM tmp_cells c`, params)).rows;
        for (const r of rows) full[r.idx] = r.d == null ? NaN : Number(r.d);
        if (rows.every((r) => r.d == null)) note = 'aucun objet dans la source';
      } else if (f.calcul === 'densite' || f.calcul === 'part_surface') {
        const per = new Float64Array(g.ncols * g.nrows).fill(0);
        for (const i of m.idx) per[i] = 0;
        if (f.calcul === 'part_surface') {
          const rows = (await client.query(`SELECT DISTINCT c.idx FROM tmp_cells c JOIN (${s}) o ON ST_Intersects(o.geom, c.geom)`, params)).rows;
          for (const r of rows) per[r.idx] = 1;
        } else {
          // points : nombre ; lignes : longueur (km) des segments dont le milieu tombe dans la cellule
          const rows = (await client.query(
            `WITH o AS (${s}),
                  pts AS (SELECT (ST_Dump(geom)).geom g FROM o WHERE GeometryType(geom) IN ('POINT', 'MULTIPOINT')),
                  seg AS (SELECT (ST_DumpSegments(ST_Segmentize(geom::geography, 250)::geometry)).geom g FROM o WHERE GeometryType(geom) IN ('LINESTRING', 'MULTILINESTRING')),
                  pol AS (SELECT ST_PointOnSurface(geom) g FROM o WHERE GeometryType(geom) IN ('POLYGON', 'MULTIPOLYGON'))
             SELECT ST_X(g) x, ST_Y(g) y, 1.0 w FROM pts UNION ALL SELECT ST_X(g) x, ST_Y(g) y, 1.0 FROM pol
             UNION ALL SELECT ST_X(ST_LineInterpolatePoint(g, 0.5)), ST_Y(ST_LineInterpolatePoint(g, 0.5)), ST_Length(g::geography) / 1000 FROM seg`, params)).rows;
          for (const r of rows) { const i = cellOf(g, r.x, r.y); if (i >= 0) per[i] += Number(r.w); }
        }
        const rayon = Number(p.rayon_m ?? 0);
        if (rayon > 0) {
          const { out, areaKm2 } = windowSum(g, per, rayon, f.calcul === 'densite' ? 'sum' : 'mean');
          for (const i of m.idx) full[i] = f.calcul === 'densite' ? out[i] / areaKm2 : out[i];
        } else {
          const cellKm2 = (g.step * 111.32 * Math.cos((36 * Math.PI) / 180)) * (g.step * 110.574);
          for (const i of m.idx) full[i] = f.calcul === 'densite' ? per[i] / cellKm2 : per[i];
        }
      } else if (f.calcul === 'attribut') {
        if (!['couche', 'theme'].includes(src.type) || !p.champ) throw new Error('Calcul « attribut » : couche de polygones et champ numérique requis');
        params.push(p.champ);
        const layerCond = src.type === 'couche' ? 'f.layer_id = $1' : 'f.layer_id IN (SELECT id FROM factor_layers WHERE theme = $1)';
        const rows = (await client.query(
          `SELECT c.idx, (SELECT (f.attrs->>$${params.length})::float FROM factor_features f WHERE ${layerCond} AND ST_Contains(f.geom, c.geom)
                            AND (f.attrs->>$${params.length}) ~ '^-?[0-9.]+$' LIMIT 1) v FROM tmp_cells c`, params)).rows;
        for (const r of rows) full[r.idx] = r.v == null ? NaN : Number(r.v);
      } else throw new Error(`Calcul ${f.calcul} non pris en charge pour cette source`);
    } else if (src.type === 'occupation_sol') {
      const lc = await getSetting<any>('combustibles');
      const r = await science<{ values: (number | null)[] }>('/factors/landcover-share', {
        grid: g, cellules: m.idx, classes: src.classes, rayon_m: Number(p.rayon_m ?? 0), source: lc.occupation_sol.source,
      }, 1_800_000);
      r.values.forEach((v, i) => { full[i] = v == null ? NaN : v; });
      note = `${lc.occupation_sol.nom}`;
    } else if (src.type === 'relief') {
      // Traitement wilaya par wilaya : chaque wilaya calcule ses cellules avec SES rasters ; puis rasters nationaux pour le reste
      const rasters = await query(`SELECT id, nom, path, stockage, kind, unite, wilaya_code FROM dem_sources WHERE active ORDER BY resolution_m ASC NULLS LAST, id DESC`);
      if (!rasters.length) throw new Error('Aucun MNT, raster de pente ou d\'exposition importé (Administration → Référentiels et relief)');
      const wil = await gridWilayas(g);
      const byW = new Map<number | null, any[]>();
      for (const r of rasters) { const k = r.wilaya_code ?? null; if (!byW.has(k)) byW.set(k, []); byW.get(k)!.push(r); }
      const done = new Set<number>();
      const parts: string[] = [];
      const run = async (cells: number[], list: any[], label: string) => {
        if (!cells.length) return;
        // seules les tuiles qui recouvrent ces cellules sont lues dans la base
        let w0 = Infinity, s0 = Infinity, e0 = -Infinity, n0 = -Infinity;
        for (const i of cells) {
          const c = cellCenter(g, Math.floor(i / g.ncols), i % g.ncols);
          w0 = Math.min(w0, c.lon); e0 = Math.max(e0, c.lon); s0 = Math.min(s0, c.lat); n0 = Math.max(n0, c.lat);
        }
        const h = g.step / 2 + 0.005;
        const sources = await rasterSources(list.map((r) => ({ ...r, wilaya: r.wilaya_code })), [w0 - h, s0 - h, e0 + h, n0 + h]);
        if (!sources.length) { parts.push(`${label} : aucun raster sur la zone`); return; }
        const r = await science<{ values: (number | null)[]; avertissements: string[] }>('/factors/relief', { grid: g, cellules: cells, variable: src.variable, sources }, 1_800_000);
        let n = 0;
        for (const i of cells) { const v = r.values[i]; if (v != null) { full[i] = v; done.add(i); n++; } }
        parts.push(`${label} : ${n} cellule(s)`);
        if (r.avertissements?.length) note += ` ${r.avertissements.join(' ; ')}`;
      };
      for (const [w, list] of byW) {
        if (w === null) continue;
        if (partial && w !== partial) continue;
        await run((partial ? sel : m.idx).filter((i) => wil[i] === w), list, `wilaya ${w}`);
      }
      if (byW.has(null)) await run((partial ? sel : m.idx).filter((i) => !done.has(i)), byW.get(null)!, 'rasters nationaux');
      note = `${parts.join(' ; ')}${note}`;
        } else {
      throw new Error(`Source ${src.type} inconnue`);
    }
    if (partial) {
      // fusion : grille nationale existante, cellules de la wilaya remplacées
      const merged = new Float64Array(g.ncols * g.nrows).fill(NaN);
      (previous!.values as (number | null)[]).forEach((v, i) => { merged[i] = v == null ? NaN : Number(v); });
      for (const i of sel) merged[i] = full[i];
      full.set(merged);
      note = `mise à jour de la wilaya ${partial} (${sel.filter((i) => Number.isFinite(full[i])).length}/${sel.length} cellules)${note ? ` – ${note}` : ''}`;
      m.idx = maskCells(g).idx;
    }
    const vals = m.idx.map((i) => full[i]).filter(Number.isFinite);
    if (!vals.length) throw new Error(`Aucune valeur calculée${note ? ` (${note})` : ''}`);
    const stats = {
      cellules: m.idx.length, valeurs: vals.length, min: Math.min(...vals), max: Math.max(...vals),
      moyenne: vals.reduce((a, b) => a + b, 0) / vals.length, note: note || undefined,
    };
    const version = crypto.createHash('sha1').update(JSON.stringify([f.source, f.calcul, f.params, g, await sourceStamp(f.source)])).digest('hex').slice(0, 16);
    await client.query(
      `INSERT INTO factor_grids (factor_id, grid_key, grid, "values", stats, version) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (factor_id, grid_key) DO UPDATE SET grid = EXCLUDED.grid, "values" = EXCLUDED."values", stats = EXCLUDED.stats, version = EXCLUDED.version, computed_at = now()`,
      [factorId, gridKey(g), g, Array.from(full, (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null)), stats, version]);
    if (partial) {
      await client.query(`UPDATE risk_factors SET wilayas_a_recalculer = array_remove(wilayas_a_recalculer, $2::smallint), updated_at = now() WHERE id = $1`, [factorId, partial]);
    } else {
      await client.query(`UPDATE risk_factors SET statut = 'calcule', erreur = NULL, wilayas_a_recalculer = '{}', updated_at = now() WHERE id = $1`, [factorId]);
    }
    await client.query('COMMIT');
    return { statut: partial ? 'mis_a_jour' : 'calcule', stats };
  } catch (e: any) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (partial) return { statut: 'erreur', erreur: String(e.message ?? e) }; // la grille nationale reste inchangée
    await query(`UPDATE risk_factors SET statut = 'erreur', erreur = $2, updated_at = now() WHERE id = $1`, [factorId, String(e.message ?? e).slice(0, 500)]);
    return { statut: 'erreur', erreur: String(e.message ?? e) };
  } finally {
    client.release();
  }
}

/**
 * Données d'une wilaya modifiées : les facteurs concernés restent utilisables, la wilaya est notée « à mettre à jour ».
 * Données nationales (wilaya null) : le facteur entier est à recalculer.
 */
export async function markFactorsStale(where: string, params: unknown[], wilaya: number | null) {
  if (wilaya) {
    await query(`UPDATE risk_factors SET wilayas_a_recalculer = array_append(array_remove(wilayas_a_recalculer, $${params.length + 1}::smallint), $${params.length + 1}::smallint)
                  WHERE NOT dynamique AND (${where})`, [...params, wilaya]);
  } else {
    await query(`UPDATE risk_factors SET statut = 'a_calculer' WHERE NOT dynamique AND (${where})`, params);
  }
}

/** Empreinte de la donnée source (nombre d'objets, dernière modification connue). */
async function sourceStamp(src: any) {
  if (src.type === 'couche') return (await one(`SELECT nb_objets, created_at FROM factor_layers WHERE id = $1`, [src.layer_id])) ?? null;
  if (src.type === 'table' && SOURCE_TABLES[src.table]) return (await one(`SELECT count(*)::int n FROM ${src.table}`))?.n ?? 0;
  if (src.type === 'occupation_sol') return (await getSetting<any>('combustibles')).occupation_sol.source;
  if (src.type === 'relief') return (await query(`SELECT id FROM dem_sources WHERE active ORDER BY id`)).map((r) => r.id);
  if (src.type === 'theme') return (await query(`SELECT id, nb_objets FROM factor_layers WHERE theme = $1 ORDER BY id`, [src.theme]));
  return null;
}

/** Wilaya de chaque cellule de la grille (mise en cache). */
export async function gridWilayas(g: GridDef) {
  const ex = await one(`SELECT wilayas FROM model_grid_wilayas WHERE grid_key = $1 AND grid = $2::jsonb`, [gridKey(g), JSON.stringify(g)]);
  if (ex) return ex.wilayas as (number | null)[];
  const client = await pool.connect();
  const out: (number | null)[] = new Array(g.ncols * g.nrows).fill(null);
  try {
    await client.query('BEGIN');
    await cellsTable(client, g);
    const rows = (await client.query(
      `SELECT c.idx, (SELECT w.code FROM wilaya_territories w WHERE ST_Intersects(w.geom, c.geom) LIMIT 1) w FROM tmp_cells c`)).rows;
    for (const r of rows) out[r.idx] = r.w ?? null;
    await client.query(`INSERT INTO model_grid_wilayas (grid_key, grid, wilayas) VALUES ($1,$2,$3)
                        ON CONFLICT (grid_key) DO UPDATE SET grid = EXCLUDED.grid, wilayas = EXCLUDED.wilayas`, [gridKey(g), g, out.map((w) => w ?? 0)]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally { client.release(); }
  return out;
}

export { haversineM };
