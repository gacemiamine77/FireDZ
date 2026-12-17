// Comptage des textes français d'un dossier de sources (aide au chantier de traduction).
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';

const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.(tsx|ts)$/.test(e.name) ? [path.join(d, e.name)] : []));
const letters = /[a-zA-Zàâçéèêëîïôûùüÿœ]{2,}/;
const fixed = new Set();
const tpl = new Set();
for (const f of walk(process.argv[2])) {
  const sf = ts.createSourceFile(f, fs.readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true, f.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (n) => {
    if (ts.isJsxText(n)) { const t = n.text.replace(/\s+/g, ' ').trim(); if (letters.test(t)) fixed.add(t); }
    else if (ts.isStringLiteral(n) && letters.test(n.text) && /\s|[éèàçê]/.test(n.text) && !ts.isImportDeclaration(n.parent) && !/^(SELECT|INSERT|UPDATE|WITH|DELETE)/.test(n.text)) fixed.add(n.text);
    else if (ts.isTemplateExpression(n) && letters.test(n.head.text + n.templateSpans.map((s) => s.literal.text).join('')) && !/SELECT|INSERT|UPDATE/.test(n.head.text)) tpl.add(n.getText());
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
console.log(process.argv[2], '– textes fixes :', fixed.size, '| gabarits avec variables :', tpl.size);
