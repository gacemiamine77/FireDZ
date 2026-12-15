/**
 * Information de la population : niveaux de danger, consignes de mise en sécurité, calculs exécutés
 * SUR LE TÉLÉPHONE (appartenance à une zone, direction et distance du point de rassemblement).
 * Aucune position n'a besoin d'être envoyée au serveur pour savoir si l'on est concerné.
 */
import { bearingDeg, haversineM } from './geo';
import type { GeoPoint } from './domain';

export const DANGER_LEVELS_FR = ['Très faible', 'Faible', 'Modéré', 'Élevé', 'Très élevé'] as const;
export const DANGER_LEVELS_AR = ['ضعيف جدا', 'ضعيف', 'متوسط', 'مرتفع', 'مرتفع جدا'] as const;
/** Échelle séquentielle (vert → rouge) ; toujours accompagnée du libellé, jamais la couleur seule. */
export const DANGER_COLORS = ['#15803d', '#65a30d', '#ca8a04', '#ea580c', '#b91c1c'] as const;

export const SAFETY_INSTRUCTIONS = ['se_preparer', 'evacuer', 'se_confiner', 'fin_alerte'] as const;
export type SafetyInstruction = (typeof SAFETY_INSTRUCTIONS)[number];
export const SAFETY_LABELS: Record<SafetyInstruction, { fr: string; ar: string; color: string; icon: string }> = {
  se_preparer: { fr: 'Préparez-vous à évacuer', ar: 'استعدوا للإخلاء', color: '#d97706', icon: '⚠️' },
  evacuer: { fr: 'ÉVACUEZ MAINTENANT', ar: 'أخلوا المكان الآن', color: '#b91c1c', icon: '🚨' },
  se_confiner: { fr: 'Mettez-vous à l\'abri sur place', ar: 'احتموا في مكانكم', color: '#7c2d12', icon: '🏠' },
  fin_alerte: { fr: 'Fin d\'alerte', ar: 'انتهاء الإنذار', color: '#15803d', icon: '✅' },
};

type Ring = number[][];
function inRing(x: number, y: number, ring: Ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Point dans un Polygon / MultiPolygon GeoJSON (trous pris en compte). */
export function pointInZone(p: GeoPoint, g: { type: string; coordinates: any } | null | undefined): boolean {
  if (!g) return false;
  const polys: Ring[][] = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  return polys.some((poly) => inRing(p.lon, p.lat, poly[0]) && !poly.slice(1).some((h) => inRing(p.lon, p.lat, h)));
}

/** Distance (m) d'un point au bord d'une zone (approximation plane locale, suffisante à l'échelle d'un secteur). */
export function distanceToZoneM(p: GeoPoint, g: { type: string; coordinates: any }): number {
  const polys: Ring[][] = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  const kx = 111_320 * Math.cos((p.lat * Math.PI) / 180);
  const ky = 110_574;
  let best = Infinity;
  for (const poly of polys) for (const ring of poly) for (let i = 1; i < ring.length; i++) {
    const ax = (ring[i - 1][0] - p.lon) * kx, ay = (ring[i - 1][1] - p.lat) * ky;
    const bx = (ring[i][0] - p.lon) * kx, by = (ring[i][1] - p.lat) * ky;
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}


const CARD_FR = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest', 'ouest', 'nord-ouest'];
const CARD_AR = ['الشمال', 'الشمال الشرقي', 'الشرق', 'الجنوب الشرقي', 'الجنوب', 'الجنوب الغربي', 'الغرب', 'الشمال الغربي'];
export const cardinal = (deg: number, lang: 'fr' | 'ar' = 'fr') => (lang === 'ar' ? CARD_AR : CARD_FR)[Math.round(deg / 45) % 8];

export const fmtDistance = (m: number) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`);

export interface RouteLike { id: number; nom: string; coordinates: number[][]; assembly_point_id?: number | null }
export interface PointLike { id: number; nom: string; lon: number; lat: number }

/**
 * Choix de l'itinéraire désigné le plus adapté à la position : celui dont le DÉBUT est le plus proche.
 * Ne crée jamais d'itinéraire : seuls ceux désignés par les autorités sont proposés.
 */
export function bestRoute<R extends RouteLike>(p: GeoPoint, routes: R[]): { route: R; distanceToStartM: number } | null {
  let best: { route: R; distanceToStartM: number } | null = null;
  for (const r of routes) {
    if (!r.coordinates?.length) continue;
    const [lon, lat] = r.coordinates[0];
    const d = haversineM(p, { lon, lat });
    if (!best || d < best.distanceToStartM) best = { route: r, distanceToStartM: d };
  }
  return best;
}

export function nearestPoint<P extends PointLike>(p: GeoPoint, points: P[]): { point: P; distanceM: number; bearing: number } | null {
  let best: { point: P; distanceM: number; bearing: number } | null = null;
  for (const q of points) {
    const d = haversineM(p, q);
    if (!best || d < best.distanceM) best = { point: q, distanceM: d, bearing: bearingDeg(p, q) };
  }
  return best;
}

/**
 * Lien de navigation (Google Maps) qui SUIT l'itinéraire désigné : départ = position, points de passage
 * échantillonnés le long de l'itinéraire (8 au maximum), arrivée = fin de l'itinéraire / point de rassemblement.
 */
export function navigationUrl(origin: GeoPoint | null, routeCoords: number[][], destination?: GeoPoint | null) {
  const pts = routeCoords.map(([lon, lat]) => ({ lon, lat }));
  const dest = destination ?? pts[pts.length - 1];
  const inner = pts.slice(0, -1);
  const n = Math.min(8, inner.length);
  const way: GeoPoint[] = [];
  for (let i = 0; i < n; i++) way.push(inner[Math.round((i * (inner.length - 1)) / Math.max(1, n - 1))]);
  const f = (q: GeoPoint) => `${q.lat.toFixed(6)},${q.lon.toFixed(6)}`;
  const params = new URLSearchParams({ api: '1', destination: f(dest), travelmode: 'driving' });
  if (origin) params.set('origin', f(origin));
  if (way.length) params.set('waypoints', [...new Set(way.map(f))].join('|'));
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

/** Niveau de danger d'une zone à partir des valeurs FWI de ses cellules (centile p, seuils de classes). */
export function zoneDangerLevel(values: number[], breaks: number[], percentile = 0.9): { level: number; stat: number } | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const stat = v[Math.min(v.length - 1, Math.floor(percentile * (v.length - 1) + 0.5))];
  let level = 0;
  for (let i = 0; i < breaks.length; i++) if (stat >= breaks[i]) level = i + 1;
  return { level: Math.min(level, DANGER_LEVELS_FR.length - 1), stat };
}
