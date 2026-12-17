/**
 * Extraction des textes affichés de l'interface (et des messages du serveur montrés à l'écran) pour la traduction.
 *
 *   node scripts/i18n/extract.mjs            → écrit frontend/src/i18n/textes-fr.json (liste triée)
 *   node scripts/i18n/extract.mjs --manquants → affiche les textes sans traduction arabe (ar/*.json)
 *   node scripts/i18n/extract.mjs --manquants --verifier → idem, code de sortie 1 s'il en reste (npm run i18n:check)
 *
 * Retenu : texte JSX ; chaînes des attributs title / placeholder / label / hint / alt / aria-label ; chaînes et
 * gabarits (`… ${x} …` → « … {0} … ») dans les fichiers d'interface ; messages d'erreur du serveur (HttpError) et
 * textes de « raison » / « avertissement » renvoyés à l'écran.
 * Écarté : classes CSS, chemins d'API, requêtes SQL, identifiants techniques, journaux du serveur.
 */
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.(tsx|ts)$/.test(e.name) && !/\.d\.ts$/.test(e.name) ? [path.join(d, e.name)] : []));
const LETTER = /[A-Za-zÀ-ÿœŒ]/;
const WORD = /[A-Za-zÀ-ÿœŒ]{3,}/;
// phrase française (accent ou mot-outil) : critère des textes du serveur et du moteur scientifique
const FRENCH = /[éèêàùçôîû]|\b(le|la|les|des|du|une|pas|est|sur|pour|avec|sans|non|aucun|aucune|de|et|au|aux|en)\b/i;
const ATTRS = new Set(['title', 'placeholder', 'label', 'hint', 'alt', 'aria-label', 'caption', 'subtitle', 'empty', 'confirmText', 'sub', 'k']);
// séries Recharts : l'attribut name est affiché (légende, infobulle)
const CHART = new Set(['Bar', 'Line', 'Area', 'Scatter', 'Pie', 'Radar', 'XAxis', 'YAxis', 'ReferenceLine', 'ReferenceArea']);
const SKIP_ATTRS = new Set(['className', 'class', 'href', 'to', 'src', 'id', 'key', 'type', 'name', 'accept', 'value', 'dataKey', 'stroke', 'fill', 'role', 'method', 'path', 'target', 'rel', 'mode', 'variant', 'size', 'kind', 'icon', 'lang', 'dir', 'step', 'min', 'max', 'list', 'autoComplete', 'inputMode', 'pattern', 'layout', 'unit', 'tickFormatter', 'stackId']);

/** Chaîne qui ressemble à du texte destiné à l'utilisateur. */
export function looksLikeText(s) {
  const t = s.trim();
  if (t.length < 2 || !WORD.test(t)) return false;
  if (/^(\/|https?:|rtsp:|data:|#|\.(?!\s)|@)/.test(t)) return false;                       // chemins, URL
  if (/^[a-z0-9_]+$/.test(t)) return false;                                            // identifiants (statut, clé)
  if (/^[a-z0-9_.-]+(\.[a-z0-9_-]+)+$/i.test(t)) return false;                         // noms de permissions, fichiers
  if (/^(SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP|BEGIN|COMMIT)\b/i.test(t)) return false;
  // classes CSS (Tailwind) : uniquement des jetons techniques
  if (t.split(/\s+/).every((w) => /^(!?-?[a-z0-9]+([-:/.[\]%#()]|[a-z0-9])*|[a-z]+:[a-z0-9-[\]/.]+)$/.test(w) && /-|:|\[/.test(w) || /^(flex|grid|block|hidden|inline|relative|absolute|fixed|sticky|rounded|border|shadow|truncate|underline|italic|uppercase|ms|me|mx|my|grow|shrink|transition|sr-only|tabular-nums|font-mono|whitespace-nowrap)$/.test(w))) return false;
  if (/^[A-Z0-9_]+$/.test(t)) return false;                                            // constantes
  if (/^[a-z]+[A-Z][A-Za-z]*$/.test(t)) return false;                                  // clés camelCase (i18n, propriétés)
  if (/^(rgba?|hsla?)\(|\d+px\b|^--|sans-serif|monospace/.test(t)) return false;           // styles, options de ligne de commande
  if (/^(inside|outside)[A-Z]|^(top|bottom|left|right|center|middle|start|end)$/.test(t)) return false;
  if (/^\$?\{?\d/.test(t) && !/[a-zà-ÿ]{3}/i.test(t.replace(/\{\d+\}/g, ''))) return false;
  return LETTER.test(t);
}

function templatePattern(n) {
  let out = n.head.text;
  n.templateSpans.forEach((s, i) => { out += `{${i}}` + s.literal.text; });
  return out;
}

function extractFile(file, opts) {
  const src = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out = new Map();
  const add = (t, n) => {
    const k = t.replace(/\s+/g, ' ').trim();
    if (!looksLikeText(k)) return;
    if (!out.has(k)) out.set(k, `${path.relative(root, file)}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
  };
  const inSkippedAttr = (n) => {
    for (let p = n.parent; p; p = p.parent) {
      if (ts.isJsxAttribute(p)) return SKIP_ATTRS.has(p.name.getText()) || /^on[A-Z]/.test(p.name.getText());
      if (ts.isCallExpression(p)) {
        const c = p.expression.getText();
        if (/^(cx|clsx|classNames|api|fetch|query|one|tx|console\.\w+|URLSearchParams|new URL|navigate|nav|localStorage\.\w+|sessionStorage\.\w+|JSON\.\w+|require|import|setTimeout|emit|audit|getSetting|requirePerm|requireAnyPerm|science|scienceUploadFile|scienceDelete|parse|z\.\w+|\w+\.(regex|startsWith|endsWith|includes|split|replace|match|test|padStart|toLocaleString|toLocaleDateString|toLocaleTimeString))$/.test(c)) return true;
      }
      if (ts.isJsxExpression(p) || ts.isJsxElement(p) || ts.isBlock(p) || ts.isSourceFile(p)) return false;
    }
    return false;
  };
  const inLog = (n) => {
    for (let p = n.parent; p && !ts.isSourceFile(p); p = p.parent)
      if (ts.isCallExpression(p) && /^(console\.\w+|log\w*|logger\.\w+|\w*[lL]og\.\w+|process\.stdout\.write|process\.stderr\.write)$/.test(p.expression.getText())) return true;
    return false;
  };
  const visit = (n) => {
    if (opts.ui) {
      if (ts.isJsxText(n)) add(n.text, n);
      else if (ts.isJsxAttribute(n) && n.initializer && ts.isStringLiteral(n.initializer) && (ATTRS.has(n.name.getText())
        || (n.name.getText() === 'name' && CHART.has(n.parent.parent.tagName?.getText())))) add(n.initializer.text, n);
      else if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && !ts.isImportDeclaration(n.parent) && !ts.isExportDeclaration(n.parent)
        && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n) && !ts.isElementAccessExpression(n.parent) && !ts.isLiteralTypeNode(n.parent)
        && !(ts.isJsxAttribute(n.parent) && !ATTRS.has(n.parent.name.getText())) && !inSkippedAttr(n)
        && !(ts.isBinaryExpression(n.parent) && /^(===|!==|==|!=)$/.test(n.parent.operatorToken.getText()))
        && !ts.isCaseClause(n.parent)) add(n.text, n);
      else if (ts.isTemplateExpression(n) && !inSkippedAttr(n)) add(templatePattern(n), n);
    } else {
      // serveur : messages qui partent vers l'écran
      if (ts.isNewExpression(n) && /HttpError|ScienceUnavailable/.test(n.expression.getText()) && n.arguments?.[1]) {
        const a = n.arguments[1];
        if (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) add(a.text, a);
        else if (ts.isTemplateExpression(a)) add(templatePattern(a), a);
        else if (ts.isConditionalExpression(a)) for (const b of [a.whenTrue, a.whenFalse]) { if (ts.isStringLiteral(b)) add(b.text, b); else if (ts.isTemplateExpression(b)) add(templatePattern(b), b); }
      }
      if (ts.isPropertyAssignment(n) && /^(raison|methode|detail|avertissement|carte|note|message|statut_texte|titre|label|libelle)$/.test(n.name.getText())) {
        const a = n.initializer;
        if (ts.isStringLiteral(a)) add(a.text, a); else if (ts.isTemplateExpression(a)) add(templatePattern(a), a);
      }
      if (ts.isCallExpression(n) && /\.push$/.test(n.expression.getText()) && /avertissements|warnings|parts|raisons|notes|limites|caveats|manque/.test(n.expression.getText())) {
        for (const a of n.arguments) { if (ts.isStringLiteral(a)) add(a.text, a); else if (ts.isTemplateExpression(a)) add(templatePattern(a), a); }
      }
      // toute autre phrase en français renvoyée par le serveur (hypothèses, libellés, conditions de licence…),
      // hors journaux, SQL et comparaisons
      const frText = (t) => FRENCH.test(t) && !/\b(FROM|WHERE|JOIN|SET|VALUES|CASE WHEN|COALESCE|json_build_\w+)\b|', t\./.test(t);
      if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && frText(n.text) && !inLog(n)
        && !ts.isImportDeclaration(n.parent) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)
        && !(ts.isBinaryExpression(n.parent) && /^(===|!==|==|!=)$/.test(n.parent.operatorToken.getText()))) add(n.text, n);
      else if (ts.isTemplateExpression(n) && frText(templatePattern(n)) && !inLog(n)) add(templatePattern(n), n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Dictionnaire arabe : réunion des fichiers frontend/src/i18n/ar/*.json. */
export function loadAr() {
  const dir = path.join(root, 'frontend/src/i18n/ar');
  if (!fs.existsSync(dir)) return {};
  return Object.assign({}, ...fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))));
}

export function extractAll() {
  const all = new Map();
  for (const f of walk(path.join(root, 'frontend/src'))) {
    if (/\/i18n\//.test(f)) continue;
    for (const [k, v] of extractFile(f, { ui: true })) if (!all.has(k)) all.set(k, v);
  }
  for (const f of walk(path.join(root, 'backend/src'))) {
    // données de démonstration, outils en ligne de commande : pas affichés comme textes d'interface
    if (/\/database\//.test(f) || /\/tests?\//.test(f)) continue;
    for (const [k, v] of extractFile(f, { ui: false })) if (!all.has(k)) all.set(k, v);
  }
  for (const f of walk(path.join(root, 'shared/src'))) for (const [k, v] of extractFile(f, { ui: false })) if (!all.has(k)) all.set(k, v);
  // moteur scientifique (Python) : avertissements et hypothèses renvoyés avec les résultats
  try {
    const py = JSON.parse(execFileSync('python3', [path.join(root, 'scripts/i18n/textes_py.py'), path.join(root, 'scientific')], { encoding: 'utf8', maxBuffer: 32 << 20 }));
    for (const [k, v] of Object.entries(py)) { const t = k.replace(/\s+/g, ' ').trim(); if (looksLikeText(t) && !all.has(t)) all.set(t, v); }
  } catch (e) { console.error('Textes du moteur scientifique non lus :', e.message); }
  return all;
}

if (process.argv[1] && process.argv[1].endsWith('extract.mjs')) {
  const all = extractAll();
  const keys = [...all.keys()].sort((a, b) => a.localeCompare(b, 'fr'));
  const ar = loadAr();
  if (process.argv.includes('--manquants')) {
    const miss = keys.filter((k) => !ar[k]);
    if (process.argv.includes('--json')) console.log(JSON.stringify(Object.fromEntries(miss.map((k) => [k, all.get(k)])), null, 1));
    else for (const k of miss) console.log(`${all.get(k)}\t${k}`);
    console.error(`${miss.length} texte(s) sans traduction sur ${keys.length}`);
    // --verifier : échec (code 1) s'il reste un texte non traduit, pour l'intégration continue
    if (process.argv.includes('--verifier') && miss.length) process.exitCode = 1;
  } else {
    fs.writeFileSync(path.join(root, 'frontend/src/i18n/textes-fr.json'), JSON.stringify(Object.fromEntries(keys.map((k) => [k, all.get(k)])), null, 1) + '\n');
    console.log(`${keys.length} textes extraits (interface et messages du serveur)`);
  }
}
