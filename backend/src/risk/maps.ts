/**
 * Production des cartes nationales :
 *  - danger météorologique : FWI journalier par station → interpolation IDW sur la grille nationale ;
 *  - susceptibilité : modèle ML (service Python), cf. risk.routes ;
 *  - risque : combinaison susceptibilité × danger × exposition (indice relatif documenté).
 */
import { cellCenter, classIndex, haversineM, inNationalMask, NATIONAL_GRID, RISK_CLASS_LABELS, type GridDef } from '@fdz/shared';
import { one, query, type Db, pool } from '../database/pool';
import { FWI_BREAKS, FWI_STARTUP, fwiDay } from './fwi';

/** Date SQL (objet Date à minuit local) → AAAA-MM-JJ. */
export const isoDay = (d: any) => (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10) : String(d).slice(0, 10));

export const NOON_UTC_HOUR = 11; // 12 h heure locale (UTC+1)

/** Calcule (ou recalcule) le FWI d'une station pour une journée, à partir des codes de la veille. */
export async function computeFwiForDay(day: string, db: Db = pool) {
  const stations = await query(`SELECT id, code, is_demo FROM weather_stations WHERE status <> 'hors_service'`, [], db);
  const month = Number(day.slice(5, 7));
  const out = { jour: day, calculees: 0, sans_observation: [] as string[], demarrage: 0 };
  for (const s of stations) {
    const noon = `${day}T${String(NOON_UTC_HOUR).padStart(2, '0')}:00:00Z`;
    const obs = await one(
      `SELECT observed_at, temperature_c, humidity_pct, wind_speed_kmh FROM weather_observations
        WHERE station_id = $1 AND quality_flag <> 'rejete' AND temperature_c IS NOT NULL AND humidity_pct IS NOT NULL AND wind_speed_kmh IS NOT NULL
          AND observed_at BETWEEN $2::timestamptz - interval '3 hours' AND $2::timestamptz + interval '3 hours'
        ORDER BY abs(extract(epoch FROM observed_at - $2::timestamptz)) LIMIT 1`, [s.id, noon], db);
    if (!obs) { out.sans_observation.push(s.code); continue; }
    const rain = await one(
      `SELECT COALESCE(SUM(precip_mm),0) AS r, COUNT(precip_mm) AS n FROM weather_observations
        WHERE station_id = $1 AND quality_flag <> 'rejete' AND observed_at > $2::timestamptz - interval '24 hours' AND observed_at <= $2::timestamptz`, [s.id, noon], db);
    const prev = await one(`SELECT ffmc, dmc, dc FROM fwi_daily WHERE station_id = $1 AND day = $2::date - 1`, [s.id, day], db);
    const r = fwiDay({ temp: obs.temperature_c, rh: obs.humidity_pct, wind: obs.wind_speed_kmh, rain: rain!.r, month }, prev ?? FWI_STARTUP);
    if (!prev) out.demarrage++;
    await query(
      `INSERT INTO fwi_daily (station_id, day, temp_c, rh_pct, wind_kmh, rain_24h_mm, ffmc, dmc, dc, isi, bui, fwi, startup, obs_time, inputs, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (station_id, day) DO UPDATE SET temp_c=EXCLUDED.temp_c, rh_pct=EXCLUDED.rh_pct, wind_kmh=EXCLUDED.wind_kmh,
         rain_24h_mm=EXCLUDED.rain_24h_mm, ffmc=EXCLUDED.ffmc, dmc=EXCLUDED.dmc, dc=EXCLUDED.dc, isi=EXCLUDED.isi, bui=EXCLUDED.bui,
         fwi=EXCLUDED.fwi, startup=EXCLUDED.startup, obs_time=EXCLUDED.obs_time, inputs=EXCLUDED.inputs, computed_at=now()`,
      [s.id, day, obs.temperature_c, obs.humidity_pct, obs.wind_speed_kmh, rain!.r, r.ffmc, r.dmc, r.dc, r.isi, r.bui, r.fwi, !prev, obs.observed_at,
       JSON.stringify({ heures_pluie: rain!.n, codes_veille: prev ?? 'démarrage (85/6/15)',
         ...(Number(rain!.n) === 0 ? { pluie: 'inconnue : aucune mesure de pluie sur les 24 h, comptée 0 (FWI possiblement surestimé)' } : {}) }), s.is_demo], db);
    out.calculees++;
  }
  return out;
}

/** Calcule les jours manquants (ordre chronologique, nécessaire au calcul des codes). */
export async function computeFwiRange(days: number, until = new Date()) {
  const reports = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(until.getTime() - i * 86400_000).toISOString().slice(0, 10);
    reports.push(await computeFwiForDay(d));
  }
  return reports;
}

export function emptyGrid(): (number | null)[] {
  return new Array(NATIONAL_GRID.ncols * NATIONAL_GRID.nrows).fill(null);
}

export function forEachMaskedCell(fn: (idx: number, lon: number, lat: number) => void, g: GridDef = NATIONAL_GRID) {
  for (let r = 0; r < g.nrows; r++) for (let c = 0; c < g.ncols; c++) {
    const { lon, lat } = cellCenter(g, r, c);
    if (inNationalMask(lon, lat)) fn(r * g.ncols + c, lon, lat);
  }
}

/** Interpolation inverse de la distance (puissance 2, stations ≤ 150 km) d'une valeur par station sur la grille nationale. */
export function idwGrid(st: { lon: number; lat: number; fwi: number }[], rmax = 150_000) {
  const values = emptyGrid();
  forEachMaskedCell((idx, lon, lat) => {
    let sw = 0, sv = 0;
    for (const s of st) {
      const d = Math.max(1000, haversineM({ lon, lat }, { lon: s.lon, lat: s.lat }));
      if (d > rmax) continue;
      const w = 1 / (d * d);
      sw += w; sv += w * Number(s.fwi);
    }
    values[idx] = sw > 0 ? Math.round((sv / sw) * 100) / 100 : null;
  });
  return values;
}

/** Carte de danger : interpolation IDW (puissance 2, stations ≤ 150 km) du FWI du jour. */
export async function generateDangerMap(day: string, userId: string | null) {
  const st = await query(
    `SELECT s.code, ST_X(s.geom) lon, ST_Y(s.geom) lat, f.fwi, f.ffmc, f.startup, f.is_demo, (f.inputs->>'heures_pluie')::int = 0 pluie_inconnue
       FROM fwi_daily f JOIN weather_stations s ON s.id = f.station_id WHERE f.day = $1`, [day]);
  if (st.length < 3) throw new Error(`FWI disponible pour ${st.length} station(s) le ${day} : au moins 3 sont nécessaires (calculer le FWI d'abord).`);
  const values = idwGrid(st);
  const isDemo = st.every((s) => s.is_demo);
  const r = await one(
    `INSERT INTO risk_maps (kind, valid_date, valid_from, valid_to, grid, "values", classes, metadata, created_by, is_demo)
     VALUES ('danger', $1, $1::date + time '12:00', $1::date + interval '1 day' + time '12:00', $2, $3, $4, $5, $6, $7) RETURNING id`,
    [day, NATIONAL_GRID, values, {
      breaks: FWI_BREAKS, labels: RISK_CLASS_LABELS, method: 'seuils fixes FWI (EFFIS, Europe)', calibrated: false, unit: 'FWI',
    }, {
      titre: `Danger météorologique d'incendie (FWI) – ${day}`,
      methode: 'FWI canadien (Van Wagner 1987) par station à 12 h locale, interpolation inverse de la distance (puissance 2, rayon 150 km)',
      resolution: `${NATIONAL_GRID.step}° (~5 km)`,
      stations: st.map((s) => ({ code: s.code, fwi: Math.round(s.fwi * 10) / 10, demarrage: s.startup, ...(s.pluie_inconnue ? { pluie_inconnue: true } : {}) })),
      limites: [
        'Seuils de classes européens (EFFIS) non calibrés pour l\'Algérie.',
        'Interpolation sans prise en compte du relief ; densité de stations faible hors du Tell.',
        st.some((s) => s.startup) ? 'Certaines stations utilisent des codes de démarrage (pas d\'historique la veille) : DMC et DC sous-estimés.' : null,
        st.some((s) => s.pluie_inconnue) ? `Pluie des 24 h inconnue pour ${st.filter((s) => s.pluie_inconnue).map((s) => s.code).join(', ')} : comptée 0, FWI possiblement surestimé.` : null,
        'Masque terre/mer approximatif (limites officielles non importées).',
        isDemo ? 'Calculé à partir de données météo SYNTHÉTIQUES de démonstration.' : null,
      ].filter(Boolean),
    }, userId, isDemo]);
  return r!.id as number;
}

/** Carte de risque : indice relatif = rang de susceptibilité × min(1, FWI/50) × (1 + 0,5 × exposition). */
export async function generateRiskMap(userId: string | null) {
  const danger = await one(`SELECT * FROM risk_maps WHERE kind = 'danger' ORDER BY valid_date DESC, id DESC LIMIT 1`);
  const sus = await one(`SELECT r.* FROM risk_maps r JOIN ml_models m ON m.id = r.model_id WHERE r.kind = 'susceptibilite' AND m.active ORDER BY r.id DESC LIMIT 1`);
  if (!danger || !sus) throw new Error('Une carte de danger ET une carte de susceptibilité (modèle actif) sont nécessaires.');
  // Rang (percentile) de susceptibilité
  const sv = (sus.values as (number | null)[]);
  const sorted = sv.filter((v): v is number => v !== null).sort((a, b) => a - b);
  const rank = (v: number) => { let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < v) lo = m + 1; else hi = m; } return lo / sorted.length; };
  // Exposition : nombre d'enjeux à moins de 5 km (normalisé)
  const sites = await query(`SELECT ST_X(ST_Centroid(geom)) lon, ST_Y(ST_Centroid(geom)) lat FROM sensitive_sites`);
  const exposure = emptyGrid();
  let maxE = 0;
  forEachMaskedCell((idx, lon, lat) => {
    const n = sites.filter((s) => Math.abs(s.lat - lat) < 0.06 && Math.abs(s.lon - lon) < 0.08 && haversineM({ lon, lat }, s) <= 5000).length;
    exposure[idx] = n; maxE = Math.max(maxE, n);
  });
  const values = emptyGrid();
  const dv = danger.values as (number | null)[];
  forEachMaskedCell((idx) => {
    const s = sv[idx], d = dv[idx];
    if (s === null || d === null) return;
    const e = maxE ? (exposure[idx] as number) / maxE : 0;
    values[idx] = Math.round(rank(s) * Math.min(1, d / 50) * (1 + 0.5 * e) * 1000) / 1000;
  });
  const r = await one(
    `INSERT INTO risk_maps (kind, valid_date, valid_from, valid_to, grid, "values", classes, metadata, model_id, inputs_ref, created_by, is_demo)
     VALUES ('risque', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [danger.valid_date, danger.valid_from, danger.valid_to, NATIONAL_GRID, values,
     { breaks: [0.05, 0.15, 0.3, 0.5], labels: RISK_CLASS_LABELS, method: 'seuils fixes sur l\'indice relatif', calibrated: false, unit: 'indice relatif 0–1,5' },
     {
       titre: `Risque d'incendie – ${isoDay(danger.valid_date)}`,
       methode: 'rang de susceptibilité (0–1) × min(1, FWI/50) × (1 + 0,5 × exposition normalisée [enjeux à moins de 5 km])',
       resolution: `${NATIONAL_GRID.step}°`,
       sources: { danger: danger.id, susceptibilite: sus.id, enjeux: sites.length },
       limites: ['Indice relatif provisoire : ce n\'est ni une probabilité ni une estimation de dommages.',
         'Exposition limitée aux enjeux recensés dans la base.', ...(danger.metadata.limites ?? []).slice(0, 2)],
     }, sus.model_id, { danger: danger.id, susceptibilite: sus.id }, userId, danger.is_demo || sus.is_demo]);
  return r!.id as number;
}

// ----------------- Statistiques zonales -----------------
function pointInRing(x: number, y: number, ring: number[][]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
export function pointInGeoJSON(x: number, y: number, g: any): boolean {
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  return polys.some((p: number[][][]) => pointInRing(x, y, p[0]) && !p.slice(1).some((h) => pointInRing(x, y, h)));
}

export async function zonalStats(mapId: number, level: 'wilaya' | 'massif' | 'commune') {
  const m = await one('SELECT * FROM risk_maps WHERE id = $1', [mapId]);
  if (!m) throw new Error('Carte introuvable');
  const g = m.grid as GridDef;
  const vals = m.values as (number | null)[];
  const breaks = m.classes.breaks as number[];
  let zones: { id: string; nom: string; geom?: any; lon?: number; lat?: number }[] = [];
  let approx = false;
  if (level === 'massif') {
    zones = (await query(`SELECT id::text, nom, ST_AsGeoJSON(geom)::json geom FROM forest_massifs`)).map((z) => z);
  } else if (level === 'commune') {
    zones = await query(`SELECT code AS id, nom_fr AS nom, ST_AsGeoJSON(geom)::json geom FROM communes WHERE geom IS NOT NULL`);
  } else {
    zones = await query(`SELECT code::text AS id, nom_fr AS nom, CASE WHEN geom IS NOT NULL THEN ST_AsGeoJSON(geom)::json END geom,
                                ST_X(chef_lieu) lon, ST_Y(chef_lieu) lat FROM wilayas`);
    approx = zones.every((z) => !z.geom);
  }
  const acc = new Map<string, { n: number; sum: number; max: number; high: number }>();
  forEachMaskedCell((idx, lon, lat) => {
    const v = vals[idx];
    if (v === null || v === undefined) return;
    let zid: string | null = null;
    if (approx) {
      let best = Infinity;
      for (const z of zones) { const d = (z.lon! - lon) ** 2 + (z.lat! - lat) ** 2; if (d < best) { best = d; zid = z.id; } }
    } else {
      for (const z of zones) if (z.geom && pointInGeoJSON(lon, lat, z.geom)) { zid = z.id; break; }
    }
    if (!zid) return;
    const a = acc.get(zid) ?? { n: 0, sum: 0, max: -Infinity, high: 0 };
    a.n++; a.sum += v; a.max = Math.max(a.max, v); if (classIndex(v, breaks) >= 3) a.high++;
    acc.set(zid, a);
  }, g);
  const rows = zones.filter((z) => acc.has(z.id)).map((z) => {
    const a = acc.get(z.id)!;
    const mean = a.sum / a.n;
    return { id: z.id, nom: z.nom, cellules: a.n, moyenne: Math.round(mean * 1000) / 1000, maximum: Math.round(a.max * 1000) / 1000,
      classe_moyenne: RISK_CLASS_LABELS[classIndex(mean, breaks)], part_eleve_ou_plus_pct: Math.round((100 * a.high) / a.n) };
  }).sort((x, y) => y.moyenne - x.moyenne);
  return { niveau: level, approximation: approx ? 'Limites de wilaya non importées : chaque cellule est rattachée au chef-lieu le plus proche' : null, zones: rows };
}
