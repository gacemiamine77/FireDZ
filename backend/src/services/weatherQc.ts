/** Contrôle qualité des observations météo : bornes physiques + cohérence interne. */
export type WeatherValues = Partial<Record<
  'temperature_c' | 'humidity_pct' | 'wind_speed_kmh' | 'wind_dir_deg' | 'gust_kmh' | 'precip_mm' | 'pressure_hpa' | 'solar_rad_wm2' | 'soil_moisture_pct',
  number | null
>>;

export function qualityCheck(v: WeatherValues, bounds: Record<string, [number, number]>) {
  const issues: string[] = [];
  const rejected: string[] = [];
  const missing: string[] = [];
  for (const [k, [min, max]] of Object.entries(bounds)) {
    const x = (v as any)[k];
    if (x === undefined || x === null || Number.isNaN(x)) { missing.push(k); continue; }
    if (x < min || x > max) { rejected.push(k); issues.push(`${k}=${x} hors bornes [${min}; ${max}]`); }
  }
  if (v.gust_kmh != null && v.wind_speed_kmh != null && v.gust_kmh < v.wind_speed_kmh) issues.push('Rafale inférieure au vent moyen');
  if (v.solar_rad_wm2 != null && v.solar_rad_wm2 < 0) issues.push('Rayonnement négatif');
  const essentials = ['temperature_c', 'humidity_pct', 'wind_speed_kmh'];
  const flag = rejected.some((k) => essentials.includes(k)) ? 'rejete' : issues.length || missing.some((k) => essentials.includes(k)) ? 'suspect' : 'ok';
  // Les valeurs hors bornes sont neutralisées (NULL) mais tracées dans quality_notes.
  const cleaned: WeatherValues = { ...v };
  for (const k of rejected) (cleaned as any)[k] = null;
  return { flag, cleaned, notes: { issues, rejected, missing } };
}
