"""
Probabilité JOURNALIÈRE d'éclosion par cellule (modèle espace-temps, calibré).

Unité statistique : couple (cellule, jour). Étiquette : au moins un départ de feu connu dans la cellule ce jour-là.
- Positifs : tous les départs connus (saison choisie).
- Témoins : couples (cellule, jour) tirés au hasard dans la même saison, sans départ connu (cas-témoins,
  « temoins_par_feu » par départ). La fraction d'échantillonnage f des témoins est connue : la probabilité
  calibrée sur l'échantillon est ramenée à l'échelle réelle par correction de prévalence
      cote_réelle = cote_échantillon × f.
- Variables : facteurs statiques (grilles précalculées), facteurs du jour (FWI, ISI, DC, jours sans pluie
  interpolés depuis les stations ; calendrier ; périodes agricoles par wilaya), historique STRICTEMENT antérieur
  à l'année de l'échantillon (pas de fuite).
- Validation : temporelle (dernière année tenue à l'écart) et spatiale (blocs de 1°). Calibration contrôlée
  par le rapport départs attendus / observés sur l'année de test et un diagramme de fiabilité.
- Diagnostics : importance par permutation, comparaison avec / sans facteur, colinéarité, suspicion de fuite.
"""
from __future__ import annotations

import math
import time
from datetime import date, datetime, timedelta
from pathlib import Path

import numpy as np

from .susceptibility import _importance, make_model

MODELS_DIR = Path(__file__).resolve().parents[1] / "models"
KX0 = 111320.0


# ------------------------------------------------------------------------------------------- grille
def cell_lonlat(grid: dict, idx: np.ndarray):
    r, c = np.divmod(idx, grid["ncols"])
    lon = grid["west"] + (c + 0.5) * grid["step"]
    lat = grid["south"] + (grid["nrows"] - r - 0.5) * grid["step"]
    return lon, lat


def _d(s: str) -> date:
    return date.fromisoformat(s[:10])


# ------------------------------------------------------------------------------------------- variables du jour
class DayContext:
    """Données communes au calcul des variables dynamiques."""

    def __init__(self, payload: dict):
        self.grid = payload["grid"]
        met = payload.get("meteo") or {}
        self.st_xy = np.array(met.get("stations") or [], dtype=float).reshape(-1, 2)
        self.met_rows = met.get("jours") or {}          # date -> [[i_station, fwi, isi, dc, jours_sans_pluie], …]
        cal = payload.get("calendrier") or {}
        self.feries_dates = {f for f in cal.get("feries", []) if len(f) == 10}
        self.feries_md = {f for f in cal.get("feries", []) if len(f) == 5}
        self.agri = {int(k): v for k, v in (cal.get("agricole") or {}).items()}
        self.wilaya = np.array([(-1 if w is None else w) for w in (payload.get("wilayas") or [])], dtype=int)
        self.fires = [(int(f["idx"]), _d(f["date"])) for f in payload.get("fires") or []]
        self.rayon_hist = float(payload.get("rayon_historique_m", 10000))
        self._fire_xy = None

    # IDW (puissance 2, ≤ 150 km) des valeurs des stations du jour
    def meteo(self, var_i: int, dates: list[str], lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
        out = np.full(len(lon), np.nan)
        if not len(self.st_xy):
            return out
        kx = KX0 * math.cos(math.radians(35.5))
        for d in set(dates):
            rows = self.met_rows.get(d)
            if not rows:
                continue
            sel = np.array([i for i, x in enumerate(dates) if x == d])
            arr = np.array([[r[0], r[var_i]] for r in rows if r[var_i] is not None], dtype=float)
            if not len(arr):
                continue
            sx, sy = self.st_xy[arr[:, 0].astype(int), 0], self.st_xy[arr[:, 0].astype(int), 1]
            dx = (lon[sel, None] - sx[None, :]) * kx
            dy = (lat[sel, None] - sy[None, :]) * 110574.0
            dist = np.maximum(1000.0, np.hypot(dx, dy))
            w = np.where(dist <= 150000, 1 / dist ** 2, 0.0)
            sw = w.sum(axis=1)
            vals = (w * arr[None, :, 1]).sum(axis=1)
            out[sel] = np.where(sw > 0, vals / np.where(sw > 0, sw, 1), np.nan)
        return out

    def in_period(self, idx: np.ndarray, dates: list[str], key: str) -> np.ndarray:
        out = np.zeros(len(idx))
        if not self.agri or not len(self.wilaya):
            return np.full(len(idx), np.nan)
        for i, (c, d) in enumerate(zip(idx, dates)):
            cal = self.agri.get(int(self.wilaya[c])) if c < len(self.wilaya) else None
            if not cal or not cal.get(f"{key}_debut") or not cal.get(f"{key}_fin"):
                out[i] = np.nan
                continue
            md, a, b = d[5:10], cal[f"{key}_debut"], cal[f"{key}_fin"]
            out[i] = 1.0 if (a <= md <= b if a <= b else (md >= a or md <= b)) else 0.0
        return out

    def history(self, idx: np.ndarray, dates: list[str]) -> np.ndarray:
        """Départs connus dans le rayon, AVANT l'année de l'échantillon, par année antérieure disponible."""
        if self._fire_xy is None:
            fl, fa = cell_lonlat(self.grid, np.array([f[0] for f in self.fires] or [0]))
            self._fire_xy = (np.asarray(fl), np.asarray(fa), np.array([f[1].year for f in self.fires] or [0]))
        fx, fy, fyear = self._fire_xy
        if not self.fires:
            return np.full(len(idx), np.nan)
        first = int(fyear.min())
        lon, lat = cell_lonlat(self.grid, idx)
        kx = KX0 * math.cos(math.radians(35.5))
        out = np.full(len(idx), np.nan)
        years = np.array([int(d[:4]) for d in dates])
        for y in set(years.tolist()):
            if y <= first:
                continue  # aucune année antérieure : pas de valeur (l'échantillon est écarté si ce facteur est retenu)
            sel = np.where(years == y)[0]
            prior = fyear < y
            if not prior.any():
                out[sel] = 0.0
                continue
            dx = (lon[sel, None] - fx[None, prior]) * kx
            dy = (lat[sel, None] - fy[None, prior]) * 110574.0
            out[sel] = (np.hypot(dx, dy) <= self.rayon_hist).sum(axis=1) / (y - first)
        return out


def features_for(ctx: DayContext, payload: dict, idx: np.ndarray, dates: list[str], names: list[str]) -> np.ndarray:
    static = payload.get("statiques") or {}
    dyn = {d["code"]: d for d in payload.get("dynamiques") or []}
    lon, lat = cell_lonlat(ctx.grid, idx)
    cols = []
    for n in names:
        if n in static:
            arr = np.array([np.nan if v is None else v for v in static[n]], dtype=float)
            cols.append(arr[idx])
            continue
        d = dyn[n]
        t, v = d["source"]["type"], d["source"].get("variable")
        if t == "meteo":
            cols.append(ctx.meteo({"fwi": 1, "isi": 2, "dc": 3, "jours_sans_pluie": 4}[v], dates, lon, lat))
        elif t == "calendrier" and v == "mois":
            cols.append(np.array([int(x[5:7]) for x in dates], dtype=float))
        elif t == "calendrier" and v == "fin_de_semaine":
            cols.append(np.array([1.0 if _d(x).weekday() in (4, 5) else 0.0 for x in dates]))
        elif t == "calendrier" and v == "jour_ferie":
            cols.append(np.array([1.0 if (x[:10] in ctx.feries_dates or x[5:10] in ctx.feries_md) else 0.0 for x in dates]))
        elif t == "calendrier" and v in ("moisson", "ecobuage"):
            cols.append(ctx.in_period(idx, dates, v))
        elif t == "historique":
            cols.append(ctx.history(idx, dates))
        else:
            raise ValueError(f"Facteur dynamique non pris en charge : {n} ({t}/{v})")
    return np.column_stack(cols) if cols else np.zeros((len(idx), 0))


# ------------------------------------------------------------------------------------------- échantillon
def season_days(years: list[int], months: list[int]) -> list[str]:
    out = []
    for y in years:
        d = date(y, 1, 1)
        while d.year == y:
            if d.month in months:
                out.append(d.isoformat())
            d += timedelta(days=1)
    return out


def build_sample(payload: dict, seed: int = 0):
    rng = np.random.default_rng(seed)
    months = payload.get("mois_saison") or list(range(1, 13))
    mask = np.array(payload["cellules"], dtype=int)
    mask_set = set(mask.tolist())
    fires = [(int(f["idx"]), f["date"][:10]) for f in payload.get("fires") or []
             if int(f["idx"]) in mask_set and int(f["date"][5:7]) in months]
    pos = sorted(set(fires))
    years = sorted({int(d[:4]) for _, d in pos})
    days = season_days(years, months)
    n_neg = int(payload.get("temoins_par_feu", 20)) * len(pos)
    pos_set = set(pos)
    neg = set()
    tries = 0
    while len(neg) < n_neg and tries < n_neg * 20:
        tries += 1
        c = int(mask[rng.integers(len(mask))])
        d = days[rng.integers(len(days))]
        if (c, d) not in pos_set:
            neg.add((c, d))
    neg = sorted(neg)
    population = len(mask) * len(days)
    f = len(neg) / max(1, population - len(pos))
    idx = np.array([c for c, _ in pos] + [c for c, _ in neg], dtype=int)
    dates = [d for _, d in pos] + [d for _, d in neg]
    y = np.array([1] * len(pos) + [0] * len(neg))
    return idx, dates, y, {"positifs": len(pos), "temoins": len(neg), "jours_saison": len(days), "cellules": len(mask),
                           "population_cellules_jours": population, "fraction_temoins": f, "annees": years, "mois": months}


def prior_correct(p: np.ndarray, f: float) -> np.ndarray:
    """Probabilité à l'échelle réelle à partir de la probabilité calibrée sur l'échantillon cas-témoins."""
    p = np.clip(p, 1e-9, 1 - 1e-9)
    odds = p / (1 - p) * f
    return odds / (1 + odds)


def _auc(y, p):
    from sklearn.metrics import average_precision_score, roc_auc_score
    if len(set(y.tolist())) < 2:
        return None, None
    return round(float(roc_auc_score(y, p)), 4), round(float(average_precision_score(y, p)), 4)


def _calibrated(algo: str, X, y, seed=0):
    from sklearn.calibration import CalibratedClassifierCV
    pw = float((len(y) - y.sum()) / max(1, y.sum()))
    method = "isotonic" if y.sum() >= 200 else "sigmoid"
    cv = int(max(2, min(3, y.sum())))
    return CalibratedClassifierCV(make_model(algo, pw, seed), method=method, cv=cv).fit(X, y), method


class Imputer:
    def __init__(self, X):
        self.med = np.nanmedian(X, axis=0)
        self.med = np.where(np.isfinite(self.med), self.med, 0.0)

    def __call__(self, X):
        X = X.copy()
        bad = ~np.isfinite(X)
        X[bad] = np.take(self.med, np.where(bad)[1])
        return X


def _reliability(y, p_sample, bins=8):
    q = np.quantile(p_sample, np.linspace(0, 1, bins + 1))
    out = []
    for i in range(bins):
        sel = (p_sample >= q[i]) & ((p_sample <= q[i + 1]) if i == bins - 1 else (p_sample < q[i + 1]))
        if sel.sum():
            out.append({"prevu": round(float(p_sample[sel].mean()), 4), "observe": round(float(y[sel].mean()), 4), "n": int(sel.sum())})
    return out


def _expected_observed(y, p_true, f):
    """Départs attendus sur la population (pondération 1 pour les positifs, 1/f pour les témoins) vs observés."""
    w = np.where(y == 1, 1.0, 1.0 / f)
    e = float((w * p_true).sum())
    o = float(y.sum())
    return {"attendus": round(e, 1), "observes": int(o), "rapport": round(e / o, 3) if o else None}


# ------------------------------------------------------------------------------------------- apprentissage
def train(payload: dict) -> dict:
    t0 = time.time()
    import joblib
    from sklearn.model_selection import GroupKFold

    algos = payload.get("algorithms") or ["logreg", "random_forest", "xgboost", "lightgbm"]
    ctx = DayContext(payload)
    idx, dates, y, sample = build_sample(payload, int(payload.get("seed", 0)))
    if sample["positifs"] < 20:
        raise ValueError(f"Trop peu de départs de feu datés dans la saison choisie ({sample['positifs']}) : au moins 20 sont nécessaires.")
    if len(sample["annees"]) < 2:
        raise ValueError("Au moins 2 années de départs de feu sont nécessaires (validation temporelle).")
    names = list((payload.get("statiques") or {}).keys()) + [d["code"] for d in payload.get("dynamiques") or []]
    if not names:
        raise ValueError("Aucun facteur sélectionné.")
    X = features_for(ctx, payload, idx, dates, names)
    notes, warnings = [], []
    # historique : la première année n'a pas d'antériorité → écartée
    if "feux_anterieurs" in names:
        j = names.index("feux_anterieurs")
        keep = np.isfinite(X[:, j])
        if (~keep).any():
            notes.append(f"Historique : {int((~keep).sum())} échantillon(s) de la première année écartés (pas d'années antérieures).")
            idx, y, X = idx[keep], y[keep], X[keep]
            dates = [d for d, k in zip(dates, keep) if k]
    # couverture et variance
    dropped = {}
    for j, n in enumerate(list(names)):
        cov = float(np.isfinite(X[:, j]).mean())
        col = X[:, j][np.isfinite(X[:, j])]
        if cov < 0.6:
            dropped[n] = f"donnée disponible pour {round(cov * 100)} % des échantillons seulement"
        elif col.size and np.nanstd(col) == 0:
            dropped[n] = "valeur constante (ex. calendrier non saisi, couche vide)"
    if dropped:
        keepj = [j for j, n in enumerate(names) if n not in dropped]
        X = X[:, keepj]
        names = [names[j] for j in keepj]
    if not names:
        raise ValueError(f"Tous les facteurs ont été écartés : {dropped}")
    imp = Imputer(X)
    Xi = imp(X)
    # fraction d'échantillonnage des témoins : inchangée par le retrait éventuel d'une année entière (tirage uniforme)
    f = sample["fraction_temoins"]
    # ---- colinéarité (Spearman)
    from scipy.stats import spearmanr
    colin = []
    if len(names) > 1:
        rho = spearmanr(Xi).correlation
        rho = np.atleast_2d(rho)
        for a in range(len(names)):
            for b in range(a + 1, len(names)):
                if np.isfinite(rho[a, b]) and abs(rho[a, b]) >= 0.85:
                    colin.append({"a": names[a], "b": names[b], "rho": round(float(rho[a, b]), 3)})
    if colin:
        warnings.append(f"{len(colin)} paire(s) de facteurs très corrélés (|ρ| ≥ 0,85) : ils disent la même chose, garder le plus fiable.")
    # ---- suspicion de fuite
    from sklearn.metrics import roc_auc_score
    leaks = []
    for j, n in enumerate(names):
        if np.std(Xi[:, j]) > 0:
            a = roc_auc_score(y, Xi[:, j])
            a = max(a, 1 - a)
            if a >= 0.95:
                leaks.append({"facteur": n, "auc_seul": round(float(a), 3)})
    flagged = [d["code"] for d in payload.get("derives_des_feux") or [] if d["code"] in names and d["code"] != "feux_anterieurs"]
    if leaks:
        warnings.append("Suspicion de fuite : " + ", ".join(f"{l['facteur']} sépare presque parfaitement feux et témoins (AUC seul {l['auc_seul']})" for l in leaks)
                        + ". Vérifier que ce facteur n'est pas construit à partir des feux eux-mêmes ou de données postérieures.")
    if flagged:
        warnings.append(f"Facteurs construits à partir des incendies : {', '.join(flagged)} – risque de fuite si leurs données couvrent les années d'apprentissage.")
    # ---- découpages
    years = np.array([int(d[:4]) for d in dates])
    test_year = int(years.max())
    tr, te = years < test_year, years == test_year
    groups = (np.floor(cell_lonlat(ctx.grid, idx)[0]) * 100 + np.floor(cell_lonlat(ctx.grid, idx)[1])).astype(int)
    n_blocks = len(set(groups[y == 1].tolist()))

    def evaluate(algo, cols):
        Xc = Xi[:, cols]
        res = {}
        if y[tr].sum() >= 10 and y[te].sum() >= 3:
            m, method = _calibrated(algo, Xc[tr], y[tr])
            p = m.predict_proba(Xc[te])[:, 1]
            auc, pr = _auc(y[te], p)
            pt = prior_correct(p, f)
            res["temporelle"] = {"annee_test": test_year, "auc_roc": auc, "auc_pr": pr, "positifs_test": int(y[te].sum()),
                                 "calibration": method, "fiabilite": _reliability(y[te], p), **_expected_observed(y[te], pt, f)}
            res["_model_te"] = (m, p)
        else:
            res["temporelle"] = {"auc_roc": None, "remarque": "trop peu de départs l'année de test ou avant"}
        if n_blocks >= 3:
            oof = np.zeros(len(y))
            k = min(5, n_blocks)
            for a, b in GroupKFold(n_splits=k).split(Xc, y, groups):
                if y[a].sum() < 5 or len(set(y[a].tolist())) < 2:
                    continue
                pw = float((len(a) - y[a].sum()) / max(1, y[a].sum()))
                oof[b] = make_model(algo, pw).fit(Xc[a], y[a]).predict_proba(Xc[b])[:, 1]
            auc, pr = _auc(y, oof)
            res["spatiale"] = {"auc_roc": auc, "auc_pr": pr, "plis": k}
        else:
            res["spatiale"] = {"auc_roc": None, "remarque": "trop peu de blocs de 1° avec des départs"}
        return res

    allc = list(range(len(names)))
    results, best = [], None
    for algo in algos:
        ev = evaluate(algo, allc)
        model_te = ev.pop("_model_te", None)
        # discrimination (AUC temporelle + spatiale) ET calibration (départs attendus / observés proches de 1)
        ratio = ev["temporelle"].get("rapport")
        score = (ev["temporelle"].get("auc_roc") or 0) + (ev["spatiale"].get("auc_roc") or 0) - (0.2 * abs(math.log(ratio)) if ratio else 0)
        ev["score_selection"] = round(score, 4)
        results.append({"algorithm": algo, "metrics": ev, "_te": model_te})
        if best is None or score > best[0]:
            best = (score, algo)
    best_algo = best[1]
    best_res = next(r for r in results if r["algorithm"] == best_algo)
    # ---- importance par permutation (année de test, modèle retenu)
    perm = {}
    if best_res["_te"] is not None:
        m, p0 = best_res["_te"]
        auc0 = roc_auc_score(y[te], p0)
        rng = np.random.default_rng(1)
        Xt = Xi[te]
        for j, n in enumerate(names):
            drops = []
            for _ in range(5):
                Xp = Xt.copy()
                Xp[:, j] = rng.permutation(Xp[:, j])
                drops.append(auc0 - roc_auc_score(y[te], m.predict_proba(Xp)[:, 1]))
            perm[n] = {"baisse_auc": round(float(np.mean(drops)), 4), "ecart_type": round(float(np.std(drops)), 4)}
    for r in results:
        r.pop("_te", None)
    # ---- comparaison avec / sans
    ablation = []
    ref = best_res["metrics"]
    for n in payload.get("comparer") or []:
        if n not in names:
            ablation.append({"facteur": n, "remarque": "absent du modèle (écarté ou non sélectionné)"})
            continue
        cols = [j for j, x in enumerate(names) if x != n]
        if not cols:
            continue
        ev = evaluate(best_algo, cols)
        ev.pop("_model_te", None)
        def delta(k):
            a, b = ref[k].get("auc_roc"), ev[k].get("auc_roc")
            return None if a is None or b is None else round(a - b, 4)
        ablation.append({"facteur": n, "gain_auc_temporel": delta("temporelle"), "gain_auc_spatial": delta("spatiale"),
                         "verdict": _verdict(delta("temporelle"), delta("spatiale"))})
    # ---- modèle final
    final, method = _calibrated(best_algo, Xi, y)
    base_tree = make_model(best_algo, float((len(y) - y.sum()) / max(1, y.sum()))).fit(Xi, y)
    importance = _importance(base_tree, best_algo, Xi, names)
    stamp = datetime.utcnow().strftime("%Y%m%d%H%M%S")
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    artifact = MODELS_DIR / f"eclosion_{best_algo}_{stamp}.joblib"
    p_all = prior_correct(final.predict_proba(Xi)[:, 1], f)
    w = np.where(y == 1, 1.0, 1.0 / f)
    base_rate = float((w * p_all).sum() / w.sum())   # probabilité moyenne (cellule, jour de saison)
    joblib.dump({"model": final, "features": names, "imputer_median": imp.med, "fraction_temoins": f, "algo": best_algo,
                 "base_rate": base_rate, "mois_saison": sample["mois"], "trained_at": stamp}, artifact, compress=3)
    return {
        "best_algorithm": best_algo, "features": names, "ecartes": dropped, "models": results,
        "permutation": perm, "importance": importance, "comparaison": ablation, "colinearite": colin, "fuites": leaks,
        "avertissements": warnings, "notes": notes, "artifact": str(artifact.relative_to(MODELS_DIR.parent)),
        "base_rate": base_rate, "calibration": method,
        "summary": {**{k: v for k, v in sample.items() if k != "fraction_temoins"}, "fraction_temoins": f,
                    "probabilite_moyenne_cellule_jour": base_rate, "duree_s": round(time.time() - t0, 1)},
    }


def _verdict(dt, ds):
    vals = [v for v in (dt, ds) if v is not None]
    if not vals:
        return "non évaluable"
    m = sum(vals) / len(vals)
    return "utile" if m >= 0.01 else "neutre" if m > -0.005 else "nuisible (à retirer)"


# ------------------------------------------------------------------------------------------- prévision
def predict(payload: dict) -> dict:
    """Probabilité d'éclosion de chaque cellule pour un jour donné."""
    import joblib
    obj = joblib.load(MODELS_DIR.parent / payload["artifact"])
    names = obj["features"]
    ctx = DayContext(payload)
    cells = np.array(payload["cellules"], dtype=int)
    day = payload["jour"][:10]
    dates = [day] * len(cells)
    X = features_for(ctx, payload, cells, dates, names)
    missing = {}
    for j, n in enumerate(names):
        cov = float(np.isfinite(X[:, j]).mean()) if len(cells) else 0.0
        if cov < 0.5 and n != "feux_anterieurs":
            missing[n] = round(cov, 2)
    if missing:
        return {"ok": False, "manque": missing}
    med = obj["imputer_median"]
    bad = ~np.isfinite(X)
    X[bad] = np.take(med, np.where(bad)[1])
    p = prior_correct(obj["model"].predict_proba(X)[:, 1], obj["fraction_temoins"])
    g = payload["grid"]
    values = [None] * (g["ncols"] * g["nrows"])
    for c, v in zip(cells.tolist(), p.tolist()):
        values[c] = round(float(v), 8)
    per_w = {}
    if len(ctx.wilaya):
        for c, v in zip(cells.tolist(), p.tolist()):
            w = int(ctx.wilaya[c]) if c < len(ctx.wilaya) else -1
            if w > 0:
                per_w[w] = per_w.get(w, 0.0) + v
    return {"ok": True, "values": values, "base_rate": obj["base_rate"], "attendus_wilaya": {k: round(v, 3) for k, v in per_w.items()},
            "attendus_total": round(float(p.sum()), 3), "imputees": {n: int(bad[:, j].sum()) for j, n in enumerate(names) if bad[:, j].any()}}
