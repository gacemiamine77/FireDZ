/**
 * Contrats partagés entre le backend et les applications mobiles : profils, éléments de synchronisation
 * différée, validation des signalements (mêmes règles côté téléphone et côté serveur).
 */
import { destinationPoint, isInAlgeriaBBox } from './geo';
import type { GeoPoint } from './domain';

import profiles from '../data/mobile_profiles.json';

export const MOBILE_PROFILES = profiles;
export type MobileProfile = keyof typeof profiles;

export type SyncItemType = 'observation' | 'lookout_observation' | 'mission_start' | 'mission_result' | 'perimeter';
export interface SyncItem { client_uuid: string; type: SyncItemType; created_at: string; payload: Record<string, unknown> }
export interface SyncResult { client_uuid: string; status: 'accepte' | 'doublon' | 'rejete' | 'conflit'; server_id?: string; message?: string; server_state?: unknown }

export interface PublicReportDraft {
  lon: number; lat: number; location_method: 'gps' | 'carte'; gps_accuracy_m?: number;
  smoke: boolean; flames: boolean; description?: string; observed_at?: string; contact_phone?: string; lang: 'fr' | 'ar'; client_uuid: string;
  /** Direction du feu vue depuis l'observateur (degrés, 0 = nord, sens horaire), mesurée à la boussole ou saisie. */
  bearing_deg?: number; bearing_method?: 'boussole' | 'manuel'; compass_accuracy?: CompassAccuracy;
  /** Distance estimée par l'observateur : classe, ou valeur précise (m) avec la classe « precise ». */
  distance_class?: DistanceClass; distance_m?: number;
}

export type CompassAccuracy = 'bonne' | 'moyenne' | 'faible' | 'inconnue';
export type DistanceClass = 'moins_500m' | '500m_2km' | '2_5km' | '5_10km' | 'plus_10km' | 'precise' | 'inconnue';

/** Classes de distance proposées à l'observateur, avec repères visuels (estimation à l'œil, volontairement larges). */
export const DISTANCE_CLASSES: Record<Exclude<DistanceClass, 'precise' | 'inconnue'>, { min: number; max: number; fr: string; ar: string; repere_fr: string; repere_ar: string }> = {
  moins_500m: { min: 50, max: 500, fr: 'Moins de 500 m', ar: 'أقل من 500 م', repere_fr: 'flammes et arbres bien distincts, bruit ou odeur', repere_ar: 'اللهب والأشجار واضحة، صوت أو رائحة' },
  '500m_2km': { min: 500, max: 2000, fr: '500 m à 2 km', ar: 'من 500 م إلى 2 كم', repere_fr: 'flammes visibles, arbres isolés reconnaissables', repere_ar: 'اللهب مرئي، أشجار متفرقة يمكن تمييزها' },
  '2_5km': { min: 2000, max: 5000, fr: '2 à 5 km', ar: 'من 2 إلى 5 كم', repere_fr: 'colonne de fumée nette, flammes peu visibles', repere_ar: 'عمود دخان واضح، لهب قليل الظهور' },
  '5_10km': { min: 5000, max: 10000, fr: '5 à 10 km', ar: 'من 5 إلى 10 كم', repere_fr: 'fumée au-dessus des collines voisines', repere_ar: 'دخان فوق التلال المجاورة' },
  plus_10km: { min: 10000, max: 25000, fr: 'Plus de 10 km', ar: 'أكثر من 10 كم', repere_fr: 'fumée lointaine, à l\'horizon', repere_ar: 'دخان بعيد في الأفق' },
};

/** Erreur de direction retenue selon la qualité annoncée par la boussole du téléphone (degrés). */
export const BEARING_ERROR_DEG: Record<CompassAccuracy | 'manuel', number> = { bonne: 10, moyenne: 15, faible: 25, inconnue: 20, manuel: 20 };

/**
 * Position estimée du feu à partir de la position de l'observateur, de la direction et de la distance estimée.
 * L'incertitude combine l'étendue de la classe de distance (le long de la visée) et l'erreur de direction (en travers).
 * Sans distance : pas de position estimée, seulement la ligne de visée (utilisable pour une triangulation).
 */
export function sightingEstimate(observer: GeoPoint, bearingDeg: number, opts: { distanceClass?: DistanceClass; distanceM?: number; accuracy?: CompassAccuracy; method?: 'boussole' | 'manuel'; gpsAccuracyM?: number }) {
  let min: number | null = null, max: number | null = null;
  if (opts.distanceClass === 'precise' && opts.distanceM) { min = opts.distanceM * 0.6; max = opts.distanceM * 1.4; }
  else if (opts.distanceClass && opts.distanceClass in DISTANCE_CLASSES) ({ min, max } = DISTANCE_CLASSES[opts.distanceClass as keyof typeof DISTANCE_CLASSES]);
  const errDeg = BEARING_ERROR_DEG[opts.method === 'manuel' ? 'manuel' : opts.accuracy ?? 'inconnue'];
  const lineEnd = destinationPoint(observer, bearingDeg, max ?? 15000); // ligne de visée (jusqu'à 15 km si distance inconnue)
  if (min === null || max === null) return { estimate: null, uncertaintyM: null, lineEnd, bearingErrorDeg: errDeg, rangeM: null };
  const center = opts.distanceClass === 'precise' && opts.distanceM ? opts.distanceM : Math.sqrt(min * max); // moyenne géométrique
  const along = (max - min) / 2;
  const across = center * Math.tan((errDeg * Math.PI) / 180);
  const unc = Math.round(Math.max(Math.hypot(along, across), opts.gpsAccuracyM ?? 0, 100));
  return { estimate: destinationPoint(observer, bearingDeg, center), uncertaintyM: unc, lineEnd, bearingErrorDeg: errDeg, rangeM: [Math.round(min), Math.round(max)] as [number, number] };
}

/** Règles identiques à celles du serveur ; renvoie la liste des erreurs (vide si valide). */
export function validateReportDraft(d: Partial<PublicReportDraft>, now = new Date()): string[] {
  const e: string[] = [];
  if (!d.smoke && !d.flames) e.push('smoke_or_flames');
  if (d.lon === undefined || d.lat === undefined) e.push('position');
  else if (!isInAlgeriaBBox({ lon: d.lon, lat: d.lat })) e.push('position_outside');
  if (d.observed_at) {
    const t = new Date(d.observed_at).getTime();
    if (t > now.getTime() + 5 * 60_000) e.push('date_future');
    if (now.getTime() - t > 24 * 3600_000) e.push('date_too_old');
  }
  if (d.contact_phone && !/^[+0-9 ]{6,20}$/.test(d.contact_phone)) e.push('phone');
  if ((d.description ?? '').length > 1000) e.push('description_length');
  if (d.bearing_deg !== undefined && !(d.bearing_deg >= 0 && d.bearing_deg < 360)) e.push('bearing');
  if (d.distance_class === 'precise' && !(Number(d.distance_m) >= 20 && Number(d.distance_m) <= 40000)) e.push('distance');
  if (d.distance_class && d.distance_class !== 'inconnue' && d.bearing_deg === undefined) e.push('distance_sans_direction');
  return e;
}
