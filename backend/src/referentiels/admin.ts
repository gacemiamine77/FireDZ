/**
 * Chargement des limites administratives fournies avec la plateforme (data/referentiels) :
 *   - frontière nationale (geoBoundaries ADM0, OpenStreetMap – ODbL) ;
 *   - 1 540 communes (geoBoundaries ADM3, OpenStreetMap – CC BY-SA 2.0 selon les métadonnées geoBoundaries) ;
 *   - limites des wilayas (geoBoundaries ADM1, découpage à 48 wilayas, OpenStreetMap – ODbL).
 * Ce ne sont PAS des limites officielles de l'INCT : elles sont marquées comme telles et peuvent être remplacées
 * par les limites officielles (import de référentiels ou `db import-boundaries`).
 *
 * Découpage de 2019/2021 (58 wilayas) : les limites des 8 wilayas dont sont issues les 10 nouvelles
 * (Adrar, Biskra, Béchar, Tamanrasset, Ouargla, Illizi, El Oued, Ghardaïa) ne correspondent plus au découpage
 * actuel ; elles ne sont donc PAS chargées. Les communes de ces territoires sont rattachées au chef-lieu le plus
 * proche parmi la wilaya d'origine et les wilayas qui en sont issues, avec le drapeau `wilaya_is_approx`.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pool } from '../database/pool';

export const OSM_ATTRIBUTION = '© contributeurs OpenStreetMap, via geoBoundaries (wmgeolab)';
export const SPLIT_WILAYAS: Record<number, number[]> = { 1: [49, 50], 7: [51], 8: [52], 11: [53, 54], 30: [55], 33: [56], 39: [57], 47: [58] };

export function normalizeName(s: string) {
  return s.normalize('NFD').replace(/[̀-ͯ‎‏]/g, '').toLowerCase().replace(/[’'`-]/g, ' ').replace(/\s+/g, ' ').trim();
}

function dataDir() {
  let dir = process.cwd();
  for (let i = 0; i < 5; i++) {
    const cand = path.join(dir, 'data', 'referentiels');
    if (fs.existsSync(cand)) return cand;
    dir = path.dirname(dir);
  }
  return null;
}

const readGz = (f: string) => JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString('utf8'));

export async function loadAdminBoundaries({ force = false } = {}) {
  const dir = dataDir();
  if (!dir) return { charge: false, raison: 'dossier data/referentiels absent' };
  const already = Number((await pool.query(`SELECT count(*) FROM communes WHERE source LIKE 'geoBoundaries%'`)).rows[0].count);
  if (already && !force) return { charge: false, raison: 'déjà chargé' };

  // Frontière nationale
  const nat = readGz(path.join(dir, 'algerie_frontiere_osm.geojson.gz'));
  await pool.query('DELETE FROM national_boundary');
  await pool.query(
    `INSERT INTO national_boundary (nom, geom, source, licence)
     VALUES ('Algérie', ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($1),4326)),3)), $2, $3)`,
    [JSON.stringify(nat.features[0].geometry), 'geoBoundaries ADM0 (OpenStreetMap, Wambacher)', 'ODbL 1.0 – ' + OSM_ATTRIBUTION]);

  // Wilayas non concernées par le redécoupage : limites OSM (seulement si aucune limite officielle n'est déjà en place)
  const wil = readGz(path.join(dir, 'wilayas_48_osm.geojson.gz'));
  const keep = wil.features.filter((f: any) => !f.properties.redecoupee);
  const r = await pool.query(
    `UPDATE wilayas w SET geom = ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(f->>'geometry'),4326)),3)),
            geom_source = 'geoBoundaries ADM1 (OpenStreetMap) – non officiel', geom_licence = $2
       FROM json_array_elements($1::json) f
      WHERE w.code = (f->'properties'->>'code')::int AND (w.geom IS NULL OR w.geom_source LIKE 'geoBoundaries%' OR $3::boolean)`,
    [JSON.stringify(keep.map((f: any) => ({ ...f, geometry: JSON.stringify(f.geometry) }))), 'ODbL 1.0 – ' + OSM_ATTRIBUTION, force]);

  // Communes
  const com = readGz(path.join(dir, 'communes_osm.geojson.gz'));
  const rows = com.features.map((f: any) => ({
    code: `GB-${f.properties.id}`, nom: f.properties.nom || 'Commune sans nom (OSM)', nn: normalizeName(f.properties.nom || ''),
    w48: f.properties.wilaya_48, split: !!SPLIT_WILAYAS[f.properties.wilaya_48],
    cands: [f.properties.wilaya_48, ...(SPLIT_WILAYAS[f.properties.wilaya_48] ?? [])], geometry: JSON.stringify(f.geometry),
  }));
  await pool.query(`DELETE FROM communes WHERE source LIKE 'geoBoundaries%'`);
  for (let i = 0; i < rows.length; i += 300) {
    await pool.query(
      `INSERT INTO communes (code, nom_fr, nom_normalise, geom, wilaya_code, wilaya_is_approx, source, licence)
       SELECT r->>'code', r->>'nom', r->>'nn', g,
              CASE WHEN (r->>'split')::boolean
                   THEN (SELECT w.code FROM wilayas w WHERE w.code = ANY (ARRAY(SELECT json_array_elements_text(r->'cands')::int))
                          ORDER BY w.chef_lieu <-> ST_PointOnSurface(g) LIMIT 1)
                   ELSE (r->>'w48')::int END,
              (r->>'split')::boolean, 'geoBoundaries ADM3 (OpenStreetMap)', $2
         FROM json_array_elements($1::json) r,
              LATERAL (SELECT ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(r->>'geometry'),4326)),3)) AS g) x
       ON CONFLICT (code) DO UPDATE SET geom = EXCLUDED.geom, nom_fr = EXCLUDED.nom_fr, nom_normalise = EXCLUDED.nom_normalise,
         wilaya_code = EXCLUDED.wilaya_code, wilaya_is_approx = EXCLUDED.wilaya_is_approx`,
      [JSON.stringify(rows.slice(i, i + 300)), 'CC BY-SA 2.0 / ODbL – ' + OSM_ATTRIBUTION]);
  }
  await pool.query(`SELECT refresh_wilaya_territories()`); // contours et voisines des wilayas (compétence territoriale)
  return { charge: true, communes: rows.length, wilayas_limites: r.rowCount, frontiere: true };
}
