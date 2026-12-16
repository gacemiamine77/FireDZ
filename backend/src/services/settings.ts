import { one, type Db, pool } from '../database/pool';

const cache = new Map<string, { value: any; at: number }>();
const TTL_MS = 15_000;

export interface CorrelationSettings {
  base_radius_m: number;
  max_radius_m: number;
  time_window_min: number;
  active_fire_radius_m: number;
}

export interface ScoringSettings {
  weights: Record<string, number>;
  source_priors: Record<string, number>;
  prior_strength: number;
  forest_distance_full_m: number;
  forest_distance_zero_m: number;
  sensitive_distance_zero_m: number;
  level_thresholds: { moyenne: number; haute: number; critique: number };
  verification_threshold: number;
}

export interface SatelliteFilterSettings {
  min_confidence: number;
  alert_if_forest_within_m: number;
  alert_north_of_lat: number;
}

const DEFAULTS: Record<string, any> = {
  satellite_filter: { min_confidence: 0.3, alert_if_forest_within_m: 2000, alert_north_of_lat: 34.0 },
  stations: { offline_after_min: 180 },
  observations_synop: { actif: false, url: 'https://www.ogimet.com/cgi-bin/getsynop', intervalle_h: 3, fenetre_h: 30 },
  meteo_previsions: {
    priorite_sources: ['manuel', 'onm', 'open_meteo', 'api'],
    horizon_jours: 3,
    open_meteo: { actif: false, url: 'https://api.open-meteo.com/v1/forecast', modele: '', intervalle_h: 6 },
    simulation: { rayon_km: 40 },
  },
  // repli si la migration 013 n'a pas été appliquée : carte d'occupation du sol désactivée
  combustibles: { occupation_sol: { actif: false, nom: '', source: '', attribution: '', correspondance: {}, justification: {} }, defaut_hors_donnees: 'A1' },
};

export async function getSetting<T = any>(key: string, db: Db = pool): Promise<T> {
  const c = cache.get(key);
  if (c && Date.now() - c.at < TTL_MS) return c.value as T;
  const row = await one<{ value: any }>('SELECT value FROM app_settings WHERE key = $1', [key], db);
  const value = row?.value ?? DEFAULTS[key];
  if (value === undefined) throw new Error(`Paramètre manquant : ${key}`);
  cache.set(key, { value, at: Date.now() });
  return value as T;
}

export function invalidateSettings() {
  cache.clear();
}
