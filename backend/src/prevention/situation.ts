/**
 * Situation d'un incendie en cours : aléa, risque de propagation (simulations = PRÉVISIONS), enjeux menacés,
 * ressources en eau, moyens engagés et disponibles, consignes à la population.
 * Toutes les valeurs indiquent leur origine ; ce qui manque est signalé, jamais inventé.
 */
import { NATIONAL_GRID, RISK_CLASS_LABELS, cellAt, classIndex, haversineM } from '@fdz/shared';
import { one, query } from '../database/pool';
import { perimeterEvolution } from '../modules/fires.routes';
import { FIGHTING, UNIT_TYPE_LABELS, dstr, etaMin, preventionSettings } from './analysis';

const ZONE = `COALESCE((SELECT geom FROM fire_perimeters WHERE fire_id = f.id ORDER BY observed_at DESC LIMIT 1), f.ignition_geom)`;

/** Valeur et classe d'une carte nationale au point donné. */
async function mapValueAt(kind: string, lon: number, lat: number) {
  const m = await one(`SELECT id, valid_date, grid, values, classes, is_demo FROM risk_maps WHERE kind = $1 ORDER BY valid_date DESC, created_at DESC LIMIT 1`, [kind]);
  if (!m) return null;
  const rc = cellAt(m.grid ?? NATIONAL_GRID, lon, lat);
  const v = rc ? m.values[rc.row * m.grid.ncols + rc.col] : null;
  if (v === null || v === undefined) return { carte: m.id, date: dstr(m.valid_date), valeur: null, classe: 'hors grille' };
  return { carte: m.id, date: dstr(m.valid_date), valeur: Math.round(v * 1000) / 1000, classe: RISK_CLASS_LABELS[classIndex(v, m.classes.breaks)], demo: m.is_demo };
}

export async function fireSituation(fireId: string, scope: number[] | null = null) {
  const f = await one(
    `SELECT f.id, f.code, f.status, f.first_detected_at, f.estimated_ignition_at, f.controlled_at, f.wilaya_code, w.nom_fr wilaya, f.commune, f.localite,
            f.vegetation_type, f.is_demo, f.alert_id, a.code alert_code, a.priority_level, a.priority_score,
            ST_X(f.ignition_geom) lon, ST_Y(f.ignition_geom) lat
       FROM fires f LEFT JOIN wilayas w ON w.code = f.wilaya_code LEFT JOIN alerts a ON a.id = f.alert_id WHERE f.id = $1`, [fireId]);
  if (!f) return null;
  const s = await preventionSettings();
  const warnings: string[] = [];
  const evo = await perimeterEvolution(fireId);
  const last = evo.length ? evo[evo.length - 1] : null;
  if (!last) warnings.push('Aucun périmètre observé : la situation est calculée autour du point d\'éclosion.');

  // ---------------- Aléa ----------------
  const meteo = await one(
    `SELECT s.code station, s.nom, s.is_demo, round((ST_Distance(s.geom::geography, f.ignition_geom::geography) / 1000)::numeric, 1)::float8 distance_km,
            o.observed_at, o.temperature_c, o.humidity_pct, o.wind_speed_kmh, o.wind_dir_deg, o.gust_kmh
       FROM fires f, weather_stations s
       JOIN LATERAL (SELECT * FROM weather_observations WHERE station_id = s.id AND observed_at > now() - interval '6 hours' ORDER BY observed_at DESC LIMIT 1) o ON true
      WHERE f.id = $1 AND ST_DWithin(s.geom::geography, f.ignition_geom::geography, 40000)
      ORDER BY s.geom <-> f.ignition_geom LIMIT 1`, [fireId]);
  if (!meteo) warnings.push('Aucune observation météo de moins de 6 h à moins de 40 km : vent et humidité inconnus.');
  const fwi = await one(
    `SELECT s.code station, d.day::text AS day, round(d.fwi, 1)::float8 fwi, round(d.isi, 1)::float8 isi, round(d.bui, 1)::float8 bui, round(d.ffmc, 1)::float8 ffmc, d.startup, round((ST_Distance(s.geom::geography, f.ignition_geom::geography) / 1000)::numeric, 1)::float8 distance_km
       FROM fires f, fwi_daily d JOIN weather_stations s ON s.id = d.station_id
      WHERE f.id = $1 AND d.day >= current_date - 1 AND ST_DWithin(s.geom::geography, f.ignition_geom::geography, 60000)
      ORDER BY s.geom <-> f.ignition_geom, d.day DESC LIMIT 1`, [fireId]);
  const massif = await one(
    `SELECT m.nom, m.essence_dominante, m.formation, m.modele_combustible, m.recouvrement_pct, m.is_demo,
            round((ST_Distance(m.geom::geography, f.ignition_geom::geography))::numeric)::float8 distance_m
       FROM fires f, forest_massifs m WHERE f.id = $1 AND ST_DWithin(m.geom::geography, f.ignition_geom::geography, 5000)
      ORDER BY m.geom <-> f.ignition_geom LIMIT 1`, [fireId]);
  const alea = {
    meteo, fwi,
    danger: await mapValueAt('danger', f.lon, f.lat),
    risque: await mapValueAt('risque', f.lon, f.lat),
    vegetation: { declaree: f.vegetation_type, massif },
  };

  // ---------------- Propagation (prévisions) ----------------
  const sim = await one(
    `SELECT id, model_id, created_at, start_time, horizons_min, warnings, jsonb_array_length(COALESCE(assumptions, '[]'::jsonb)) nb_hypotheses
       FROM simulations WHERE fire_id = $1 AND status = 'terminee' ORDER BY created_at DESC LIMIT 1`, [fireId]);
  let propagation: any = { simulation: null, horizons: [], note: 'Aucune simulation terminée : lancer une simulation depuis la fiche de l\'incendie.' };
  if (sim) {
    const hz = await query(
      `SELECT horizon_min, min(valid_at) valid_at,
              round(max(area_ha) FILTER (WHERE kind = 'prevu')::numeric, 1)::float8 prevu_ha,
              round(max(area_ha) FILTER (WHERE kind = 'enveloppe')::numeric, 1)::float8 enveloppe_max_ha
         FROM simulated_perimeters WHERE simulation_id = $1 GROUP BY horizon_min ORDER BY horizon_min`, [sim.id]);
    const reach = await query(
      `SELECT sp.horizon_min, round(max(ST_Length(ST_LongestLine(f.ignition_geom, sp.geom)::geography))::numeric)::float8 portee_approx_m
         FROM simulated_perimeters sp, fires f WHERE sp.simulation_id = $1 AND f.id = $2 AND sp.kind = 'prevu' GROUP BY sp.horizon_min`, [sim.id, fireId]);
    const age = (Date.now() - new Date(sim.created_at).getTime()) / 60000;
    if (age > 120) warnings.push(`Dernière simulation vieille de ${Math.round(age / 60)} h : la relancer avec la météo actuelle.`);
    propagation = {
      simulation: { id: sim.id, modele: sim.model_id, calculee_le: sim.created_at, depart: sim.start_time, hypotheses: Number(sim.nb_hypotheses), avertissements: sim.warnings ?? [] },
      horizons: hz.map((h) => ({ horizon_min: h.horizon_min, valide_a: h.valid_at, prevu_ha: h.prevu_ha, enveloppe_max_ha: h.enveloppe_max_ha,
        portee_max_m: reach.find((r) => r.horizon_min === h.horizon_min)?.portee_approx_m ?? null })),
      note: 'PRÉVISIONS du modèle : ne représentent pas des surfaces brûlées.',
    };
  }

  // ---------------- Enjeux ----------------
  const enjeux = await query(
    `WITH f AS (SELECT id, ignition_geom, ${ZONE} AS zone FROM fires f WHERE id = $1),
     sp AS (SELECT horizon_min, valid_at, kind, probability, geom FROM simulated_perimeters WHERE simulation_id = $2)
     SELECT s.id, s.nom, s.categorie, s.is_demo, ST_X(ST_PointOnSurface(s.geom)) lon, ST_Y(ST_PointOnSurface(s.geom)) lat,
            round(ST_Distance(s.geom::geography, f.zone::geography))::float8 distance_m,
            ST_Intersects(s.geom, f.zone) AND GeometryType(f.zone) <> 'POINT' AS dans_perimetre,
            (SELECT min(horizon_min) FROM sp WHERE sp.kind = 'prevu' AND ST_Intersects(sp.geom, s.geom)) atteint_prevu_min,
            (SELECT min(horizon_min) FROM sp WHERE sp.kind = 'enveloppe' AND ST_Intersects(sp.geom, s.geom)) atteint_enveloppe_min,
            round(degrees(ST_Azimuth(f.ignition_geom, ST_PointOnSurface(s.geom)))::numeric)::float8 direction_deg
       FROM f, sensitive_sites s WHERE ST_DWithin(s.geom::geography, f.zone::geography, 10000)
      ORDER BY distance_m`, [fireId, sim?.id ?? null]);
  const levelOf = (e: any) => e.dans_perimetre ? 0 : e.atteint_prevu_min !== null ? 1 : e.atteint_enveloppe_min !== null ? 2 : e.distance_m <= 2000 ? 3 : 4;
  const LEVELS = ['dans le périmètre observé', 'atteint par la prévision', 'atteinte possible (enveloppe)', 'exposé (< 2 km)', 'à surveiller (< 10 km)'];
  const enjeuxOut = enjeux.map((e) => ({ ...e, niveau: levelOf(e), niveau_label: LEVELS[levelOf(e)],
    delai_min: e.atteint_prevu_min ?? e.atteint_enveloppe_min ?? null })).sort((a, b) => a.niveau - b.niveau || a.distance_m - b.distance_m);

  const pointsMenaces = sim ? await query(
    `SELECT ap.nom, ap.type, min(sp.horizon_min) horizon_min FROM assembly_points ap
       JOIN simulated_perimeters sp ON sp.simulation_id = $1 AND ST_DWithin(sp.geom::geography, ap.geom::geography, 500)
      GROUP BY ap.id, ap.nom, ap.type ORDER BY 3`, [sim.id]) : [];
  if (pointsMenaces.length) warnings.push(`${pointsMenaces.length} point(s) de rassemblement à moins de 500 m d'un périmètre simulé : vérifier les consignes d'évacuation.`);
  const foret = sim ? await one(
    `WITH env AS (SELECT ST_Union(geom) g, max(horizon_min) h FROM simulated_perimeters WHERE simulation_id = $1 AND kind = 'prevu'
                 AND horizon_min = (SELECT max(horizon_min) FROM simulated_perimeters WHERE simulation_id = $1))
     SELECT round((sum(ST_Area(ST_Intersection(m.geom, env.g)::geography)) / 10000)::numeric, 1)::float8 ha, string_agg(DISTINCT m.nom, ', ') massifs,
            max(env.h) horizon_min
       FROM env, forest_massifs m WHERE ST_Intersects(m.geom, env.g)`, [sim.id]) : null;
  const communes = await query(
    `WITH f AS (SELECT ${ZONE} AS zone, ignition_geom FROM fires f WHERE id = $1)
     SELECT DISTINCT c.nom_fr, c.wilaya_code FROM f, communes c
      WHERE c.geom IS NOT NULL AND (ST_Intersects(c.geom, f.zone) OR ST_Intersects(c.geom, COALESCE(
        (SELECT ST_Union(geom) FROM simulated_perimeters WHERE simulation_id = $2), f.zone)))`, [fireId, sim?.id ?? null]);

  // ---------------- Eau, moyens, consignes, missions ----------------
  const eau = await query(
    `SELECT w.nom, w.type, w.capacite_m3, w.is_demo, ST_X(w.geom) lon, ST_Y(w.geom) lat,
            round(ST_Distance(w.geom::geography, f.ignition_geom::geography))::float8 distance_m
       FROM fires f, water_points w WHERE f.id = $1 AND ST_DWithin(w.geom::geography, f.ignition_geom::geography, 15000)
      ORDER BY distance_m LIMIT 10`, [fireId]);
  if (!eau.length) warnings.push('Aucun point d\'eau référencé à moins de 15 km.');
  const engages = await query(
    `SELECT e.id engagement_id, e.engaged_at, e.mission, u.id, u.code, u.nom, u.type, u.organisme, u.effectif, u.capacite_eau_l, u.is_demo,
            ST_X(u.position_geom) lon, ST_Y(u.position_geom) lat
       FROM fire_engagements e JOIN intervention_units u ON u.id = e.unit_id WHERE e.fire_id = $1 AND e.released_at IS NULL ORDER BY e.engaged_at`, [fireId]);
  const dispo = await query(
    `SELECT id, code, nom, type, organisme, statut, effectif, capacite_eau_l, COALESCE(vitesse_kmh, 50)::float8 vitesse, is_demo,
            ST_X(position_geom) lon, ST_Y(position_geom) lat
       FROM intervention_units WHERE statut IN ('disponible', 'prepositionne') AND ($1::int[] IS NULL OR wilaya_code = ANY($1))`, [scope]);
  const proches = dispo.filter((u) => FIGHTING.has(u.type)).map((u) => {
    const km = haversineM({ lon: f.lon, lat: f.lat }, u) / 1000;
    return { ...u, type_label: UNIT_TYPE_LABELS[u.type], distance_km: Math.round(km * 10) / 10, delai_min: Math.round(etaMin(km, u.type, u.vitesse, s)) };
  }).sort((a, b) => a.delai_min - b.delai_min).slice(0, 8);
  const consignes = await query(
    `SELECT id, reference, status, instruction, title, approved_at FROM safety_orders WHERE fire_id = $1 AND status IN ('attente_validation', 'publiee') ORDER BY created_at DESC`, [fireId]);
  const missions = await query(
    `SELECT m.id, m.kind, m.resource_type, m.resource_id, d.code drone_code, m.status, m.result, m.proposal, m.proposed_at, m.validated_at,
            m.started_at, m.closed_at, m.executor_status, m.executor_updated_at
       FROM verification_missions m LEFT JOIN drones d ON m.resource_type = 'drone' AND d.id::text = m.resource_id
      WHERE m.fire_id = $1 OR ($2::uuid IS NOT NULL AND m.alert_id = $2) ORDER BY m.proposed_at DESC LIMIT 10`, [fireId, f.alert_id]);

  const n = (k: number) => enjeuxOut.filter((e) => e.niveau === k).length;
  return {
    incendie: { ...f, duree_h: Math.round((Date.now() - new Date(f.first_detected_at).getTime()) / 360000) / 10 },
    perimetre: last ? { observe_le: last.observed_at, source: last.source, surface_ha: Number(last.area_ha), expansion_ha_h: last.expansion_ha_h, direction_deg: last.direction_deg, nombre: evo.length } : null,
    alea, propagation,
    enjeux: { liste: enjeuxOut, dans_perimetre: n(0), atteints_prevision: n(1), atteinte_possible: n(2), exposes: n(3), a_surveiller: n(4),
      points_rassemblement_menaces: pointsMenaces, foret_menacee: foret, communes: communes.map((c) => c.nom_fr) },
    eau, moyens: { engages, disponibles_proches: proches, delai_cible_min: s.delai_cible_min },
    consignes, missions, avertissements: warnings,
  };
}

/** Synthèse de tous les incendies en cours (actifs ou maîtrisés non éteints). */
export async function activeFires() {
  return query(
    `SELECT f.id, f.code, f.status, f.first_detected_at, f.wilaya_code, w.nom_fr wilaya, f.commune, f.is_demo, ST_X(f.ignition_geom) lon, ST_Y(f.ignition_geom) lat,
            a.priority_level, a.code alert_code,
            p.area_ha::float8 surface_ha, p.observed_at perimetre_le,
            sim.id simulation_id, sim.created_at simulation_le, sim.max_h horizon_max_min, sim.prevu_ha,
            (SELECT count(*)::int FROM fire_engagements e WHERE e.fire_id = f.id AND e.released_at IS NULL) moyens_engages,
            (SELECT count(*)::int FROM sensitive_sites s WHERE ST_DWithin(s.geom::geography, COALESCE(p.geom, f.ignition_geom)::geography, 2000)
                OR (sim.id IS NOT NULL AND EXISTS (SELECT 1 FROM simulated_perimeters sp WHERE sp.simulation_id = sim.id AND ST_Intersects(sp.geom, s.geom)))) enjeux_menaces
       FROM fires f
       LEFT JOIN wilayas w ON w.code = f.wilaya_code
       LEFT JOIN alerts a ON a.id = f.alert_id
       LEFT JOIN LATERAL (SELECT geom, round(area_ha::numeric, 1) area_ha, observed_at FROM fire_perimeters WHERE fire_id = f.id ORDER BY observed_at DESC LIMIT 1) p ON true
       LEFT JOIN LATERAL (SELECT s.id, s.created_at, (SELECT max(horizon_min) FROM simulated_perimeters WHERE simulation_id = s.id) max_h,
                                 (SELECT round(max(area_ha)::numeric, 1)::float8 FROM simulated_perimeters WHERE simulation_id = s.id AND kind = 'prevu') prevu_ha
                            FROM simulations s WHERE s.fire_id = f.id AND s.status = 'terminee' ORDER BY s.created_at DESC LIMIT 1) sim ON true
      WHERE f.status IN ('actif', 'maitrise') AND NOT f.is_historical
      ORDER BY (f.status = 'actif') DESC, f.first_detected_at DESC`);
}
