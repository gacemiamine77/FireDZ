import wilayasData from '../data/wilayas.json';
/** Utilitaires géographiques purs (sphère WGS84, rayon moyen). */
import type { GeoPoint } from './domain';

export const EARTH_RADIUS_M = 6371008.8;
const toRad = (d: number) => (d * Math.PI) / 180;
const toDeg = (r: number) => (r * 180) / Math.PI;

/** Distance orthodromique (haversine) en mètres. */
export function haversineM(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Point atteint depuis `origin` selon un azimut (° depuis le nord, sens horaire) et une distance (m). */
export function destinationPoint(origin: GeoPoint, azimuthDeg: number, distanceM: number): GeoPoint {
  const d = distanceM / EARTH_RADIUS_M;
  const brng = toRad(azimuthDeg);
  const lat1 = toRad(origin.lat);
  const lon1 = toRad(origin.lon);
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(brng));
  const lon2 = lon1 + Math.atan2(Math.sin(brng) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return { lat: toDeg(lat2), lon: ((toDeg(lon2) + 540) % 360) - 180 };
}

/** Azimut initial de a vers b (°, 0–360). */
export function bearingDeg(a: GeoPoint, b: GeoPoint): number {
  const y = Math.sin(toRad(b.lon - a.lon)) * Math.cos(toRad(b.lat));
  const x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lon - a.lon));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** Vrai si `target` est dans le champ de vision d'un capteur orienté (azimut, ouverture, portée). */
export function inFieldOfView(sensor: GeoPoint, azimuthDeg: number, fovDeg: number, rangeM: number, target: GeoPoint): boolean {
  if (haversineM(sensor, target) > rangeM) return false;
  if (fovDeg >= 360) return true;
  const b = bearingDeg(sensor, target);
  const diff = Math.abs(((b - azimuthDeg + 540) % 360) - 180);
  return diff <= fovDeg / 2;
}

/**
 * Incertitude de localisation (m) d'une observation de vigie, issue d'un azimut et d'une
 * distance estimée à l'œil : erreur angulaire (±3° par défaut) + erreur relative sur la distance (25 %).
 */
export function lookoutLocationUncertaintyM(distanceM: number, angularErrorDeg = 3, relDistError = 0.25): number {
  const lateral = distanceM * Math.tan(toRad(angularErrorDeg));
  const radial = distanceM * relDistError;
  return Math.round(Math.sqrt(lateral ** 2 + radial ** 2) + 100);
}

/** Emprise approximative de l'Algérie (lon/lat). */
export const ALGERIA_BBOX = { west: -8.7, south: 18.9, east: 12.0, north: 37.2 } as const;

export function isInAlgeriaBBox(p: GeoPoint): boolean {
  return p.lon >= ALGERIA_BBOX.west && p.lon <= ALGERIA_BBOX.east && p.lat >= ALGERIA_BBOX.south && p.lat <= ALGERIA_BBOX.north;
}

/** Les 58 wilayas (codes, noms FR/AR, chef-lieu APPROXIMATIF) : référentiel embarqué, utilisable hors connexion. */
export const WILAYAS: { code: number; nom_fr: string; nom_ar: string; lon: number; lat: number }[] = wilayasData;
/** Wilaya du chef-lieu le plus proche : approximation hors connexion (les limites réelles ne sont pas embarquées). */
export function nearestWilayaApprox(p: { lon: number; lat: number }) {
  let best = WILAYAS[0], d = Infinity;
  for (const w of WILAYAS) { const x = haversineM(p, w); if (x < d) { d = x; best = w; } }
  return { ...best, distance_km: Math.round(d / 1000) };
}
