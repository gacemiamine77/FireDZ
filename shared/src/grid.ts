/** Grille nationale commune aux cartes de danger / susceptibilité / risque (voir data/national_grid.json). */
import grid from '../data/national_grid.json';

export interface GridDef { west: number; south: number; step: number; ncols: number; nrows: number }
export const NATIONAL_GRID: GridDef = { west: grid.west, south: grid.south, step: grid.step, ncols: grid.ncols, nrows: grid.nrows };
const COAST = grid.coast_approx as [number, number][];
/** Trait de côte approximatif et limite est du masque (grilles de modélisation). */
export const COAST_APPROX = COAST;
export const NATIONAL_EAST_LIMIT = grid.east_limit as number;

/** Latitude approximative de la côte à une longitude donnée (interpolation linéaire). */
export function coastLatAt(lon: number): number {
  if (lon <= COAST[0][0]) return COAST[0][1];
  for (let i = 1; i < COAST.length; i++) {
    const [x1, y1] = COAST[i];
    const [x0, y0] = COAST[i - 1];
    if (lon <= x1) return y0 + ((lon - x0) / (x1 - x0)) * (y1 - y0);
  }
  return COAST[COAST.length - 1][1];
}

/** Masque terrestre APPROXIMATIF de la grille nationale (nord de l'Algérie). */
export function inNationalMask(lon: number, lat: number): boolean {
  return lon >= grid.west && lon <= grid.east_limit && lat >= grid.south && lat <= coastLatAt(lon);
}

/** Centre de la cellule (ligne 0 = nord). */
export function cellCenter(g: GridDef, row: number, col: number) {
  return { lon: g.west + (col + 0.5) * g.step, lat: g.south + (g.nrows - row - 0.5) * g.step };
}

export function cellAt(g: GridDef, lon: number, lat: number): { row: number; col: number } | null {
  const col = Math.floor((lon - g.west) / g.step);
  const row = g.nrows - 1 - Math.floor((lat - g.south) / g.step);
  if (col < 0 || col >= g.ncols || row < 0 || row >= g.nrows) return null;
  return { row, col };
}

export const RISK_CLASS_LABELS = ['Très faible', 'Faible', 'Modéré', 'Élevé', 'Très élevé'] as const;
export const RISK_CLASS_COLORS = ['#1a9850', '#91cf60', '#fee08b', '#fc8d59', '#d73027'] as const;
export function classIndex(v: number, breaks: number[]): number {
  let i = 0;
  while (i < breaks.length && v >= breaks[i]) i++;
  return i;
}
