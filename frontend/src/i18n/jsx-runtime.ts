/**
 * Environnement JSX de l'application : identique à celui de React, avec traduction des textes affichés
 * (voir runtime.ts). Branché par vite.config.ts (jsxImportSource « fdz-i18n »).
 */
import * as R from 'react/jsx-runtime';
import { getLang, tr } from './runtime';

export const Fragment = R.Fragment;
const ATTRS = ['title', 'placeholder', 'label', 'hint', 'alt', 'aria-label'];
const CHART = new Set(['Bar', 'Line', 'Area', 'Scatter', 'Pie', 'Radar', 'XAxis', 'YAxis', 'ReferenceLine', 'ReferenceArea']);
const RAW =new Set(['code', 'pre', 'textarea', 'script', 'style', 'kbd', 'samp']);

function trChildren(c: any): any {
  if (typeof c === 'string') return tr(c);
  if (Array.isArray(c)) {
    let changed = false;
    const out = c.map((x) => { const y = trChildren(x); if (y !== x) changed = true; return y; });
    return changed ? out : c;
  }
  return c;
}

export function translateProps(type: any, props: any) {
  if (getLang() === 'fr' || !props || (typeof type === 'string' && RAW.has(type))) return props;
  if (props['data-notranslate'] !== undefined) return props;
  let p = props;
  const children = trChildren(props.children);
  if (children !== props.children) p = { ...p, children };
  for (const a of ATTRS) {
    const v = props[a];
    if (typeof v === 'string') { const t = tr(v); if (t !== v) { if (p === props) p = { ...p }; p[a] = t; } }
  }
  // Séries et axes des graphiques Recharts : « name » (légende, infobulle) et label { value }
  if (typeof type !== 'string' && CHART.has(type?.displayName)) {
    for (const a of ['name', 'unit']) {
      const v = props[a];
      if (typeof v === 'string') { const t = tr(v); if (t !== v) { if (p === props) p = { ...p }; p[a] = t; } }
    }
    // graduations des axes (catégories : wilayas, végétations, statuts…), dessinées par Recharts lui-même
    if (/Axis$/.test(type.displayName)) {
      const f = props.tickFormatter;
      if (p === props) p = { ...p };
      p.tickFormatter = (v: any, i: number) => { const x = f ? f(v, i) : v; return typeof x === 'string' ? tr(x) : x; };
    }
    const l = props.label;
    if (l && typeof l === 'object' && typeof l.value === 'string') { const t = tr(l.value); if (t !== l.value) { if (p === props) p = { ...p }; p.label = { ...l, value: t }; } }
  }
  // infobulle des graphiques : titre (catégorie) traduit
  if (typeof type !== 'string' && type?.displayName === 'Tooltip') {
    const f = props.labelFormatter;
    if (p === props) p = { ...p };
    p.labelFormatter = (v: any, payload: any) => { const x = f ? f(v, payload) : v; return typeof x === 'string' ? tr(x) : x; };
  }
  return p;
}

export function jsx(type: any, props: any, key?: any) { return R.jsx(type, translateProps(type, props), key); }
export function jsxs(type: any, props: any, key?: any) { return R.jsxs(type, translateProps(type, props), key); }
