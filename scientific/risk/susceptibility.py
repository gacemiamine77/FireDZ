"""
Susceptibilité spatiale à l'occurrence des incendies (probabilité relative d'éclosion).

Principes anti-fuite :
- la variable « densité d'incendies historiques » est toujours calculée sur une période ANTÉRIEURE
  aux étiquettes qu'elle sert à prédire ;
- validation spatiale par blocs de 1° (StratifiedGroupKFold) ;
- validation temporelle : apprentissage sur les premières années d'étiquettes, test sur les dernières.

Les scores produits ne sont PAS des probabilités calibrées (déséquilibre des classes, pondération).
"""
from __future__ import annotations

import json
import math
import time
from datetime import datetime
from pathlib import Path

import numpy as np
import shapely
from shapely.geometry import LineString, shape

ROOT = Path(__file__).resolve().parents[2]
GRID_FILE = ROOT / "shared" / "data" / "national_grid.json"
MODELS_DIR = Path(__file__).resolve().parents[1] / "models"
LAT0 = 35.5
KX, KY = 111320.0 * math.cos(math.radians(LAT0)), 110574.0

ALL_FEATURES_EXPECTED = [
    "altitude", "pente", "exposition", "courbure", "exposition_solaire", "type_foret", "especes", "densite_vegetation",
    "ndvi", "ndmi", "nbr", "continuite_combustibles", "charge_combustible", "humidite_combustibles",
    "temperature", "humidite_relative", "precipitations", "vent", "fwi", "ffmc", "dmc", "dc", "isi", "bui",
    "distance_routes", "distance_pistes", "distance_agglomerations", "distance_terres_agricoles", "densite_population",
    "activites_humaines", "historique_incendies",
]


def load_grid():
    g = json.loads(GRID_FILE.read_text(encoding="utf-8"))
    coast = np.array(g["coast_approx"])
    return g, coast


def grid_cells(g, coast):
    cols, rows = np.meshgrid(np.arange(g["ncols"]), np.arange(g["nrows"]))
    lon = g["west"] + (cols + 0.5) * g["step"]
    lat = g["south"] + (g["nrows"] - rows - 0.5) * g["step"]
    coast_lat = np.interp(lon, coast[:, 0], coast[:, 1])
    mask = (lon >= g["west"]) & (lon <= g["east_limit"]) & (lat <= coast_lat)
    return lon, lat, mask


def proj(lon, lat):
    return (np.asarray(lon) - 3.0) * KX, (np.asarray(lat) - LAT0) * KY


def _nearest_dist_km(xs, ys, px, py):
    if len(px) == 0:
        return np.full(xs.shape, np.nan)
    from scipy.spatial import cKDTree
    tree = cKDTree(np.c_[px, py])
    d, _ = tree.query(np.c_[xs, ys])
    return d / 1000.0


def _count_within(xs, ys, px, py, radius_m):
    if len(px) == 0:
        return np.zeros(xs.shape)
    from scipy.spatial import cKDTree
    tree = cKDTree(np.c_[px, py])
    return np.array([len(v) for v in tree.query_ball_point(np.c_[xs, ys], radius_m)], dtype=float)


def build_features(payload: dict, hist_years: list[int], all_years_for_rate: list[int] | None = None):
    """Matrice de variables pour les cellules du masque national."""
    g, coast = load_grid()
    lon, lat, mask = grid_cells(g, coast)
    lo, la = lon[mask], lat[mask]
    xs, ys = proj(lo, la)
    feats, names, notes = [], [], {}

    forests = [shape(f["geometry"]) for f in payload.get("forests", [])]
    if forests:
        fu = shapely.union_all([shapely.transform(f, lambda c: np.c_[proj(c[:, 0], c[:, 1])]) for f in forests])
        inside = shapely.contains_xy(fu, xs, ys).astype(float)
        dist = shapely.distance(fu, shapely.points(xs, ys)) / 1000.0
        feats += [inside, dist]
        names += ["dans_massif_forestier", "distance_massif_km"]
    sens = np.array(payload.get("sensitive") or []).reshape(-1, 2)
    if len(sens):
        sx, sy = proj(sens[:, 0], sens[:, 1])
        feats += [_nearest_dist_km(xs, ys, sx, sy), _count_within(xs, ys, sx, sy, 10000)]
        names += ["distance_enjeux_km", "enjeux_10km"]
    water = np.array(payload.get("water") or []).reshape(-1, 2)
    if len(water):
        wx, wy = proj(water[:, 0], water[:, 1])
        feats.append(_nearest_dist_km(xs, ys, wx, wy))
        names.append("distance_point_eau_km")
    cx, cy = proj(coast[:, 0], coast[:, 1])
    cl = LineString(np.c_[cx, cy])
    feats.append(shapely.distance(cl, shapely.points(xs, ys)) / 1000.0)
    names.append("distance_cote_km")
    fires = payload.get("fires") or []
    if hist_years:
        h = [f for f in fires if f["year"] in hist_years]
        if h:
            hx, hy = proj([f["lon"] for f in h], [f["lat"] for f in h])
            rate = _count_within(xs, ys, hx, hy, 20000) / len(hist_years)
        else:
            rate = np.zeros(xs.shape)
        feats.append(rate)
        names.append("taux_feux_anterieurs_20km_par_an")
        notes["periode_historique"] = sorted(hist_years)
    fwi = payload.get("fwi_grid")
    if fwi is not None:
        arr = np.array([np.nan if v is None else v for v in fwi], dtype=float).reshape(g["nrows"], g["ncols"])[mask]
        if np.isfinite(arr).any():
            arr = np.where(np.isfinite(arr), arr, np.nanmean(arr))
            feats.append(arr)
            names.append("fwi_recent")
            notes["fwi_recent"] = payload.get("fwi_note", "FWI interpolé de la dernière carte de danger")
    X = np.column_stack(feats)
    return X, names, (lon, lat, mask), notes


def labels_for(payload, years, lon_m, lat_m, g):
    cells = set()
    for f in payload.get("fires") or []:
        if f["year"] in years:
            c = int((f["lon"] - g["west"]) // g["step"])
            r = g["nrows"] - 1 - int((f["lat"] - g["south"]) // g["step"])
            cells.add((r, c))
    rows = g["nrows"] - 1 - np.floor((lat_m - g["south"]) / g["step"]).astype(int)
    cols = np.floor((lon_m - g["west"]) / g["step"]).astype(int)
    return np.array([(r, c) in cells for r, c in zip(rows, cols)], dtype=int)


def make_model(algo: str, pos_weight: float, seed: int = 0):
    if algo == "logreg":
        from sklearn.linear_model import LogisticRegression
        from sklearn.pipeline import make_pipeline
        from sklearn.preprocessing import StandardScaler
        return make_pipeline(StandardScaler(), LogisticRegression(class_weight="balanced", max_iter=2000))
    if algo == "random_forest":
        from sklearn.ensemble import RandomForestClassifier
        return RandomForestClassifier(n_estimators=300, min_samples_leaf=5, class_weight="balanced_subsample", n_jobs=-1, random_state=seed)
    if algo == "xgboost":
        from xgboost import XGBClassifier
        return XGBClassifier(n_estimators=250, max_depth=4, learning_rate=0.05, subsample=0.8, colsample_bytree=0.8,
                             scale_pos_weight=pos_weight, eval_metric="logloss", random_state=seed, n_jobs=4)
    if algo == "lightgbm":
        from lightgbm import LGBMClassifier
        # Régularisé : très peu de cellules positives → éviter les feuilles de quelques individus
        return LGBMClassifier(n_estimators=200, learning_rate=0.05, num_leaves=8, max_depth=4, min_child_samples=20,
                              reg_lambda=5.0, colsample_bytree=0.8, scale_pos_weight=min(pos_weight, 50.0),
                              random_state=seed, verbose=-1)
    raise ValueError(f"Algorithme inconnu : {algo}")


def _scores(y, p):
    from sklearn.metrics import average_precision_score, brier_score_loss, roc_auc_score
    if len(set(y)) < 2:
        return {"auc_roc": None, "auc_pr": None, "brier_non_calibre": None, "positifs": int(y.sum()), "n": int(len(y))}
    return {"auc_roc": round(float(roc_auc_score(y, p)), 4), "auc_pr": round(float(average_precision_score(y, p)), 4),
            "brier_non_calibre": round(float(brier_score_loss(y, p)), 4), "positifs": int(y.sum()), "n": int(len(y)),
            "taux_base": round(float(y.mean()), 5)}


def _importance(model, algo, X, names):
    try:
        if algo == "logreg":
            coef = model[-1].coef_[0]
            return {"methode": "coefficients standardisés |β|", "valeurs": {n: round(float(abs(c)), 4) for n, c in zip(names, coef)},
                    "signes": {n: int(np.sign(c)) for n, c in zip(names, coef)}}
        import shap
        idx = np.random.default_rng(0).choice(len(X), size=min(1500, len(X)), replace=False)
        sv = shap.TreeExplainer(model).shap_values(X[idx])
        sv = np.asarray(sv)
        if sv.ndim == 3:  # (classes, n, f) ou (n, f, classes)
            sv = sv[1] if sv.shape[0] == 2 else sv[..., 1]
        mean_abs = np.abs(sv).mean(axis=0)
        # sens de l'effet : corrélation entre valeur de la variable et contribution SHAP
        signs = {}
        for i, n in enumerate(names):
            x = X[idx, i]
            signs[n] = int(np.sign(np.corrcoef(x, sv[:, i])[0, 1])) if np.std(x) > 0 and np.std(sv[:, i]) > 0 else 0
        return {"methode": "SHAP (TreeExplainer), moyenne |valeur|", "valeurs": {n: round(float(v), 5) for n, v in zip(names, mean_abs)}, "signes": signs}
    except Exception as e:  # noqa: BLE001
        imp = getattr(model, "feature_importances_", None)
        if imp is not None:
            return {"methode": f"importance native (SHAP indisponible : {e})", "valeurs": {n: round(float(v), 5) for n, v in zip(names, imp)}}
        return {"methode": "indisponible", "valeurs": {}}


def train(payload: dict) -> dict:
    """Entraîne et compare les algorithmes ; renvoie métriques, importances, grille de la meilleure carte."""
    t0 = time.time()
    import joblib
    from sklearn.model_selection import StratifiedGroupKFold

    algos = payload.get("algorithms") or ["logreg", "random_forest", "xgboost", "lightgbm"]
    years = sorted({int(f["year"]) for f in payload.get("fires") or []})
    if len(years) < 3:
        raise ValueError("Au moins 3 années d'incendies historiques sont nécessaires (période antérieure + étiquettes + test).")
    n_hist = max(1, int(round(len(years) * 0.4)))
    hist_years, label_years = years[:n_hist], years[n_hist:]
    train_label_years = label_years[:-max(1, len(label_years) // 2)] or label_years[:1]
    test_label_years = [y for y in label_years if y not in train_label_years]
    g, _ = load_grid()

    X, names, (lon, lat, mask), notes = build_features(payload, hist_years)
    lon_m, lat_m = lon[mask], lat[mask]
    y = labels_for(payload, label_years, lon_m, lat_m, g)
    if y.sum() < 5:
        raise ValueError(f"Trop peu de cellules positives ({int(y.sum())}) pour un apprentissage fiable.")
    groups = (np.floor(lon_m) * 100 + np.floor(lat_m)).astype(int)
    n_splits = int(min(5, y.sum(), len(set(groups[y == 1]))))
    # Temporel : variables historiques antérieures à chaque période d'étiquettes
    Xt_train, _, _, _ = build_features(payload, hist_years)
    yt_train = labels_for(payload, train_label_years, lon_m, lat_m, g)
    Xt_test, _, _, _ = build_features(payload, hist_years + train_label_years)
    yt_test = labels_for(payload, test_label_years, lon_m, lat_m, g)

    results, best = [], None
    for algo in algos:
        pw = float((len(y) - y.sum()) / max(1, y.sum()))
        oof = np.zeros(len(y))
        if n_splits >= 2:
            for tr, te in StratifiedGroupKFold(n_splits=n_splits, shuffle=True, random_state=0).split(X, y, groups):
                m = make_model(algo, pw).fit(X[tr], y[tr])
                oof[te] = m.predict_proba(X[te])[:, 1]
            spatial = _scores(y, oof)
        else:
            spatial = {"auc_roc": None, "remarque": "trop peu de blocs positifs pour une validation spatiale"}
        if yt_train.sum() >= 2 and yt_test.sum() >= 1:
            mt = make_model(algo, float((len(yt_train) - yt_train.sum()) / max(1, yt_train.sum()))).fit(Xt_train, yt_train)
            temporal = _scores(yt_test, mt.predict_proba(Xt_test)[:, 1])
        else:
            temporal = {"auc_roc": None, "remarque": "trop peu d'incendies par période"}
        temporal.update({"annees_apprentissage": train_label_years, "annees_test": test_label_years})
        final = make_model(algo, pw).fit(X, y)
        imp = _importance(final, algo, X, names)
        stamp = datetime.utcnow().strftime("%Y%m%d%H%M%S")
        MODELS_DIR.mkdir(parents=True, exist_ok=True)
        artifact = MODELS_DIR / f"susceptibilite_{algo}_{stamp}.joblib"
        joblib.dump({"model": final, "features": names, "hist_years": years, "algo": algo, "trained_at": stamp}, artifact, compress=3)
        res = {"algorithm": algo, "metrics": {"validation_spatiale": spatial, "validation_temporelle": temporal},
               "importance": imp, "artifact": str(artifact.relative_to(MODELS_DIR.parent)), "params": final.get_params() if algo != "logreg" else {"C": 1.0}}
        res["params"] = {k: v for k, v in res["params"].items() if isinstance(v, (int, float, str, bool)) or v is None}
        results.append(res)
        score = spatial.get("auc_roc") or 0
        if best is None or score > best[0]:
            best = (score, algo, final)

    # Carte finale : variables historiques sur toutes les années (taux annuel), modèle retenu
    Xall, _, _, _ = build_features(payload, years)
    values = np.full(lon.shape, np.nan)
    values[mask] = best[2].predict_proba(Xall)[:, 1]
    # Variables du cahier des charges couvertes (même partiellement) par les variables calculées
    covered = {"historique_incendies": "taux_feux_anterieurs_20km_par_an", "fwi": "fwi_recent", "type_foret": "dans_massif_forestier"}
    missing = [f for f in ALL_FEATURES_EXPECTED if covered.get(f) not in names]
    return {
        "models": results, "best_algorithm": best[1], "features": names, "missing_features": missing,
        "grid_values": [None if not np.isfinite(v) else round(float(v), 5) for v in values.ravel()],
        "summary": {"cellules": int(mask.sum()), "cellules_positives": int(y.sum()), "annees_historiques": hist_years,
                    "annees_etiquettes": label_years, "blocs_spatiaux": int(len(set(groups))), "plis": n_splits, **notes,
                    "duree_s": round(time.time() - t0, 1)},
    }


def predict(payload: dict) -> dict:
    """Recharge un modèle exporté et recalcule la grille (ex. après mise à jour des couches)."""
    import joblib
    obj = joblib.load(MODELS_DIR.parent / payload["artifact"])
    X, names, (lon, lat, mask), _ = build_features(payload, obj["hist_years"])
    if names != obj["features"]:
        raise ValueError(f"Variables différentes de l'entraînement : {names} ≠ {obj['features']}")
    values = np.full(lon.shape, np.nan)
    values[mask] = obj["model"].predict_proba(X)[:, 1]
    return {"grid_values": [None if not np.isfinite(v) else round(float(v), 5) for v in values.ravel()], "features": names}
