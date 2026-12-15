/**
 * Application citoyenne – information de sécurité.
 *  - wilayas suivies : choisies par l'utilisateur, seule information transmise au serveur (pour cibler les notifications) ;
 *  - danger du jour et ordres de mise en sécurité téléchargés puis CONSERVÉS sur le téléphone (consultables hors réseau) ;
 *  - « Suis-je concerné ? » : la position est lue une fois, comparée aux zones SUR LE TÉLÉPHONE, jamais envoyée ni stockée.
 */
import { WILAYAS } from '@fdz/shared';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { bestRoute, distanceToZoneM, nearestPoint, pointInZone, SAFETY_LABELS, type SafetyInstruction } from '@fdz/shared';
import { api, kvGet, kvSet } from './core';

export interface SafetyOrder {
  id: number; reference: string; status: 'publiee' | 'levee'; instruction: SafetyInstruction;
  title: string; title_ar: string | null; message: string; message_ar: string | null; zone: any;
  wilaya_codes: number[]; communes: string[]; approved_at: string; lifted_at: string | null; is_demo: boolean;
  routes: { id: number; nom: string; nom_ar: string | null; consignes: string | null; consignes_ar: string | null; assembly_point_id: number | null; coordinates: number[][]; longueur_m: number }[];
  points: { id: number; nom: string; nom_ar: string | null; type: string; lon: number; lat: number; adresse: string | null; telephone: string | null }[];
}

export const getFollowed = (): number[] => kvGet('wilayas_suivies', []);
export const setFollowed = (w: number[]) => kvSet('wilayas_suivies', [...new Set(w)].sort((a, b) => a - b));
export const getAutoCheck = (): boolean => kvGet('verif_auto', false);
export const setAutoCheck = (v: boolean) => kvSet('verif_auto', v);

async function cached<T>(key: string, fetcher: () => Promise<T>): Promise<{ data: T | null; at: string | null; offline: boolean }> {
  try {
    const data = await fetcher();
    const at = new Date().toISOString();
    kvSet(key, { data, at });
    return { data, at, offline: false };
  } catch {
    const c = kvGet<{ data: T; at: string } | null>(key, null);
    return { data: c?.data ?? null, at: c?.at ?? null, offline: true };
  }
}

/** Liste des wilayas : serveur si joignable, sinon cache, sinon référentiel embarqué (toujours disponible). */
export async function loadWilayas() {
  const r = await cached('wilayas', () => api<any[]>('/public/wilayas'));
  return r.data?.length ? r : { data: WILAYAS as any[], at: null, offline: true };
}
export const loadFires = () => cached('incendies', () => api<any[]>('/public/fires'));
export const loadGuidance = () => cached('conseils', () => api<any>('/public/guidance'));
export function loadDanger() {
  const w = getFollowed();
  return cached('danger', () => api<any>(`/public/danger${w.length ? `?wilayas=${w.join(',')}` : ''}`));
}
export function loadSafety() {
  const w = getFollowed();
  return cached('securite', () => api<{ ordres: SafetyOrder[] }>(`/public/safety${w.length ? `?wilayas=${w.join(',')}` : ''}`));
}

/** Position lue une seule fois, à la demande (premier plan uniquement). */
export async function readPositionOnce(): Promise<{ lon: number; lat: number; acc: number } | { error: string }> {
  const perm = await Location.requestForegroundPermissionsAsync();
  if (!perm.granted) return { error: 'permission' };
  const l = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
  return { lon: l.coords.longitude, lat: l.coords.latitude, acc: Math.round(l.coords.accuracy ?? 0) };
}

export interface Situation {
  order: SafetyOrder; inside: boolean; distanceToZoneM: number;
  route: { nom: string; coordinates: number[][]; distanceToStartM: number; consignes: string | null; consignes_ar: string | null; nom_ar: string | null } | null;
  point: { nom: string; nom_ar: string | null; lon: number; lat: number; distanceM: number; bearing: number; telephone: string | null; adresse: string | null } | null;
}

/** Calcul local : appartenance à chaque zone, itinéraire désigné et point de rassemblement les plus pertinents. */
export function situationFor(pos: { lon: number; lat: number }, orders: SafetyOrder[]): Situation[] {
  return orders.filter((o) => o.status === 'publiee').map((o) => {
    const inside = pointInZone(pos, o.zone);
    const r = bestRoute(pos, o.routes);
    const routePoint = r?.route.assembly_point_id ? o.points.filter((p) => p.id === r.route.assembly_point_id) : [];
    const np = nearestPoint(pos, routePoint.length ? routePoint : o.points);
    return {
      order: o, inside, distanceToZoneM: inside ? 0 : distanceToZoneM(pos, o.zone),
      route: r ? { nom: r.route.nom, nom_ar: r.route.nom_ar, coordinates: r.route.coordinates, distanceToStartM: r.distanceToStartM, consignes: r.route.consignes, consignes_ar: r.route.consignes_ar } : null,
      point: np ? { ...np.point, distanceM: np.distanceM, bearing: np.bearing } : null,
    };
  }).sort((a, b) => Number(b.inside) - Number(a.inside) || a.distanceToZoneM - b.distanceToZoneM);
}

/**
 * Surveillance en arrière-plan de l'application ouverte : nouvel ordre publié → notification locale
 * (complément du push ; sans doublon grâce aux identifiants déjà vus). Si l'utilisateur l'a activé,
 * la position est relue une fois pour indiquer « vous êtes dans la zone ».
 */
export async function checkNewOrders(lang: 'fr' | 'ar') {
  const r = await loadSafety();
  if (r.offline || !r.data) return r;
  const seen = new Set(kvGet<number[]>('ordres_vus', []));
  const first = !kvGet('ordres_init', false);
  const fresh = r.data.ordres.filter((o) => o.status === 'publiee' && !seen.has(o.id));
  if (!first && fresh.length) {
    let pos: { lon: number; lat: number } | null = null;
    if (getAutoCheck()) { const p = await readPositionOnce().catch(() => null); if (p && !('error' in p)) pos = p; }
    for (const o of fresh) {
      const L = SAFETY_LABELS[o.instruction];
      const inside = pos ? pointInZone(pos, o.zone) : null;
      const where = inside === true ? (lang === 'ar' ? ' – أنتم داخل المنطقة' : ' – VOUS ÊTES DANS LA ZONE') : '';
      await Notifications.scheduleNotificationAsync({
        content: { title: `${L.icon} ${(lang === 'ar' ? o.title_ar : o.title) ?? L.fr}${where}`, body: (lang === 'ar' && o.message_ar ? o.message_ar : o.message).slice(0, 180),
          data: { safety_order_id: o.id }, sound: 'default' },
        trigger: null,
      });
    }
  }
  kvSet('ordres_vus', [...new Set([...seen, ...r.data.ordres.map((o) => o.id)])].slice(-500));
  kvSet('ordres_init', true);
  return r;
}

/** Dernière position lue à la demande : en mémoire seulement (perdue à la fermeture), pour l'afficher sur la carte. */
let lastPos: { lon: number; lat: number } | null = null;
export const setLastPosition = (p: { lon: number; lat: number } | null) => { lastPos = p; };
export const getLastPosition = () => lastPos;

export const markOrderSeen = (id: number) => kvSet('ordres_vus', [...new Set([...kvGet<number[]>('ordres_vus', []), id])].slice(-500));
