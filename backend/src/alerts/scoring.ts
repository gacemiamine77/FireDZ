/**
 * Score de priorité explicable (0–100).
 * Chaque composante est une valeur 0..1 multipliée par une pondération configurable
 * (table app_settings, clé "scoring"). Les bonus des règles métier s'ajoutent ensuite.
 * Ce score est un INDICATEUR DE PRIORITÉ, pas une probabilité calibrée d'incendie.
 */
import type { PriorityLevel, ScoreBreakdown, ScoreComponent, SourceType } from '@fdz/shared';
import { SOURCE_LABELS } from '@fdz/shared';
import type { ScoringSettings } from '../services/settings';

export interface ScoringObservation {
  source_type: SourceType;
  confidence: number; // 0..1
  location_uncertainty_m: number;
  observed_at: Date;
}

export interface ScoringInput {
  observations: ScoringObservation[];
  /** Fiabilité historique par source (a posteriori), 0..1. Si absente : a priori. */
  reliability: Partial<Record<SourceType, number>>;
  forestDistanceM: number | null; // null = aucune couche forestière disponible
  sensitiveDistanceM: number | null;
  ruleBoosts: { ruleId: number; name: string; boost: number }[];
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;

export function levelFor(score: number, t: ScoringSettings['level_thresholds']): PriorityLevel {
  if (score >= t.critique) return 'critique';
  if (score >= t.haute) return 'haute';
  if (score >= t.moyenne) return 'moyenne';
  return 'basse';
}

/**
 * Fiabilité a posteriori d'une source : moyenne bayésienne entre l'a priori configuré
 * et les décisions humaines passées (confirmé / infirmé).
 */
export function posteriorReliability(prior: number, confirmed: number, decided: number, strength: number) {
  return (confirmed + prior * strength) / (decided + strength);
}

export function computeScore(input: ScoringInput, s: ScoringSettings): ScoreBreakdown {
  const obs = input.observations;
  const w = s.weights;
  const comps: ScoreComponent[] = [];
  const push = (key: string, label: string, value: number, explanation: string) => {
    const weight = w[key] ?? 0;
    comps.push({ key, label, value: round(clamp01(value), 3), weight, contribution: round(clamp01(value) * weight), explanation });
  };

  // 1. Fiabilité des sources : 1 - Π(1 - r·c), une seule contribution (la meilleure) par type de source
  const bestPerSource = new Map<SourceType, number>();
  for (const o of obs) {
    const r = input.reliability[o.source_type] ?? s.source_priors[o.source_type] ?? 0.4;
    const v = clamp01(r * clamp01(o.confidence));
    bestPerSource.set(o.source_type, Math.max(bestPerSource.get(o.source_type) ?? 0, v));
  }
  let pNone = 1;
  for (const v of bestPerSource.values()) pNone *= 1 - v;
  const rel = 1 - pNone;
  push(
    'source_reliability',
    'Fiabilité des sources',
    rel,
    [...bestPerSource.entries()].map(([k, v]) => `${SOURCE_LABELS[k]} : ${Math.round(v * 100)} %`).join(' ; ') ||
      'Aucune observation',
  );

  // 2. Sources indépendantes
  const n = bestPerSource.size;
  push(
    'independent_sources',
    'Sources indépendantes',
    n <= 1 ? 0 : 1 - Math.exp(-0.95 * (n - 1)),
    `${n} type(s) de source distinct(s)`,
  );

  // 3. Précision de localisation (meilleure incertitude)
  const bestU = obs.length ? Math.min(...obs.map((o) => o.location_uncertainty_m)) : 10000;
  push('location_precision', 'Précision de localisation', 1 - (bestU - 100) / (5000 - 100), `Meilleure incertitude : ±${Math.round(bestU)} m`);

  // 4. Persistance du signal (durée couverte + nombre d'observations)
  const times = obs.map((o) => o.observed_at.getTime());
  const spanMin = times.length ? (Math.max(...times) - Math.min(...times)) / 60000 : 0;
  const persistence = 0.5 * clamp01(spanMin / 30) + 0.5 * clamp01((obs.length - 1) / 4);
  push('persistence', 'Persistance du signal', persistence, `${obs.length} observation(s) sur ${Math.round(spanMin)} min`);

  // 5. Proximité des zones forestières
  if (input.forestDistanceM === null) {
    push('forest_proximity', 'Proximité forestière', 0.5, 'Couche forestière indisponible : valeur neutre 0,5');
  } else {
    const d = input.forestDistanceM;
    const v = d <= s.forest_distance_full_m ? 1 : 1 - (d - s.forest_distance_full_m) / (s.forest_distance_zero_m - s.forest_distance_full_m);
    push('forest_proximity', 'Proximité forestière', v, d <= 0 ? 'Dans un massif forestier' : `À ${Math.round(d)} m du massif le plus proche`);
  }

  // 6. Enjeux sensibles
  if (input.sensitiveDistanceM === null) {
    push('sensitive_sites', 'Enjeux exposés', 0, 'Aucun enjeu recensé à proximité');
  } else {
    const d = input.sensitiveDistanceM;
    push('sensitive_sites', 'Enjeux exposés', 1 - d / s.sensitive_distance_zero_m, `Enjeu le plus proche à ${Math.round(d)} m`);
  }

  const base = comps.reduce((a, c) => a + c.contribution, 0);
  const boost = input.ruleBoosts.reduce((a, r) => a + r.boost, 0);
  const total = round(Math.min(100, base + boost));
  return {
    total,
    level: levelFor(total, s.level_thresholds),
    components: comps,
    rules: input.ruleBoosts,
    computedAt: new Date().toISOString(),
  };
}

/** Position consolidée : moyenne pondérée par 1/σ², incertitude résultante σ = 1/√Σ(1/σ²). */
export function fusePositions(points: { lon: number; lat: number; sigma: number }[]) {
  let sw = 0, slon = 0, slat = 0;
  for (const p of points) {
    const wgt = 1 / Math.max(p.sigma, 10) ** 2;
    sw += wgt; slon += p.lon * wgt; slat += p.lat * wgt;
  }
  return { lon: slon / sw, lat: slat / sw, sigma: Math.max(30, Math.round(1 / Math.sqrt(sw))) };
}

export interface RuleConditions {
  source_groups?: SourceType[][];
  within_minutes?: number;
  in_forest?: boolean;
  min_distinct_sources?: number;
}

/** Évalue une règle métier sur les observations d'une alerte. Renvoie le détail si la règle s'applique. */
export function evaluateRule(
  cond: RuleConditions,
  obs: { source_type: SourceType; observed_at: Date }[],
  inForest: boolean | null,
): { matched: boolean; details?: Record<string, unknown> } {
  if (cond.in_forest === true && inForest !== true) return { matched: false };
  const windowMs = (cond.within_minutes ?? 1e9) * 60000;
  if (cond.min_distinct_sources) {
    // au moins N types distincts dans une même fenêtre glissante
    for (const anchor of obs) {
      const inWin = obs.filter((o) => Math.abs(o.observed_at.getTime() - anchor.observed_at.getTime()) <= windowMs);
      const types = new Set(inWin.map((o) => o.source_type));
      if (types.size >= cond.min_distinct_sources) return { matched: true, details: { types: [...types] } };
    }
    return { matched: false };
  }
  if (cond.source_groups?.length) {
    const groups = cond.source_groups;
    for (const anchor of obs.filter((o) => groups[0].includes(o.source_type))) {
      const ok = groups.slice(1).every((g) =>
        obs.some((o) => g.includes(o.source_type) && Math.abs(o.observed_at.getTime() - anchor.observed_at.getTime()) <= windowMs),
      );
      if (ok) return { matched: true, details: { anchor: anchor.source_type, at: anchor.observed_at.toISOString() } };
    }
    return { matched: false };
  }
  return { matched: false };
}
