/**
 * Aide à la décision en prévention :
 *  - cellules prioritaires (classe de risque ≥ seuil) enrichies : enjeux proches, massif, surveillance (vigies, caméras),
 *    point d'eau le plus proche, délai d'intervention estimé du moyen de lutte disponible le plus rapide ;
 *  - indice de priorisation EXPLICABLE (pondérations dans app_settings.prevention, non calibrées) ;
 *  - classement par commune ;
 *  - proposition de prépositionnement (couverture maximale gloutonne) à valider par une autorité.
 *
 * Limites assumées : distances à vol d'oiseau × facteur de détour (pas de réseau routier de référence),
 * vitesses moyennes par type de moyen, cellules de 0,05° (~5 km), caméras = secteur théorique sans relief.
 */
import { NATIONAL_GRID, RISK_CLASS_LABELS, cellCenter, classIndex, haversineM, type GridDef } from '@fdz/shared';
import { one, query } from '../database/pool';
import { getSetting } from '../services/settings';

export interface PreventionSettings {
  classe_minimale: number;
  delai_cible_min: number;
  facteur_detour: number;
  rayon_enjeux_km: number;
  deplacement_max_km: number;
  vitesse_defaut_kmh: Record<string, number>;
  mobilisation_min: { sol: number; aerien: number };
  poids_classe: Record<string, number>;
  poids_enjeu: number;
  facteur_hors_foret: number;
  facteur_non_surveille: number;
  facteur_delai_depasse: number;
  poids_pente: number;          // indice × (1 + poids_pente × min(1, pente / 30°)) : feu plus rapide en montée, accès plus difficile
}

export const PREVENTION_DEFAULTS: PreventionSettings = {
  classe_minimale: 3, delai_cible_min: 20, facteur_detour: 1.4, rayon_enjeux_km: 3, deplacement_max_km: 60,
  vitesse_defaut_kmh: { ccf: 50, colonne_mobile: 45, premiere_intervention: 55, patrouille: 50, helicoptere: 200, avion_bombardier: 300, engin: 25 },
  mobilisation_min: { sol: 5, aerien: 15 },
  poids_classe: { '2': 0.5, '3': 1, '4': 2 }, poids_enjeu: 0.5, facteur_hors_foret: 0.3, facteur_non_surveille: 1.3, facteur_delai_depasse: 1.2, poids_pente: 0.5,
};

/** Date SQL (DATE → objet Date à minuit local) en « AAAA-MM-JJ ». */
export function dstr(v: unknown): string {
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return String(v ?? '').slice(0, 10);
}

export async function preventionSettings(): Promise<PreventionSettings> {
  let s: Partial<PreventionSettings> = {};
  try { s = await getSetting<Partial<PreventionSettings>>('prevention'); } catch { /* valeurs par défaut */ }
  return { ...PREVENTION_DEFAULTS, ...s, vitesse_defaut_kmh: { ...PREVENTION_DEFAULTS.vitesse_defaut_kmh, ...(s.vitesse_defaut_kmh ?? {}) },
    mobilisation_min: { ...PREVENTION_DEFAULTS.mobilisation_min, ...(s.mobilisation_min ?? {}) },
    poids_classe: { ...PREVENTION_DEFAULTS.poids_classe, ...(s.poids_classe ?? {}) } };
}

export const UNIT_TYPE_LABELS: Record<string, string> = {
  ccf: 'Camion-citerne feux de forêts (CCF)', colonne_mobile: 'Colonne mobile', premiere_intervention: 'Équipe de première intervention',
  patrouille: 'Patrouille de surveillance', helicoptere: 'Hélicoptère bombardier d\'eau', avion_bombardier: 'Avion bombardier d\'eau', engin: 'Engin de terrassement',
};
export const AERIAL = new Set(['helicoptere', 'avion_bombardier']);
export const FIGHTING = new Set(['ccf', 'colonne_mobile', 'premiere_intervention', 'engin', 'helicoptere', 'avion_bombardier']);

/** Délai d'arrivée estimé (min) d'un moyen à une distance donnée (à vol d'oiseau). */
export function etaMin(distKm: number, type: string, speedKmh: number, s: PreventionSettings) {
  const aerial = AERIAL.has(type);
  return (aerial ? s.mobilisation_min.aerien : s.mobilisation_min.sol) + (60 * distKm * (aerial ? 1 : s.facteur_detour)) / speedKmh;
}
/** Rayon (km à vol d'oiseau) atteignable dans le délai cible. */
export function reachKm(type: string, speedKmh: number, delaiMin: number, s: PreventionSettings) {
  const aerial = AERIAL.has(type);
  const t = delaiMin - (aerial ? s.mobilisation_min.aerien : s.mobilisation_min.sol);
  return t <= 0 ? 0 : (speedKmh * t) / 60 / (aerial ? 1 : s.facteur_detour);
}

/** Carte de référence : carte de risque récente, sinon carte de danger (le choix est toujours explicité). */
export async function referenceMap(kind: 'auto' | 'risque' | 'danger' = 'auto') {
  const pick = async (k: string) => one(`SELECT * FROM risk_maps WHERE kind = $1 ORDER BY valid_date DESC, created_at DESC LIMIT 1`, [k]);
  let m: any = null, raison = '';
  if (kind === 'risque' || kind === 'auto') {
    m = await pick('risque');
    if (m && kind === 'auto' && (Date.now() - new Date(m.valid_date).getTime()) / 86400000 > 2) { m = null; raison = 'carte de risque trop ancienne'; }
    else if (m) raison = 'carte de risque (danger × susceptibilité)';
  }
  if (!m && kind !== 'risque') { m = await pick('danger'); if (m) raison = `carte de danger météorologique (FWI)${raison ? ` – ${raison}` : ''}`; }
  if (!m) return null;
  return { map: m, raison, label: m.kind === 'risque' ? 'Risque d\'incendie' : 'Danger météorologique (FWI)' };
}

export interface PriorityCell {
  idx: number; lon: number; lat: number; valeur: number; classe: number; classe_label: string;
  enjeux: number; enjeux_ids: number[]; categories: string | null; massif: string | null;
  vu_vigie: boolean; vu_camera: boolean; surveille: boolean;
  eau_m: number | null; eau_nom: string | null;
  moyen: { code: string; nom: string; type: string; km: number; delai_min: number } | null;
  commune: string | null; commune_id: number | null; wilaya_code: number | null; wilaya: string | null;
  score: number; facteurs: Record<string, number>; pente_deg: number | null;
}

/** Cellules de classe ≥ minClass, enrichies (une requête PostGIS pour toutes les cellules). */
export async function priorityCells(opts: { kind?: 'auto' | 'risque' | 'danger'; minClass?: number; wilaya?: number; wilayas?: number[] | null; limit?: number; foretSeulement?: boolean } = {}) {
  const s = await preventionSettings();
  const ref = await referenceMap(opts.kind ?? 'auto');
  if (!ref) return null;
  const m = ref.map;
  const g = m.grid as GridDef;
  const breaks = m.classes.breaks as number[];
  const minClass = opts.minClass ?? s.classe_minimale;
  const idx: number[] = [], lon: number[] = [], lat: number[] = [], cls: number[] = [], val: number[] = [];
  (m.values as (number | null)[]).forEach((v, i) => {
    if (v === null || v === undefined) return;
    const c = classIndex(v, breaks);
    if (c < minClass) return;
    const p = cellCenter(g, Math.floor(i / g.ncols), i % g.ncols);
    idx.push(i); lon.push(p.lon); lat.push(p.lat); cls.push(c); val.push(v);
  });
  const limit = opts.limit ?? 6000;
  const truncated = idx.length > limit;
  if (truncated) { // garder les valeurs les plus fortes
    const order = idx.map((_, k) => k).sort((a, b) => val[b] - val[a]).slice(0, limit);
    const keep = (a: number[]) => order.map((k) => a[k]);
    [idx, lon, lat, cls, val].forEach((a, j) => { const k = keep(a); a.length = 0; a.push(...k); void j; });
  }
  const rows = idx.length ? await query(
    `WITH c AS (SELECT * FROM unnest($1::int[], $2::float8[], $3::float8[], $4::int[], $5::float8[]) AS t(idx, lon, lat, cls, val)),
     cg AS (SELECT c.*, ST_SetSRID(ST_MakePoint(c.lon, c.lat), 4326) pt,
                   ST_MakeEnvelope(c.lon - $6::float8 / 2, c.lat - $6::float8 / 2, c.lon + $6::float8 / 2, c.lat + $6::float8 / 2, 4326) cell FROM c),
     vis AS (SELECT COALESCE(viewshed, ST_Buffer(geom::geography, visibility_radius_km * 1000, 'quad_segs=8')::geometry) g
               FROM lookout_posts WHERE status = 'operationnel'),
     cam AS (SELECT geom, azimuth_deg, fov_deg, range_km FROM cameras WHERE status = 'operationnel')
     SELECT cg.idx, cg.lon, cg.lat, cg.cls, cg.val,
            en.ids AS enjeux_ids, en.cats AS categories,
            (SELECT f.nom FROM forest_massifs f WHERE ST_Intersects(f.geom, cg.cell) ORDER BY ST_Area(ST_Intersection(f.geom, cg.cell)) DESC LIMIT 1) AS massif,
            EXISTS (SELECT 1 FROM vis WHERE ST_Intersects(vis.g, cg.pt)) AS vu_vigie,
            EXISTS (SELECT 1 FROM cam WHERE ST_DWithin(cam.geom::geography, cg.pt::geography, cam.range_km * 1000)
                      AND abs(mod((degrees(ST_Azimuth(cam.geom, cg.pt)) - cam.azimuth_deg + 540)::numeric, 360) - 180) <= cam.fov_deg / 2) AS vu_camera,
            w.eau_m, w.eau_nom, co.id AS commune_id, co.nom_fr AS commune, co.wilaya_code, wi.nom_fr AS wilaya
       FROM cg
       LEFT JOIN LATERAL (SELECT array_agg(s.id ORDER BY s.id) ids, string_agg(DISTINCT s.categorie, ', ') cats
                            FROM sensitive_sites s WHERE ST_DWithin(s.geom::geography, cg.pt::geography, $7::float8)) en ON true
       LEFT JOIN LATERAL (SELECT round(ST_Distance(wp.geom::geography, cg.pt::geography)) eau_m, wp.nom eau_nom
                            FROM water_points wp ORDER BY wp.geom <-> cg.pt LIMIT 1) w ON true
       LEFT JOIN LATERAL (SELECT id, nom_fr, wilaya_code FROM communes WHERE geom IS NOT NULL AND ST_Intersects(geom, cg.pt) LIMIT 1) co ON true
       LEFT JOIN wilayas wi ON wi.code = co.wilaya_code`,
    [idx, lon, lat, cls, val, g.step, s.rayon_enjeux_km * 1000]) : [];

  const units = await availableUnits();
  // Pente moyenne (facteur « pente_deg » calculé sur la grille de modélisation à partir des rasters des wilayas)
  const slope = await one(
    `SELECT fg.grid, fg."values" FROM factor_grids fg JOIN risk_factors f ON f.id = fg.factor_id
      WHERE f.code = 'pente_deg' AND f.statut = 'calcule' ORDER BY fg.computed_at DESC LIMIT 1`);
  const slopeAt = (lon: number, lat: number): number | null => {
    if (!slope) return null;
    const sg = slope.grid as GridDef;
    const c = Math.floor((lon - sg.west) / sg.step), r = sg.nrows - 1 - Math.floor((lat - sg.south) / sg.step);
    if (r < 0 || c < 0 || r >= sg.nrows || c >= sg.ncols) return null;
    const v = slope.values[r * sg.ncols + c];
    return v == null ? null : Number(v);
  };
  // Cellules hors de toute commune (mer, pays voisins) écartées dès que les limites communales sont chargées
  const communesLoaded = !!(await one(`SELECT 1 FROM communes WHERE geom IS NOT NULL LIMIT 1`));
  const cells: PriorityCell[] = [];
  for (const r of rows) {
    if (communesLoaded && !r.commune_id) continue;
    if (opts.foretSeulement && !r.massif) continue;
    if (opts.wilaya && Number(r.wilaya_code) !== opts.wilaya) continue;
    if (opts.wilayas && !opts.wilayas.includes(Number(r.wilaya_code))) continue; // territoire de l'utilisateur
    let best: PriorityCell['moyen'] = null;
    for (const u of units) {
      if (!FIGHTING.has(u.type)) continue;
      const km = haversineM({ lon: r.lon, lat: r.lat }, { lon: u.lon, lat: u.lat }) / 1000;
      const d = etaMin(km, u.type, u.vitesse, s);
      if (!best || d < best.delai_min) best = { code: u.code, nom: u.nom, type: u.type, km: Math.round(km * 10) / 10, delai_min: Math.round(d) };
    }
    const ids: number[] = r.enjeux_ids ?? [];
    const surveille = r.vu_vigie || r.vu_camera;
    const f: Record<string, number> = {
      classe: s.poids_classe[String(r.cls)] ?? r.cls - 2,
      enjeux: 1 + s.poids_enjeu * ids.length,
      foret: r.massif ? 1 : s.facteur_hors_foret,
      surveillance: surveille ? 1 : s.facteur_non_surveille,
      delai: !best || best.delai_min > s.delai_cible_min ? s.facteur_delai_depasse : 1,
    };
    const pente = slopeAt(r.lon, r.lat);
    if (pente !== null) f.pente = Math.round((1 + s.poids_pente * Math.min(1, pente / 30)) * 100) / 100;
    const score = Object.values(f).reduce((a, b) => a * b, 1);
    cells.push({
      idx: r.idx, lon: r.lon, lat: r.lat, valeur: Math.round(r.val * 1000) / 1000, classe: r.cls, classe_label: RISK_CLASS_LABELS[r.cls],
      enjeux: ids.length, enjeux_ids: ids, categories: r.categories, massif: r.massif, vu_vigie: r.vu_vigie, vu_camera: r.vu_camera, surveille,
      eau_m: r.eau_m === null ? null : Number(r.eau_m), eau_nom: r.eau_nom, moyen: best,
      commune: r.commune, commune_id: r.commune_id, wilaya_code: r.wilaya_code, wilaya: r.wilaya,
      score: Math.round(score * 100) / 100, facteurs: f, pente_deg: pente === null ? null : Math.round(pente * 10) / 10,
    });
  }
  cells.sort((a, b) => b.score - a.score);
  return { ref, settings: s, minClass, truncated, cells, grid: g, foretSeulement: !!opts.foretSeulement,
    pente: slope ? 'pente moyenne des rasters fournis par les wilayas (facteur « Pente »)' : 'pente non disponible : aucun facteur « Pente » calculé (rasters de relief à importer par les wilayas)' };
}

export async function availableUnits() {
  return (await query(
    `SELECT id, code, nom, type, statut, COALESCE(vitesse_kmh, 0)::float8 vitesse, ST_X(position_geom) lon, ST_Y(position_geom) lat,
            ST_X(base_geom) base_lon, ST_Y(base_geom) base_lat, wilaya_code, is_demo
       FROM intervention_units WHERE statut IN ('disponible', 'prepositionne')`)).map((u) => ({ ...u, vitesse: u.vitesse || PREVENTION_DEFAULTS.vitesse_defaut_kmh[u.type] || 40 }));
}

/** Synthèse globale et classement par commune. */
export function summarize(cells: PriorityCell[], s: PreventionSettings) {
  const total = cells.reduce((a, c) => a + c.score, 0);
  const enjeux = new Set<number>();
  cells.forEach((c) => c.enjeux_ids.forEach((i) => enjeux.add(i)));
  const pct = (n: number) => (cells.length ? Math.round((100 * n) / cells.length) : 0);
  const byCommune = new Map<string, any>();
  for (const c of cells) {
    const key = c.commune_id ? String(c.commune_id) : `hors:${c.wilaya ?? '?'}`;
    const z = byCommune.get(key) ?? { commune: c.commune ?? '(hors limites communales chargées)', wilaya: c.wilaya, wilaya_code: c.wilaya_code,
      cellules: 0, score: 0, classe_max: 0, non_surveillees: 0, delai_depasse: 0, enjeux: new Set<number>(), massifs: new Set<string>(), lon: 0, lat: 0, delai_max: 0 };
    z.cellules++; z.score += c.score; z.classe_max = Math.max(z.classe_max, c.classe);
    if (!c.surveille) z.non_surveillees++;
    if (!c.moyen || c.moyen.delai_min > s.delai_cible_min) z.delai_depasse++;
    z.delai_max = Math.max(z.delai_max, c.moyen?.delai_min ?? 999);
    c.enjeux_ids.forEach((i) => z.enjeux.add(i));
    if (c.massif) z.massifs.add(c.massif);
    z.lon += c.lon; z.lat += c.lat;
    byCommune.set(key, z);
  }
  const communes = [...byCommune.values()].map((z) => ({
    commune: z.commune, wilaya: z.wilaya, wilaya_code: z.wilaya_code, cellules: z.cellules, surface_km2: Math.round(z.cellules * 25),
    score: Math.round(z.score * 10) / 10, classe_max: RISK_CLASS_LABELS[z.classe_max], enjeux: z.enjeux.size, massifs: [...z.massifs].slice(0, 3),
    non_surveillees: z.non_surveillees, delai_depasse: z.delai_depasse, delai_max_min: z.delai_max >= 999 ? null : z.delai_max,
    lon: z.lon / z.cellules, lat: z.lat / z.cellules,
  })).sort((a, b) => b.score - a.score);
  return {
    cellules: cells.length, surface_km2_approx: cells.length * 25, score_total: Math.round(total * 10) / 10,
    tres_eleve: cells.filter((c) => c.classe >= 4).length,
    surveillees_pct: pct(cells.filter((c) => c.surveille).length),
    en_foret_pct: pct(cells.filter((c) => c.massif).length),
    delai_respecte_pct: pct(cells.filter((c) => c.moyen && c.moyen.delai_min <= s.delai_cible_min).length),
    eau_a_moins_5km_pct: pct(cells.filter((c) => c.eau_m !== null && c.eau_m <= 5000).length),
    enjeux_exposes: enjeux.size,
    communes,
  };
}

/** Cellules en GeoJSON (carrés de la grille) pour la carte. */
export function cellsGeoJSON(cells: PriorityCell[], g: GridDef = NATIONAL_GRID, s?: PreventionSettings) {
  const h = g.step / 2;
  return {
    type: 'FeatureCollection',
    features: cells.map((c) => ({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [[[c.lon - h, c.lat - h], [c.lon + h, c.lat - h], [c.lon + h, c.lat + h], [c.lon - h, c.lat + h], [c.lon - h, c.lat - h]]] },
      properties: {
        classe: c.classe_label, classe_idx: c.classe, score: c.score, enjeux: c.enjeux, categories: c.categories, massif: c.massif,
        surveillance: c.surveille ? [c.vu_vigie && 'vigie', c.vu_camera && 'caméra'].filter(Boolean).join(' + ') : 'aucune',
        surveille: c.surveille, eau: c.eau_m === null ? null : `${(c.eau_m / 1000).toFixed(1)} km (${c.eau_nom})`,
        moyen_le_plus_rapide: c.moyen ? `${c.moyen.code} – ${c.moyen.delai_min} min (${c.moyen.km} km)` : 'aucun moyen disponible',
        delai_depasse: !c.moyen || (s ? c.moyen.delai_min > s.delai_cible_min : false), commune: c.commune, wilaya: c.wilaya,
        pente: c.pente_deg === null ? null : `${c.pente_deg}°`,
      },
    })),
  };
}
