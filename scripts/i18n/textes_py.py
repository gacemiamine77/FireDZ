"""Textes en français du moteur scientifique (Python) susceptibles d'apparaître à l'écran.

Utilisé par scripts/i18n/extract.mjs : écrit sur la sortie standard un objet JSON
{texte: "fichier:ligne"}. Les f-strings deviennent des gabarits « … {0} … ».
Écartés : docstrings, tests, journaux (logging, print), SQL.
"""
import ast
import json
import pathlib
import re
import sys

FR = re.compile(r"[éèêàùçôîû]|\b(le|la|les|des|du|une|pas|est|sur|pour|avec|sans|non|aucun|aucune|de|et|au|aux|en)\b", re.I)
LOG = re.compile(r"^(print|log\w*|logger\.\w+|logging\.\w+|\w*log\.\w+)$")


def call_name(node: ast.AST) -> str:
    f = node.func if isinstance(node, ast.Call) else None
    if isinstance(f, ast.Name):
        return f.id
    if isinstance(f, ast.Attribute):
        base = f.value.id if isinstance(f.value, ast.Name) else ''
        return f"{base}.{f.attr}" if base else f.attr
    return ''


def main(root: str) -> None:
    out: dict[str, str] = {}
    for f in sorted(pathlib.Path(root).rglob('*.py')):
        if 'tests' in f.parts:
            continue
        tree = ast.parse(f.read_text(encoding='utf-8'))
        skip: set[int] = set()
        for n in ast.walk(tree):
            # docstrings
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Module)) and n.body:
                first = n.body[0]
                if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant):
                    skip.add(id(first.value))
            # journaux : tout ce qui est passé à print / logging
            if isinstance(n, ast.Call) and LOG.match(call_name(n)):
                for sub in ast.walk(n):
                    skip.add(id(sub))
        for n in ast.walk(tree):
            if id(n) in skip:
                continue
            s = None
            if isinstance(n, ast.JoinedStr):
                parts, k = [], 0
                for v in n.values:
                    if isinstance(v, ast.Constant):
                        parts.append(str(v.value))
                        skip.add(id(v))
                    else:
                        parts.append('{%d}' % k)
                        k += 1
                s = ''.join(parts)
            elif isinstance(n, ast.Constant) and isinstance(n.value, str):
                s = n.value
            if not s or len(s.strip()) < 4 or '\n' in s.strip() or not FR.search(s):
                continue
            if re.match(r'^\s*(SELECT|INSERT|UPDATE|WITH|CREATE|DELETE)\b', s, re.I):
                continue
            out.setdefault(s.strip(), f"{f.relative_to(pathlib.Path(root).parent)}:{n.lineno}")
    json.dump(out, sys.stdout, ensure_ascii=False)


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'scientific')
