/**
 * Ordres de mise en sécurité de la population (se préparer, évacuer, se confiner, fin d'alerte).
 * Les zones, itinéraires d'évacuation et points de rassemblement sont DÉSIGNÉS par les autorités ;
 * la plateforme ne calcule aucun itinéraire (pas de réseau routier de référence, avancée du feu incertaine),
 * mais contrôle automatiquement la cohérence de l'ordre avant sa validation par une seconde personne.
 */
import { SAFETY_LABELS, type SafetyInstruction } from '@fdz/shared';
import { one, query } from '../database/pool';
import { getSetting } from '../services/settings';

export interface Check { code: string; gravite: 'bloquant' | 'avertissement' | 'info'; message: string }

const G = (x: string) => `ST_SetSRID(ST_GeomFromGeoJSON(${x}),4326)`;

/** Zone proposée à partir d'un feu, d'une alerte ou d'une simulation (+ tampon de sécurité). */
export async function proposeZone(src: { fire_id?: string; alert_id?: string; simulation_id?: string; horizon_min?: number; buffer_m: number }) {
  let row: any = null;
  let origine = '';
  if (src.simulation_id) {
    row = await one(`SELECT geom, horizon_min FROM simulated_perimeters WHERE simulation_id = $1 AND kind = 'prevu'
                      AND ($2::int IS NULL OR horizon_min <= $2) ORDER BY horizon_min DESC LIMIT 1`, [src.simulation_id, src.horizon_min ?? null]);
    origine = row ? `périmètre SIMULÉ à H+${row.horizon_min} min` : '';
  }
  if (!row && src.fire_id) {
    row = await one(`SELECT sp.geom, sp.horizon_min FROM simulations s JOIN simulated_perimeters sp ON sp.simulation_id = s.id
                      WHERE s.fire_id = $1 AND s.status = 'terminee' AND sp.kind = 'prevu' AND ($2::int IS NULL OR sp.horizon_min <= $2)
                      ORDER BY s.created_at DESC, sp.horizon_min DESC LIMIT 1`, [src.fire_id, src.horizon_min ?? null]);
    if (row) origine = `périmètre SIMULÉ à H+${row.horizon_min} min (dernière simulation du feu)`;
    if (!row) {
      row = await one(`SELECT geom FROM fire_perimeters WHERE fire_id = $1 ORDER BY observed_at DESC LIMIT 1`, [src.fire_id]);
      if (row) origine = 'dernier périmètre observé du feu';
    }
    if (!row) {
      row = await one(`SELECT ST_Buffer(f.ignition_geom::geography, 500)::geometry AS geom FROM fires f WHERE f.id = $1`, [src.fire_id]);
      if (row) origine = 'point d\'éclosion du feu (+500 m)';
    }
  }
  if (!row && src.alert_id) {
    row = await one(`SELECT ST_Buffer(geom::geography, GREATEST(COALESCE(location_uncertainty_m, 0), 300))::geometry AS geom FROM alerts WHERE id = $1`, [src.alert_id]);
    if (row) origine = 'position de l\'alerte (+ incertitude)';
  }
  if (!row) throw Object.assign(new Error('Aucune géométrie disponible pour proposer une zone (dessiner la zone).'), { status: 422 });
  const z = await one(`SELECT ST_AsGeoJSON(ST_Multi(ST_Buffer($1::geometry::geography, $2)::geometry), 6)::json AS zone`, [row.geom, src.buffer_m]);
  return { zone: z.zone, origine: `${origine}, tampon de ${src.buffer_m} m`, avertissement: 'Zone PROPOSÉE : à vérifier et ajuster par l\'autorité (relief, habitations, accès).' };
}

/** Contrôles automatiques de cohérence (re-calculés à chaque modification, soumission et validation). */
export async function checkOrder(orderId: number): Promise<Check[]> {
  const o = await one(`SELECT id, instruction, zone, fire_id, alert_id, ST_IsValid(zone) valide, ST_Area(zone::geography)/1e6 km2 FROM safety_orders WHERE id = $1`, [orderId]);
  const checks: Check[] = [];
  if (!o.valide) checks.push({ code: 'zone_invalide', gravite: 'bloquant', message: 'La zone est géométriquement invalide (contour qui se recoupe).' });
  if (o.km2 > 2000) checks.push({ code: 'zone_tres_grande', gravite: 'avertissement', message: `Zone très étendue (${Math.round(o.km2)} km²) : vérifier qu'elle est bien ciblée.` });
  const routes = await query(
    `SELECT r.id, r.nom, ST_Length(r.geom::geography) AS longueur,
            ST_Within(ST_EndPoint(r.geom), o.zone) AS fin_dans_zone,
            ST_Distance(ST_EndPoint(r.geom)::geography, ap.geom::geography) AS ecart_point,
            ap.nom AS point_nom
       FROM safety_routes r JOIN safety_orders o ON o.id = r.order_id LEFT JOIN assembly_points ap ON ap.id = r.assembly_point_id
      WHERE r.order_id = $1`, [orderId]);
  const points = await query(
    `SELECT ap.id, ap.nom, ap.actif, ST_Within(ap.geom, o.zone) AS dans_zone, ST_Distance(ap.geom::geography, o.zone::geography) AS distance_zone
       FROM safety_order_points sp JOIN assembly_points ap ON ap.id = sp.assembly_point_id JOIN safety_orders o ON o.id = sp.order_id
      WHERE sp.order_id = $1`, [orderId]);
  if (o.instruction === 'evacuer') {
    if (!routes.length && !points.length) checks.push({ code: 'evacuation_sans_destination', gravite: 'bloquant', message: 'Un ordre d\'évacuation doit indiquer au moins un itinéraire ou un point de rassemblement.' });
    if (!routes.length && points.length) checks.push({ code: 'evacuation_sans_itineraire', gravite: 'avertissement', message: 'Aucun itinéraire désigné : la population ne verra que la direction du point de rassemblement.' });
    for (const r of routes) if (r.fin_dans_zone) checks.push({ code: 'itineraire_finit_dans_zone', gravite: 'bloquant', message: `L'itinéraire « ${r.nom} » se termine à l'intérieur de la zone évacuée.` });
  }
  for (const p of points) {
    if (!p.actif) checks.push({ code: 'point_inactif', gravite: 'bloquant', message: `Le point « ${p.nom} » est marqué inactif.` });
    if (p.dans_zone) checks.push({ code: 'point_dans_zone', gravite: o.instruction === 'evacuer' ? 'bloquant' : 'avertissement', message: `Le point de rassemblement « ${p.nom} » est à l'intérieur de la zone.` });
    else if (p.distance_zone < 500) checks.push({ code: 'point_proche_zone', gravite: 'avertissement', message: `Le point « ${p.nom} » est à ${Math.round(p.distance_zone)} m seulement de la zone.` });
  }
  for (const r of routes) if (r.point_nom && r.ecart_point > 500)
    checks.push({ code: 'itineraire_point_ecart', gravite: 'avertissement', message: `L'itinéraire « ${r.nom} » s'arrête à ${Math.round(r.ecart_point)} m de « ${r.point_nom} ».` });

  // Itinéraires et feu : périmètre observé (bloquant), périmètres simulés à 3 h (avertissement), alertes actives (avertissement)
  if (routes.length) {
    const fire = await query(
      `WITH f AS (SELECT DISTINCT ON (fp.fire_id) fp.fire_id, fp.geom FROM fire_perimeters fp JOIN fires fi ON fi.id = fp.fire_id
                   WHERE fi.status IN ('actif','maitrise') AND ($2::uuid IS NULL OR fp.fire_id = $2 OR ST_DWithin(fp.geom::geography, (SELECT zone FROM safety_orders WHERE id = $1)::geography, 20000))
                   ORDER BY fp.fire_id, fp.observed_at DESC)
       SELECT r.nom, 'observe' AS type FROM safety_routes r, f WHERE r.order_id = $1 AND ST_Intersects(r.geom, f.geom)
       UNION ALL
       SELECT DISTINCT r.nom, 'simule' FROM safety_routes r JOIN simulated_perimeters sp ON ST_Intersects(r.geom, sp.geom)
         JOIN simulations s ON s.id = sp.simulation_id
        WHERE r.order_id = $1 AND sp.kind = 'prevu' AND sp.horizon_min <= 180 AND s.status = 'terminee' AND s.created_at > now() - interval '12 hours'
          AND ($2::uuid IS NULL OR s.fire_id = $2)
       UNION ALL
       SELECT DISTINCT r.nom, 'alerte' FROM safety_routes r JOIN alerts a ON ST_DWithin(r.geom::geography, a.geom::geography, 500)
        WHERE r.order_id = $1 AND a.status::text NOT IN ('cloturee','faux_signalement','non_confirmee','incendie_maitrise') AND a.last_observed_at > now() - interval '6 hours'`,
      [orderId, o.fire_id ?? null]);
    for (const f of fire) {
      if (f.type === 'observe') checks.push({ code: 'itineraire_traverse_feu', gravite: 'bloquant', message: `L'itinéraire « ${f.nom} » traverse le périmètre OBSERVÉ d'un feu en cours.` });
      if (f.type === 'simule') checks.push({ code: 'itineraire_traverse_simulation', gravite: 'avertissement', message: `L'itinéraire « ${f.nom} » coupe un périmètre SIMULÉ à moins de 3 h (simulation récente).` });
      if (f.type === 'alerte') checks.push({ code: 'itineraire_pres_alerte', gravite: 'avertissement', message: `L'itinéraire « ${f.nom} » passe à moins de 500 m d'une alerte active.` });
    }
  }
  const exp = await one(
    `SELECT (SELECT count(*)::int FROM sensitive_sites s WHERE ST_Intersects(s.geom, o.zone)) AS enjeux,
            cardinality(o.communes) AS communes FROM safety_orders o WHERE o.id = $1`, [orderId]);
  if (!exp.communes) checks.push({ code: 'zone_sans_commune', gravite: 'avertissement', message: 'La zone ne recoupe aucune commune chargée : ciblage par wilaya impossible à vérifier.' });
  checks.push({ code: 'exposition', gravite: 'info', message: `${exp.enjeux} enjeu(x) recensé(s) dans la zone ; communes : ${exp.communes}.` });
  await query(`UPDATE safety_orders SET checks = $2, updated_at = now() WHERE id = $1`, [orderId, JSON.stringify(checks)]);
  return checks;
}

/** Recalcule wilayas et communes concernées par la zone. */
export async function targetOrder(orderId: number) {
  await query(
    `UPDATE safety_orders o SET
       communes = COALESCE((SELECT array_agg(DISTINCT c.nom_fr ORDER BY c.nom_fr) FROM communes c WHERE c.geom IS NOT NULL AND ST_Intersects(c.geom, o.zone)), '{}'),
       wilaya_codes = COALESCE((SELECT array_agg(DISTINCT x) FROM (
           SELECT c.wilaya_code AS x FROM communes c WHERE c.geom IS NOT NULL AND ST_Intersects(c.geom, o.zone)
           UNION SELECT (fn_wilaya_for_point(ST_PointOnSurface(o.zone))).code) t WHERE x IS NOT NULL), '{}')
     WHERE o.id = $1`, [orderId]);
}

export async function defaultTexts(instr: SafetyInstruction) {
  const g = await getSetting<any>('public_guidance');
  const L = SAFETY_LABELS[instr];
  const adv = g.instructions?.[instr] ?? { fr: [], ar: [] };
  return { title: L.fr, title_ar: L.ar, message: adv.fr.join(' '), message_ar: adv.ar.join(' ') };
}

export { G as geomFromGeoJSON };
