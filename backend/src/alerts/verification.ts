/**
 * Proposition automatique des moyens de vérification d'une alerte.
 * La plateforme PROPOSE, un opérateur habilité VALIDE. Aucune commande de vol
 * n'est jamais transmise à un drone par ce module.
 */
import { bearingDeg, haversineM, inFieldOfView } from '@fdz/shared';
import { query, type Db } from '../database/pool';

export interface Candidate {
  resourceType: 'drone' | 'vigie' | 'camera';
  resourceId: string;
  code: string;
  name: string;
  distanceKm: number;
  suitability: number; // 0..100, classement relatif
  eta_min?: number;
  azimuthDeg?: number;
  feasible: boolean;
  reasons: string[];
  warnings: string[];
}

const MAX_SAFE_WIND_KMH = 40;
const MIN_BATTERY = 30;
const LOITER_MIN = 10;

export async function proposeVerification(alertId: string, db: Db): Promise<{ target: { lon: number; lat: number }; candidates: Candidate[] }> {
  const [a] = await query('SELECT ST_X(geom) lon, ST_Y(geom) lat, location_uncertainty_m FROM alerts WHERE id = $1', [alertId], db);
  if (!a) throw new Error('Alerte introuvable');
  const target = { lon: a.lon, lat: a.lat };
  const out: Candidate[] = [];

  const { wind, candidates } = await droneCandidates(target, db);
  out.push(...candidates);

  // ----- Postes de vigie -----
  const posts = await query(
    `SELECT id, code, nom, ST_X(geom) lon, ST_Y(geom) lat, visibility_radius_km FROM lookout_posts WHERE status = 'operationnel'`,
    [], db,
  );
  for (const p of posts) {
    const distKm = haversineM({ lon: p.lon, lat: p.lat }, target) / 1000;
    if (distKm > p.visibility_radius_km * 1.5) continue;
    const feasible = distKm <= p.visibility_radius_km;
    out.push({
      resourceType: 'vigie', resourceId: p.id, code: p.code, name: p.nom, distanceKm: Math.round(distKm * 10) / 10,
      azimuthDeg: Math.round(bearingDeg({ lon: p.lon, lat: p.lat }, target)),
      suitability: feasible ? Math.round(100 * (1 - distKm / p.visibility_radius_km) * 0.9 + 10) : 0,
      feasible,
      reasons: [feasible ? `Dans le rayon théorique de visibilité (${p.visibility_radius_km} km)` : 'Au-delà du rayon théorique de visibilité'],
      warnings: ['Visibilité théorique : le relief (MNT) n\'est pas encore pris en compte'],
    });
  }

  // ----- Caméras -----
  const cams = await query(
    `SELECT id, code, nom, camera_type, ST_X(geom) lon, ST_Y(geom) lat, azimuth_deg, fov_deg, range_km
       FROM cameras WHERE status = 'operationnel'`, [], db,
  );
  for (const k of cams) {
    const distKm = haversineM({ lon: k.lon, lat: k.lat }, target) / 1000;
    if (distKm > k.range_km) continue;
    const inFov = inFieldOfView({ lon: k.lon, lat: k.lat }, k.azimuth_deg, k.fov_deg, k.range_km * 1000, target);
    out.push({
      resourceType: 'camera', resourceId: k.id, code: k.code, name: `${k.nom} (${k.camera_type})`,
      distanceKm: Math.round(distKm * 10) / 10, azimuthDeg: Math.round(bearingDeg({ lon: k.lon, lat: k.lat }, target)),
      suitability: Math.round(100 * (1 - distKm / k.range_km) * (inFov ? 1 : 0.5)),
      feasible: true,
      reasons: [inFov ? 'Cible dans le champ de vision actuel' : 'Cible hors champ actuel : réorientation nécessaire (si PTZ)'],
      warnings: [],
    });
  }

  out.sort((x, y) => Number(y.feasible) - Number(x.feasible) || y.suitability - x.suitability);
  return { target, candidates: out };
}

/**
 * Drones candidats pour une cible (vérification d'alerte ou suivi d'incendie) : rayon d'action, autonomie
 * (aller-retour + temps sur zone), batterie, zones réglementées traversées, vent mesuré. Calcul seulement.
 */
export async function droneCandidates(target: { lon: number; lat: number }, db: Db, loiterMin = LOITER_MIN, wilayas: number[] | null = null) {
  const candidates: Candidate[] = [];
  // Vent observé le plus récent près de la cible (station < 30 km, observation < 3 h)
  const [wind] = await query(
    `SELECT o.wind_speed_kmh, o.gust_kmh, s.nom, o.observed_at
       FROM weather_stations s JOIN LATERAL (
         SELECT * FROM weather_observations o WHERE o.station_id = s.id AND o.quality_flag <> 'rejete'
          AND o.observed_at > now() - interval '3 hours' ORDER BY observed_at DESC LIMIT 1) o ON true
      WHERE ST_DWithin(s.geom::geography, ST_SetSRID(ST_MakePoint($1,$2),4326)::geography, 30000)
      ORDER BY s.geom <-> ST_SetSRID(ST_MakePoint($1,$2),4326) LIMIT 1`,
    [target.lon, target.lat],
    db,
  );

  // ----- Drones -----
  const drones = await query(
    `SELECT d.*, ST_X(d.geom) lon, ST_Y(d.geom) lat,
       (SELECT array_agg(r.nom) FROM restricted_airspace r
         WHERE ST_Intersects(r.geom, ST_MakeLine(d.geom, ST_SetSRID(ST_MakePoint($1,$2),4326)))) AS crossed_zones
       FROM drones d WHERE d.status IN ('disponible','operationnel') AND ($3::int[] IS NULL OR d.wilaya_code = ANY($3))`,
    [target.lon, target.lat, wilayas],
    db,
  );
  for (const d of drones) {
    const distM = haversineM({ lon: d.lon, lat: d.lat }, target);
    const distKm = distM / 1000;
    if (distKm > d.max_range_km * 2) continue; // trop éloigné pour être pertinent
    const reasons: string[] = [];
    const warnings: string[] = [];
    let feasible = true;
    const flightMin = (distKm / d.cruise_speed_kmh) * 60;
    const needMin = 2 * flightMin + loiterMin;
    const availMin = d.endurance_min * (d.battery_pct / 100) * 0.8; // réserve de sécurité 20 %
    if (distKm > d.max_range_km) { feasible = false; reasons.push(`Hors rayon d'action (${d.max_range_km} km)`); }
    if (needMin > availMin) { feasible = false; reasons.push(`Autonomie insuffisante (${Math.round(needMin)} min requises, ${Math.round(availMin)} disponibles)`); }
    if (d.battery_pct < MIN_BATTERY) { feasible = false; reasons.push(`Batterie ${d.battery_pct} % < ${MIN_BATTERY} %`); }
    if (d.has_thermal_cam) reasons.push('Caméra thermique embarquée');
    if (d.crossed_zones?.length) warnings.push(`Trajet direct traversant une zone réglementée : ${d.crossed_zones.join(', ')} – autorisation préalable obligatoire`);
    if (wind && (wind.wind_speed_kmh > MAX_SAFE_WIND_KMH || (wind.gust_kmh ?? 0) > MAX_SAFE_WIND_KMH * 1.3))
      warnings.push(`Vent mesuré ${wind.wind_speed_kmh} km/h (rafales ${wind.gust_kmh ?? '?'}) à ${wind.nom} : vol potentiellement dangereux`);
    if (!wind) warnings.push('Aucune mesure de vent récente à moins de 30 km');
    warnings.push('Coordination obligatoire avec les moyens aériens de lutte (déconfliction)');
    const suitability = feasible
      ? Math.round(100 * (0.45 * Math.max(0, 1 - distKm / d.max_range_km) + 0.3 * (d.has_thermal_cam ? 1 : 0.3) + 0.25 * (d.battery_pct / 100)) - (d.crossed_zones?.length ? 15 : 0))
      : 0;
    candidates.push({
      resourceType: 'drone', resourceId: d.id, code: d.code, name: `${d.modele ?? d.drone_type} (${d.organisme})`,
      distanceKm: Math.round(distKm * 10) / 10, eta_min: Math.round(flightMin), suitability: Math.max(0, suitability),
      feasible, reasons, warnings,
    });
  }

  return { wind, candidates };
}
