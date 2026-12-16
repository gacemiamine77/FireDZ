/**
 * Couches cartographiques en GeoJSON (EPSG:4326), filtrables par emprise (?bbox=minx,miny,maxx,maxy),
 * période (?from=&to=) et wilaya (?wilaya=). Les couches lourdes (rasters de risque) seront servies
 * ultérieurement par GeoServer / tuiles.
 */
import { geomCond, isUuid, scopeOf, territoryParam, wilayaCond, decisionWilaya, assertVisible } from '../services/territory';
import { Router } from 'express';
import { ah, HttpError } from '../api/http';
import { query } from '../database/pool';
import { requirePerm } from '../middleware/auth';

export const layersRouter = Router();

interface LayerDef {
  table: string;
  geom: string;
  props: string;
  time?: string;
  wilaya?: string;
  extraWhere?: string;
  defaultHours?: number;
  simplify?: number;
  limit?: number;
  /** false : couche non filtrée par territoire (ex. espaces aériens réglementés, utiles au-delà des limites) */
  territorial?: boolean;
}

const LAYERS: Record<string, LayerDef> = {
  wilayas: { table: 'wilayas t', geom: 'COALESCE(t.geom, t.chef_lieu)', props: `'code', t.code, 'nom', t.nom_fr, 'nom_ar', t.nom_ar, 'limites', t.geom IS NOT NULL`, wilaya: 't.code', simplify: 0.002 },
  communes: { table: 'communes t LEFT JOIN wilayas w ON w.code = t.wilaya_code', geom: 't.geom', props: `'code', t.code, 'nom', t.nom_fr, 'wilaya', w.nom_fr, 'wilaya_code', t.wilaya_code, 'rattachement_approx', t.wilaya_is_approx, 'source', t.source`, wilaya: 't.wilaya_code', extraWhere: 't.geom IS NOT NULL', simplify: 0.0005 },
  forests: { table: 'forest_massifs t', geom: 't.geom', props: `'id', t.id, 'nom', t.nom, 'essence', t.essence_dominante, 'source', t.source, 'is_demo', t.is_demo`, wilaya: 't.wilaya_code', simplify: 0.0002 },
  stations: { table: 'weather_stations t', geom: 't.geom', props: `'id', t.id, 'code', t.code, 'nom', t.nom, 'type', t.type, 'organisme', t.organisme, 'status', t.status, 'last_seen_at', t.last_seen_at, 'is_demo', t.is_demo`, wilaya: 't.wilaya_code' },
  lookouts: { table: 'lookout_posts t', geom: 't.geom', props: `'id', t.id, 'code', t.code, 'nom', t.nom, 'status', t.status, 'visibility_radius_km', t.visibility_radius_km, 'is_demo', t.is_demo`, wilaya: 't.wilaya_code' },
  lookout_coverage: {
    table: 'lookout_posts t', geom: `COALESCE(t.viewshed, ST_Buffer(t.geom::geography, t.visibility_radius_km * 1000, 'quad_segs=16')::geometry)`,
    props: `'id', t.id, 'nom', t.nom, 'rayon_km', t.visibility_radius_km, 'calcule', t.viewshed IS NOT NULL,
            'methode', CASE WHEN t.viewshed IS NULL THEN 'rayon théorique (aucun MNT : relief non pris en compte)' ELSE 'champ de vision calculé sur MNT (ligne de visée, courbure terrestre et réfraction)' END,
            'surface_visible_km2', round(t.viewshed_area_km2::numeric, 1), 'calcule_le', t.viewshed_computed_at, 'is_demo', t.is_demo`,
    wilaya: 't.wilaya_code', extraWhere: `t.status = 'operationnel'`, simplify: 0.0002 },
  cameras: { table: 'cameras t', geom: 't.geom', props: `'id', t.id, 'code', t.code, 'nom', t.nom, 'camera_type', t.camera_type, 'azimuth_deg', t.azimuth_deg, 'fov_deg', t.fov_deg, 'range_km', t.range_km, 'status', t.status, 'is_demo', t.is_demo`, wilaya: 't.wilaya_code' },
  drones: { table: 'drones t', geom: 't.geom', props: `'id', t.id, 'code', t.code, 'modele', t.modele, 'status', t.status, 'battery_pct', t.battery_pct, 'has_thermal_cam', t.has_thermal_cam, 'max_range_km', t.max_range_km, 'altitude_m', t.altitude_m, 'derniere_telemetrie', t.last_telemetry_at, 'telemetrie_simulee', t.last_telemetry_simulated, 'is_demo', t.is_demo`, wilaya: 't.wilaya_code' },
  detections: { table: 'satellite_detections t', geom: 't.geom', props: `'id', t.id, 'source', COALESCE(t.source_name, t.source), 'sensor', t.sensor, 'satellite', t.satellite, 'observed_at', t.observed_at, 'published_at', t.published_at, 'received_at', t.received_at, 'confidence', t.confidence, 'fire_probability', t.fire_probability, 'frp_mw', t.frp_mw, 'pixel_count', t.pixel_count, 'in_forest', t.in_forest, 'forest_distance_m', round(t.forest_distance_m), 'decision', t.alert_decision, 'delay_publication_s', t.delay_publication_s, 'delay_reception_s', t.delay_reception_s, 'delay_processing_s', t.delay_processing_s, 'alert_id', t.alert_id, 'is_demo', t.is_demo`, time: 't.observed_at', defaultHours: 72, limit: 5000, extraWhere: "t.alert_decision IS DISTINCT FROM 'hors_algerie'" },
  assembly_points: { table: 'assembly_points t', geom: 't.geom', props: `'id', t.id, 'nom', t.nom, 'type', t.type, 'capacite', t.capacite, 'actif', t.actif, 'is_demo', t.is_demo`, wilaya: 't.wilaya_code' },
  safety_zones: { table: 'safety_orders t', geom: 't.zone', props: `'id', t.id, 'reference', t.reference, 'instruction', t.instruction, 'status', t.status, 'title', t.title, 'is_demo', t.is_demo`,
    extraWhere: `t.status IN ('publiee','attente_validation') AND (t.expires_at IS NULL OR t.expires_at > now())` },
  safety_routes: { table: 'safety_routes t JOIN safety_orders o ON o.id = t.order_id', geom: 't.geom', props: `'id', t.id, 'nom', t.nom, 'order_id', o.id, 'status', o.status, 'instruction', o.instruction`,
    extraWhere: `o.status IN ('publiee','attente_validation') AND (o.expires_at IS NULL OR o.expires_at > now())` },
  /** Emprises des pixels MTG regroupés (scènes géostationnaires), dernières heures. */
  detection_footprints: { table: 'satellite_detections t', geom: 't.footprint', props: `'id', t.id, 'source', t.source_name, 'observed_at', t.observed_at, 'pixel_count', t.pixel_count, 'decision', t.alert_decision, 'is_demo', t.is_demo`, time: 't.observed_at', defaultHours: 6, extraWhere: "t.footprint IS NOT NULL AND t.alert_decision IS DISTINCT FROM 'hors_algerie'", limit: 5000 },
  /** Signalements citoyens : point = OBSERVATEUR ; direction (flèche), ligne de visée et position estimée du feu en propriétés. */
  reports: { table: 'public_reports t', geom: 't.geom', props: `'reference', t.reference, 'smoke', t.smoke, 'flames', t.flames, 'observed_at', t.observed_at, 'trust_score', t.trust_score, 'alert_id', t.alert_id, 'is_demo', t.is_demo,
      'declare', concat_ws(' + ', CASE WHEN t.smoke THEN 'fumée' END, CASE WHEN t.flames THEN 'flammes' END), 'photo', t.photo_path IS NOT NULL,
      'bearing_deg', t.bearing_deg, 'direction', CASE WHEN t.bearing_deg IS NOT NULL THEN round(t.bearing_deg) || '° ' || (ARRAY['N','NE','E','SE','S','SO','O','NO'])[(round(t.bearing_deg / 45)::int % 8) + 1] || ' (' || COALESCE(t.bearing_method, '?') || CASE WHEN t.bearing_method = 'boussole' THEN ', précision ' || COALESCE(t.compass_accuracy, 'inconnue') ELSE '' END || ')' END,
      'distance_estimee', CASE WHEN t.distance_min_m IS NOT NULL THEN replace(round(t.distance_min_m / 1000.0, 1)::text, '.', ',') || ' à ' || replace(round(t.distance_max_m / 1000.0, 1)::text, '.', ',') || ' km' WHEN t.bearing_deg IS NOT NULL THEN 'non estimée' END,
      'position_feu', CASE WHEN t.estimated_geom IS NOT NULL THEN '±' || round(t.estimated_uncertainty_m) || ' m (' || CASE t.estimation_method WHEN 'triangulation' THEN 'triangulation avec ' || t.triangulated_with ELSE 'direction + distance' END || ')' END,
      'line_end', CASE WHEN t.sighting_line IS NOT NULL THEN json_build_array(ST_X(ST_EndPoint(t.sighting_line)), ST_Y(ST_EndPoint(t.sighting_line))) END,
      'est', CASE WHEN t.estimated_geom IS NOT NULL THEN json_build_array(ST_X(t.estimated_geom), ST_Y(t.estimated_geom)) END,
      'est_unc', t.estimated_uncertainty_m, 'est_method', t.estimation_method`, time: 't.observed_at', defaultHours: 72 },
  alerts: { table: 'alerts t', geom: 't.geom', props: `'id', t.id, 'code', t.code, 'status', t.status, 'priority_score', t.priority_score, 'priority_level', t.priority_level, 'observation_count', t.observation_count, 'last_observed_at', t.last_observed_at, 'uncertainty_m', t.location_uncertainty_m, 'is_demo', t.is_demo`, time: 't.last_observed_at', wilaya: 't.wilaya_code', defaultHours: 24 * 7 },
  ignitions: { table: 'fires t', geom: 't.ignition_geom', props: `'id', t.id, 'code', t.code, 'status', t.status, 'first_detected_at', t.first_detected_at, 'is_historical', t.is_historical, 'is_demo', t.is_demo`, time: 't.first_detected_at', wilaya: 't.wilaya_code' },
  perimeters: { table: 'fire_perimeters t JOIN fires f ON f.id = t.fire_id', geom: 't.geom', props: `'id', t.id, 'fire_id', t.fire_id, 'fire_code', f.code, 'observed_at', t.observed_at, 'source', t.source, 'area_ha', round(t.area_ha::numeric,1), 'is_final', t.is_final, 'kind', 'observe', 'is_demo', t.is_demo`, time: 't.observed_at', wilaya: 'f.wilaya_code' },
  sensitive: { table: 'sensitive_sites t', geom: 't.geom', props: `'nom', t.nom, 'categorie', t.categorie, 'is_demo', t.is_demo` },
  restricted: { territorial: false, table: 'restricted_airspace t', geom: 't.geom', props: `'nom', t.nom, 'motif', t.motif, 'plafond_m', t.plafond_m, 'is_demo', t.is_demo` },
  water: { table: 'water_points t', geom: 't.geom', props: `'nom', t.nom, 'type', t.type, 'capacite_m3', t.capacite_m3, 'is_demo', t.is_demo` },
  simulated: {
    table: `simulated_perimeters t JOIN simulations s ON s.id = t.simulation_id JOIN fires f ON f.id = s.fire_id`,
    geom: 't.geom',
    props: `'simulation_id', s.id, 'fire_code', f.code, 'model', s.model_id, 'horizon_min', t.horizon_min, 'valid_at', t.valid_at, 'kind', t.kind, 'probability', t.probability, 'area_ha', round(t.area_ha::numeric,1), 'is_demo', s.is_demo`,
    wilaya: 'f.wilaya_code',
    extraWhere: `s.id IN (SELECT DISTINCT ON (fire_id) id FROM simulations WHERE status = 'terminee' ORDER BY fire_id, created_at DESC) AND f.status = 'actif'`,
  },
  /** Trajectoires de drones : par mission, ou par drone et par jour hors mission (télémétrie libre). */
  tracks: {
    table: `(SELECT tr.mission_id, tr.drone_id, d.code AS drone, tr.jour, ST_MakeLine(tr.geom ORDER BY tr.ts) AS geom, max(tr.ts) AS last_ts,
                    count(*) AS points, bool_or(tr.source IN ('telemetrie','simulation')) AS temps_reel, bool_or(tr.source = 'simulation') AS simule
               FROM (SELECT *, CASE WHEN mission_id IS NULL THEN ts::date END AS jour FROM drone_tracks) tr LEFT JOIN drones d ON d.id = tr.drone_id
              GROUP BY tr.mission_id, tr.drone_id, d.code, tr.jour HAVING count(*) >= 2) t`,
    geom: 't.geom', props: `'mission_id', t.mission_id, 'drone', t.drone, 'derniere_position', t.last_ts, 'points', t.points, 'temps_reel', t.temps_reel, 'simule', t.simule`,
    time: 't.last_ts', defaultHours: 72,
  },
  /** Moyens de lutte (position actuelle : base, prépositionnement validé ou position déclarée sur un feu). */
  units: { table: 'intervention_units t LEFT JOIN fires f ON f.id = t.fire_id', geom: 't.position_geom',
    props: `'id', t.id, 'code', t.code, 'nom', t.nom, 'type', t.type, 'statut', t.statut, 'organisme', t.organisme, 'base', t.base_nom, 'incendie', f.code, 'effectif', t.effectif, 'capacite_eau_l', t.capacite_eau_l, 'is_demo', t.is_demo`,
    wilaya: 't.wilaya_code' },
  /** Plan de prépositionnement en vigueur : zones couvertes (délai cible) et zones de patrouille proposées. */
  deployment_zones: { table: 'deployment_items t JOIN deployment_plans p ON p.id = t.plan_id', geom: 't.zone',
    props: `'plan', p.reference, 'role', t.role, 'action', t.action, 'moyen', t.resource_code, 'libelle', t.resource_label, 'rayon_km', t.details->>'rayon_km', 'is_demo', p.is_demo`,
    extraWhere: `p.status = 'actif' AND t.zone IS NOT NULL AND (t.action <> 'maintenir_base' OR t.role = 'lutte')` },
  missions: { table: 'verification_missions t', geom: 'COALESCE(t.route, t.zone)', props: `'id', t.id, 'status', t.status, 'resource_type', t.resource_type, 'alert_id', t.alert_id`, extraWhere: `t.status IN ('proposee','validee','en_cours')` },
};

export const LAYER_NAMES = Object.keys(LAYERS);

/** Recherche par nom : communes, wilayas, massifs forestiers, enjeux, postes de vigie (sans accents ni casse). */
layersRouter.get(
  '/search',
  requirePerm('resources.read'),
  ah(async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (q.length < 2) return res.json([]);
    const pat = `%${q}%`;
    const sparams: unknown[] = [pat, q, `${q}%`];
    const sc = geomCond(await scopeOf(req), 'r.geom', sparams);
    const rows = await query(
      `WITH r AS (
         SELECT 'commune' AS type, nom_fr AS nom, (SELECT nom_fr FROM wilayas w WHERE w.code = c.wilaya_code) AS contexte, geom FROM communes c
          WHERE geom IS NOT NULL AND unaccent(lower(nom_fr)) LIKE unaccent(lower($1))
         UNION ALL
         SELECT 'wilaya', lpad(code::text,2,'0') || ' – ' || nom_fr, nom_ar, COALESCE(geom, chef_lieu) FROM wilayas
          WHERE unaccent(lower(nom_fr)) LIKE unaccent(lower($1)) OR nom_ar LIKE $1 OR code::text = $2
         UNION ALL
         SELECT 'massif', nom, essence_dominante, geom FROM forest_massifs WHERE unaccent(lower(nom)) LIKE unaccent(lower($1))
         UNION ALL
         SELECT 'enjeu', nom, categorie, geom FROM sensitive_sites WHERE unaccent(lower(nom)) LIKE unaccent(lower($1))
         UNION ALL
         SELECT 'vigie', nom, code, geom FROM lookout_posts WHERE unaccent(lower(nom)) LIKE unaccent(lower($1)) OR lower(code) = lower($2))
       SELECT type, nom, contexte, ST_X(ST_PointOnSurface(geom)) lon, ST_Y(ST_PointOnSurface(geom)) lat,
              ARRAY[ST_XMin(geom), ST_YMin(geom), ST_XMax(geom), ST_YMax(geom)] AS bbox,
              CASE WHEN unaccent(lower(nom)) LIKE unaccent(lower($3)) THEN 0 ELSE 1 END AS rang
         FROM r WHERE ${sc} ORDER BY rang, CASE type WHEN 'wilaya' THEN 0 WHEN 'commune' THEN 1 ELSE 2 END, nom LIMIT 20`,
      sparams);
    res.json(rows.map(({ rang, ...x }) => x));
  }),
);

layersRouter.get(
  '/:name',
  requirePerm('resources.read'),
  ah(async (req, res) => {
    const def = LAYERS[req.params.name];
    if (!def) throw new HttpError(404, `Couche inconnue. Disponibles : ${LAYER_NAMES.join(', ')}`);
    const params: unknown[] = [];
    const where: string[] = [];
    if (def.extraWhere) where.push(def.extraWhere);
    const g = def.geom;
    if (req.query.bbox) {
      const b = String(req.query.bbox).split(',').map(Number);
      if (b.length !== 4 || b.some((x) => !Number.isFinite(x))) throw new HttpError(400, 'bbox invalide');
      params.push(...b);
      where.push(`${g} && ST_MakeEnvelope($${params.length - 3},$${params.length - 2},$${params.length - 1},$${params.length},4326)`);
    }
    if (def.time) {
      const from = req.query.from ? new Date(String(req.query.from)) : req.query.all === 'true' ? null : def.defaultHours ? new Date(Date.now() - def.defaultHours * 3600_000) : null;
      if (from) { params.push(from); where.push(`${def.time} >= $${params.length}`); }
      if (req.query.to) { params.push(new Date(String(req.query.to))); where.push(`${def.time} <= $${params.length}`); }
    }
    if (req.query.wilaya && def.wilaya) { params.push(Number(req.query.wilaya)); where.push(`${def.wilaya} = $${params.length}`); }
    // Compétence territoriale : colonne wilaya si elle existe, sinon intersection avec le contour du territoire
    const scope = def.territorial === false ? null : await scopeOf(req);
    if (scope) where.push(def.wilaya ? wilayaCond(scope, def.wilaya, params) : geomCond(scope, g, params));
    const geomExpr = def.simplify ? `ST_SimplifyPreserveTopology(${g}, ${def.simplify})` : g;
    const [r] = await query(
      `SELECT json_build_object('type','FeatureCollection','features', COALESCE(json_agg(x.feat), '[]'::json)) AS fc
         FROM (SELECT json_build_object('type','Feature','geometry', ST_AsGeoJSON(${geomExpr}, 6)::json,
                                        'properties', json_build_object(${def.props})) AS feat
                 FROM ${def.table} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                LIMIT ${def.limit ?? 10000}) x`,
      params,
    );
    res.json(r.fc);
  }),
);
