/// <reference types="vite/client" />
/**
 * Traduction à l'affichage : chaque texte rendu par React (texte des éléments, et attributs title, placeholder,
 * label, hint, alt, aria-label) est cherché dans le dictionnaire de la langue choisie. Les textes construits avec
 * des variables (« {0} station(s) ») sont reconnus par gabarit. Sans traduction, le texte français reste affiché.
 *
 * Dictionnaire : i18n/ar/*.json (clé = texte français exact, extrait par scripts/i18n/extract.mjs).
 */
// Dictionnaire arabe : fichiers ar/*.json (un par groupe d'écrans), réunis ici
const arParts = import.meta.glob('./ar/*.json', { eager: true, import: 'default' }) as Record<string, Record<string, string>>;
const ar: Record<string, string> = Object.assign({}, ...Object.keys(arParts).sort().map((k) => arParts[k]));

export type Lang = 'fr' | 'ar';
let current: Lang = 'fr';
export const getLang = () => current;
export function setRuntimeLang(l: Lang) { current = l; }

type Dict = Record<string, string>;
const DICTS: Record<Exclude<Lang, 'fr'>, Dict> = { ar: ar as Dict };

interface Compiled { exact: Map<string, string>; patterns: { re: RegExp; out: string; n: number }[]; cache: Map<string, string> }
const compiled = new Map<Lang, Compiled>();

const SEP = /( – | · | › | ; | \| | → )/;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function compile(l: Exclude<Lang, 'fr'>): Compiled {
  const d = DICTS[l];
  const exact = new Map<string, string>();
  const patterns: Compiled['patterns'] = [];
  for (const [k, v] of Object.entries(d)) {
    if (!v) continue;
    if (/\{\d+\}/.test(k)) {
      const parts = k.split(/\{(\d+)\}/);
      let src = '^';
      for (let i = 0; i < parts.length; i++) src += i % 2 ? '([\\s\\S]*?)' : esc(parts[i]);
      // un gabarit sans texte fixe significatif (« {0} : {1} ») ne sert pas
      if (parts.filter((_, i) => i % 2 === 0).join('').replace(/[\s:;,.()–-]/g, '').length < 3) continue;
      patterns.push({ re: new RegExp(src + '$'), out: v, n: (k.match(/\{\d+\}/g) ?? []).length });
    } else exact.set(k, v);
  }
  // gabarits les plus longs (les plus précis) d'abord
  patterns.sort((a, b) => b.re.source.length - a.re.source.length);
  return { exact, patterns, cache: new Map() };
}

/** Traduit un texte dans la langue courante (le texte original si aucune traduction). */
export function tr(s: string, lang: Lang = current): string {
  if (lang === 'fr' || !s || !/[A-Za-zÀ-ÿ]/.test(s)) return s;
  let c = compiled.get(lang);
  if (!c) { c = compile(lang as Exclude<Lang, 'fr'>); compiled.set(lang, c); }
  const hit = c.cache.get(s);
  if (hit !== undefined) return hit;
  const lead = s.match(/^\s*/)![0], trail = s.match(/\s*$/)![0];
  const core = s.trim().replace(/\s+/g, ' ');
  let out = c.exact.get(core);
  if (out === undefined && core.length < 600) {
    for (const p of c.patterns) {
      const m = core.match(p.re);
      if (!m) continue;
      out = p.out.replace(/\{(\d+)\}/g, (_x, i) => {
        const v = m[Number(i) + 1] ?? '';
        return v.trim() ? tr(v) : v; // une variable peut être elle-même un libellé connu (statut, type…) ou un gabarit
      });
      break;
    }
  }
  // Libellés composés (« 15 – Tizi Ouzou », « saisie › ONM › API », « a ; b ») : chaque morceau traduit séparément
  if (out === undefined && SEP.test(core) && !/[.!?] \S/.test(core)) {
    const parts = core.split(SEP);
    let hit = false;
    const tp = parts.map((x, i) => {
      if (i % 2) return x; // séparateur
      const t = x.trim() ? tr(x) : x;
      if (t !== x) hit = true;
      return t;
    });
    if (hit) out = tp.join('');
  }
  // Valeur + unité (« 9 980,5 ha », « 240 min », « 12 km/h »)
  if (out === undefined) {
    const u = core.match(/^([−+-]?[\d\s\u202f\u00a0.,]+)\s?(ha|km²|km\/h|km|m|mm|min|h|j|Mo|°C|hPa|MW|ha\/h|m\/min)$/);
    if (u) { const t = c.exact.get(u[2]); if (t) out = `\u2066${u[1].trim()}\u2069 ${t}`; } // nombre isolé : ses groupes de chiffres restent dans l'ordre
  }
  // Plusieurs phrases réunies : chacune traduite (au moins une doit l'être)
  if (out === undefined && /[.!?] \S/.test(core)) {
    const parts = core.split(/(?<=[.!?]) (?=\S)/);
    const tp = parts.map((x) => tr(x));
    if (tp.some((x, i) => x !== parts[i])) out = tp.join(' ');
  }
  // « (libellé) » et listes « a, b, c » de libellés connus (toutes les entrées doivent être traduites)
  if (out === undefined) {
    const m = core.match(/^\((.+)\)$/);
    if (m) { const t = tr(m[1]); if (t !== m[1]) out = `(${t})`; }
    else if (core.includes(', ')) {
      const parts = core.split(', ');
      const tp = parts.map((x) => tr(x));
      if (tp.every((x, i) => x !== parts[i])) out = tp.join('، ');
    }
  }
  const res = out === undefined ? s : lead + out + trail;
  if (c.cache.size < 20000) c.cache.set(s, res);
  return res;
}

/** Boîtes de dialogue du navigateur (confirm, prompt, alert) : message traduit dans la langue courante. */
if (typeof window !== 'undefined' && !(window as any).__fdzDialogs) {
  (window as any).__fdzDialogs = true;
  const { confirm, prompt, alert } = window;
  window.confirm = (m?: string) => confirm.call(window, m == null ? m : tr(String(m)));
  window.prompt = (m?: string, d?: string) => prompt.call(window, m == null ? m : tr(String(m)), d);
  window.alert = (m?: unknown) => alert.call(window, m == null ? m : tr(String(m)));
}

/** Taux de couverture d'une liste de textes (utilisé par le test de couverture). */
export function hasTranslation(s: string, lang: Exclude<Lang, 'fr'> = 'ar') {
  return tr(s, lang) !== s;
}
