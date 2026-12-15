/**
 * Indice forêt-météo canadien (FWI) – Van Wagner (1987), « Development and structure of the Canadian
 * Forest Fire Weather Index System », Forestry Technical Report 35.
 * Entrées : observation de mi-journée (12 h heure locale), pluie cumulée sur 24 h.
 * Facteurs de longueur du jour : tables standard (latitudes > 30° N), applicables au nord de l'Algérie.
 */
const LE = [6.5, 7.5, 9.0, 12.8, 13.9, 13.9, 12.4, 10.9, 9.4, 8.0, 7.0, 6.0];
const LF = [-1.6, -1.6, -1.6, 0.9, 3.8, 5.8, 6.4, 5.0, 2.4, 0.4, -1.6, -1.6];

export const FWI_STARTUP = { ffmc: 85, dmc: 6, dc: 15 };

export function ffmc(t: number, h: number, w: number, ro: number, fo: number) {
  let mo = (147.2 * (101 - fo)) / (59.5 + fo);
  if (ro > 0.5) {
    const rf = ro - 0.5;
    mo = mo > 150
      ? mo + 42.5 * rf * Math.exp(-100 / (251 - mo)) * (1 - Math.exp(-6.93 / rf)) + 0.0015 * (mo - 150) ** 2 * Math.sqrt(rf)
      : mo + 42.5 * rf * Math.exp(-100 / (251 - mo)) * (1 - Math.exp(-6.93 / rf));
    mo = Math.min(mo, 250);
  }
  const ed = 0.942 * h ** 0.679 + 11 * Math.exp((h - 100) / 10) + 0.18 * (21.1 - t) * (1 - Math.exp(-0.115 * h));
  let m: number;
  if (mo > ed) {
    const ko = 0.424 * (1 - (h / 100) ** 1.7) + 0.0694 * Math.sqrt(w) * (1 - (h / 100) ** 8);
    const kd = ko * 0.581 * Math.exp(0.0365 * t);
    m = ed + (mo - ed) * 10 ** -kd;
  } else {
    const ew = 0.618 * h ** 0.753 + 10 * Math.exp((h - 100) / 10) + 0.18 * (21.1 - t) * (1 - Math.exp(-0.115 * h));
    if (mo < ew) {
      const k1 = 0.424 * (1 - ((100 - h) / 100) ** 1.7) + 0.0694 * Math.sqrt(w) * (1 - ((100 - h) / 100) ** 8);
      const kw = k1 * 0.581 * Math.exp(0.0365 * t);
      m = ew - (ew - mo) * 10 ** -kw;
    } else m = mo;
  }
  return Math.max(0, Math.min(101, (59.5 * (250 - m)) / (147.2 + m)));
}

export function dmc(t: number, h: number, ro: number, po: number, month: number) {
  const tt = Math.max(t, -1.1);
  const rk = 1.894 * (tt + 1.1) * (100 - h) * LE[month - 1] * 1e-6;
  let p = po;
  if (ro > 1.5) {
    const re = 0.92 * ro - 1.27;
    const mo = 20 + Math.exp(5.6348 - po / 43.43);
    const b = po <= 33 ? 100 / (0.5 + 0.3 * po) : po <= 65 ? 14 - 1.3 * Math.log(po) : 6.2 * Math.log(po) - 17.2;
    const mr = mo + (1000 * re) / (48.77 + b * re);
    p = Math.max(0, 244.72 - 43.43 * Math.log(mr - 20));
  }
  return Math.max(0, p + 100 * rk);
}

export function dc(t: number, ro: number, d0: number, month: number) {
  const tt = Math.max(t, -2.8);
  const pe = Math.max(0, (0.36 * (tt + 2.8) + LF[month - 1]) / 2);
  let d = d0;
  if (ro > 2.8) {
    const rd = 0.83 * ro - 1.27;
    const qo = 800 * Math.exp(-d0 / 400);
    const qr = qo + 3.937 * rd;
    d = Math.max(0, 400 * Math.log(800 / qr));
  }
  return d + pe;
}

export function isi(w: number, f: number) {
  const fm = (147.2 * (101 - f)) / (59.5 + f);
  const fw = Math.exp(0.05039 * w);
  const ff = 91.9 * Math.exp(-0.1386 * fm) * (1 + fm ** 5.31 / 4.93e7);
  return 0.208 * fw * ff;
}

export function bui(p: number, d: number) {
  if (p === 0 && d === 0) return 0;
  const u = p <= 0.4 * d ? (0.8 * p * d) / (p + 0.4 * d) : p - (1 - (0.8 * d) / (p + 0.4 * d)) * (0.92 + (0.0114 * p) ** 1.7);
  return Math.max(0, u);
}

export function fwiIndex(r: number, u: number) {
  const fd = u <= 80 ? 0.626 * u ** 0.809 + 2 : 1000 / (25 + 108.64 * Math.exp(-0.023 * u));
  const b = 0.1 * r * fd;
  return b > 1 ? Math.exp(2.72 * (0.434 * Math.log(b)) ** 0.647) : b;
}

export interface FwiDay { ffmc: number; dmc: number; dc: number; isi: number; bui: number; fwi: number }

/** Calcule une journée à partir de la météo de mi-journée et des codes de la veille. */
export function fwiDay(w: { temp: number; rh: number; wind: number; rain: number; month: number }, prev = FWI_STARTUP): FwiDay {
  const rh = Math.min(100, Math.max(0, w.rh));
  const f = ffmc(w.temp, rh, w.wind, w.rain, prev.ffmc);
  const p = dmc(w.temp, rh, w.rain, prev.dmc, w.month);
  const d = dc(w.temp, w.rain, prev.dc, w.month);
  const r = isi(w.wind, f);
  const u = bui(p, d);
  return { ffmc: f, dmc: p, dc: d, isi: r, bui: u, fwi: fwiIndex(r, u) };
}

/** Classes de danger (seuils EFFIS – Europe ; à recalibrer pour l'Algérie). */
export const FWI_BREAKS = [5.2, 11.2, 21.3, 38.0];
