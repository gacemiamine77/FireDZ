import { describe, expect, it } from 'vitest';
import { bearingDeg, destinationPoint, haversineM, inFieldOfView, lookoutLocationUncertaintyM } from '@fdz/shared';
import { computeScore, evaluateRule, fusePositions, levelFor, posteriorReliability } from '../src/alerts/scoring';
import { qualityCheck } from '../src/services/weatherQc';
import { normalizeConfidence, parseFirmsCsv } from '../src/integrations/firms';
import { citizenTrust } from '../src/modules/public.routes';

const scoring = {
  weights: { source_reliability: 30, independent_sources: 25, location_precision: 10, persistence: 10, forest_proximity: 15, sensitive_sites: 10 },
  source_priors: { satellite_viirs: 0.7, vigie: 0.85, citoyen: 0.4, camera_thermique: 0.8 },
  prior_strength: 10, forest_distance_full_m: 0, forest_distance_zero_m: 5000, sensitive_distance_zero_m: 3000,
  level_thresholds: { moyenne: 30, haute: 55, critique: 75 }, verification_threshold: 55,
};

describe('géodésie', () => {
  it('distance Alger → Oran ≈ 360 km', () => {
    const d = haversineM({ lon: 3.059, lat: 36.753 }, { lon: -0.633, lat: 35.697 });
    expect(d / 1000).toBeGreaterThan(340);
    expect(d / 1000).toBeLessThan(370);
  });
  it('point de destination puis retour cohérents (azimut + distance)', () => {
    const o = { lon: 4.43, lat: 36.73 };
    const p = destinationPoint(o, 135, 7000);
    expect(haversineM(o, p)).toBeCloseTo(7000, -1);
    expect(bearingDeg(o, p)).toBeCloseTo(135, 0);
  });
  it('champ de vision d\'une caméra', () => {
    const cam = { lon: 4, lat: 36.5 };
    const north = destinationPoint(cam, 5, 5000);
    const south = destinationPoint(cam, 180, 5000);
    expect(inFieldOfView(cam, 0, 60, 10000, north)).toBe(true);
    expect(inFieldOfView(cam, 0, 60, 10000, south)).toBe(false);
    expect(inFieldOfView(cam, 350, 60, 10000, north)).toBe(true); // passage par 0°
  });
  it('incertitude de vigie croissante avec la distance', () => {
    expect(lookoutLocationUncertaintyM(10000)).toBeGreaterThan(lookoutLocationUncertaintyM(3000));
  });
});

describe('score de priorité', () => {
  const t = new Date('2026-07-10T12:00:00Z');
  it('une source isolée reste en priorité basse/moyenne', () => {
    const s = computeScore({ observations: [{ source_type: 'citoyen', confidence: 0.4, location_uncertainty_m: 2000, observed_at: t }], reliability: {}, forestDistanceM: 3000, sensitiveDistanceM: null, ruleBoosts: [] }, scoring as any);
    expect(s.total).toBeLessThan(30);
    expect(s.components.find((c) => c.key === 'independent_sources')!.value).toBe(0);
  });
  it('plusieurs sources indépendantes en forêt → priorité critique, explicable', () => {
    const obs = [
      { source_type: 'vigie', confidence: 0.8, location_uncertainty_m: 1500, observed_at: t },
      { source_type: 'citoyen', confidence: 0.5, location_uncertainty_m: 2000, observed_at: new Date(t.getTime() + 6 * 60000) },
      { source_type: 'camera_thermique', confidence: 0.85, location_uncertainty_m: 400, observed_at: new Date(t.getTime() + 10 * 60000) },
      { source_type: 'satellite_viirs', confidence: 0.6, location_uncertainty_m: 266, observed_at: new Date(t.getTime() + 15 * 60000) },
    ] as any;
    const s = computeScore({ observations: obs, reliability: {}, forestDistanceM: 0, sensitiveDistanceM: 1500, ruleBoosts: [] }, scoring as any);
    expect(s.level).toBe('critique');
    expect(s.components.reduce((a, c) => a + c.contribution, 0)).toBeCloseTo(s.total, 0);
    expect(s.components.every((c) => c.explanation.length > 0)).toBe(true);
  });
  it('répéter la même source n\'augmente pas la fiabilité combinée', () => {
    const one = computeScore({ observations: [{ source_type: 'citoyen', confidence: 0.5, location_uncertainty_m: 2000, observed_at: t }], reliability: {}, forestDistanceM: 0, sensitiveDistanceM: null, ruleBoosts: [] }, scoring as any);
    const many = computeScore({ observations: Array.from({ length: 5 }, () => ({ source_type: 'citoyen', confidence: 0.5, location_uncertainty_m: 2000, observed_at: t })) as any, reliability: {}, forestDistanceM: 0, sensitiveDistanceM: null, ruleBoosts: [] }, scoring as any);
    expect(many.components[0].value).toBe(one.components[0].value);
  });
  it('fiabilité a posteriori : se rapproche du taux observé avec le nombre de décisions', () => {
    expect(posteriorReliability(0.4, 0, 0, 10)).toBe(0.4);
    expect(posteriorReliability(0.4, 90, 100, 10)).toBeGreaterThan(0.8);
  });
  it('seuils de niveau', () => {
    expect(levelFor(80, scoring.level_thresholds)).toBe('critique');
    expect(levelFor(29.9, scoring.level_thresholds)).toBe('basse');
  });
  it('fusion de positions pondérée par la précision', () => {
    const f = fusePositions([{ lon: 0, lat: 0, sigma: 100 }, { lon: 1, lat: 1, sigma: 10000 }]);
    expect(f.lon).toBeLessThan(0.01);
    expect(f.sigma).toBeLessThanOrEqual(100);
  });
});

describe('règles métier', () => {
  const t0 = new Date('2026-07-10T12:00:00Z').getTime();
  const obs = [
    { source_type: 'satellite_viirs' as const, observed_at: new Date(t0) },
    { source_type: 'vigie' as const, observed_at: new Date(t0 + 30 * 60000) },
  ];
  it('satellite + vigie dans la fenêtre et en forêt', () => {
    expect(evaluateRule({ source_groups: [['satellite_viirs'], ['vigie']], within_minutes: 60, in_forest: true }, obs, true).matched).toBe(true);
  });
  it('hors forêt ou hors fenêtre → non déclenchée', () => {
    expect(evaluateRule({ source_groups: [['satellite_viirs'], ['vigie']], within_minutes: 60, in_forest: true }, obs, false).matched).toBe(false);
    expect(evaluateRule({ source_groups: [['satellite_viirs'], ['vigie']], within_minutes: 10 }, obs, true).matched).toBe(false);
  });
  it('nombre minimal de sources distinctes', () => {
    expect(evaluateRule({ min_distinct_sources: 3, within_minutes: 180 }, obs, null).matched).toBe(false);
    expect(evaluateRule({ min_distinct_sources: 2, within_minutes: 180 }, obs, null).matched).toBe(true);
  });
});

describe('contrôle qualité météo', () => {
  const bounds = { temperature_c: [-15, 55], humidity_pct: [0, 100], wind_speed_kmh: [0, 250], gust_kmh: [0, 300] } as any;
  it('valeurs plausibles → ok', () => {
    expect(qualityCheck({ temperature_c: 34, humidity_pct: 20, wind_speed_kmh: 25, gust_kmh: 40 }, bounds).flag).toBe('ok');
  });
  it('valeur aberrante essentielle → rejetée et neutralisée', () => {
    const r = qualityCheck({ temperature_c: 99, humidity_pct: 20, wind_speed_kmh: 25, gust_kmh: 40 }, bounds);
    expect(r.flag).toBe('rejete');
    expect(r.cleaned.temperature_c).toBeNull();
  });
  it('donnée manquante ou incohérence → suspecte', () => {
    expect(qualityCheck({ temperature_c: 30, wind_speed_kmh: 10, gust_kmh: 40 }, bounds).flag).toBe('suspect');
    expect(qualityCheck({ temperature_c: 30, humidity_pct: 30, wind_speed_kmh: 50, gust_kmh: 20 }, bounds).flag).toBe('suspect');
  });
});

describe('adaptateur FIRMS', () => {
  it('lit le format CSV VIIRS standard', () => {
    const csv = `latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight
36.7312,4.4321,335.12,0.39,0.36,2026-07-10,1248,N20,VIIRS,n,2.0NRT,298.1,7.4,D
36.7400,4.4400,301.0,0.40,0.37,2026-07-10,1248,N20,VIIRS,l,2.0NRT,290.0,1.1,D`;
    const d = parseFirmsCsv(csv, 'TEST');
    expect(d).toHaveLength(2);
    expect(d[0].observedAt.toISOString()).toBe('2026-07-10T12:48:00.000Z');
    expect(d[0].confidenceNorm).toBe(0.6);
    expect(d[0].sensor).toBe('VIIRS');
    expect(d[1].confidenceNorm).toBe(0.3);
  });
  it('normalise la confiance MODIS (0–100)', () => {
    expect(normalizeConfidence('85')).toBe(0.85);
  });
});

describe('confiance des signalements citoyens', () => {
  it('photo + GPS précis augmentent la confiance, la répétition la diminue', () => {
    const good = citizenTrust({ method: 'gps', gpsAccuracy: 30, hasPhoto: true, description: 'Fumée blanche au-dessus de la crête', recentFromSameSource: 1 });
    const spam = citizenTrust({ method: 'carte', hasPhoto: false, recentFromSameSource: 6 });
    expect(good.score).toBeGreaterThan(0.6);
    expect(spam.score).toBe(0.1);
  });
});
