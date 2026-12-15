import numpy as np
import pytest
from shapely.geometry import Point

from risk import susceptibility as S


def synthetic_payload(seed=0):
    """Feux concentrés dans trois « massifs » fictifs : un modèle correct doit dépasser nettement le hasard."""
    rng = np.random.default_rng(seed)
    centers = [(4.5, 36.6), (7.6, 36.8), (1.6, 35.9)]
    forests = [{"geometry": Point(c).buffer(0.12).__geo_interface__} for c in centers]
    fires = []
    for year in range(2019, 2026):
        for _ in range(12):
            c = centers[rng.integers(3)]
            fires.append({"lon": c[0] + rng.normal(0, 0.06), "lat": c[1] + rng.normal(0, 0.06), "year": year})
    sensitive = [[c[0] + 0.2, c[1]] for c in centers]
    return {"forests": forests, "fires": fires, "sensitive": sensitive, "water": [[4.6, 36.5]],
            "algorithms": ["logreg", "random_forest", "xgboost", "lightgbm"]}


def test_grid_and_mask():
    g, coast = S.load_grid()
    lon, lat, mask = S.grid_cells(g, coast)
    assert lon.shape == (g["nrows"], g["ncols"])
    assert 0.5 < mask.mean() < 1.0                      # la mer est masquée
    i = np.unravel_index(np.argmin(np.abs(lon - 3.05) + np.abs(lat - 37.1)), lon.shape)
    assert not mask[i]                                  # au large d'Alger


def test_training_compares_algorithms_without_leakage():
    out = S.train(synthetic_payload())
    assert {m["algorithm"] for m in out["models"]} == {"logreg", "random_forest", "xgboost", "lightgbm"}
    hist, labels = out["summary"]["annees_historiques"], out["summary"]["annees_etiquettes"]
    assert max(hist) < min(labels)                       # variable historique antérieure aux étiquettes
    for m in out["models"]:
        sp = m["metrics"]["validation_spatiale"]
        assert sp["auc_roc"] > 0.75, m["algorithm"]
        tm = m["metrics"]["validation_temporelle"]
        assert max(tm["annees_apprentissage"]) < min(tm["annees_test"])
        assert m["importance"]["valeurs"]
    assert "altitude" in out["missing_features"]
    vals = [v for v in out["grid_values"] if v is not None]
    assert len(vals) == out["summary"]["cellules"]


def test_reload_exported_model():
    payload = synthetic_payload(1)
    out = S.train({**payload, "algorithms": ["random_forest"]})
    pred = S.predict({**payload, "artifact": out["models"][0]["artifact"]})
    a = np.array([v if v is not None else np.nan for v in out["grid_values"]])
    b = np.array([v if v is not None else np.nan for v in pred["grid_values"]])
    assert np.allclose(a, b, equal_nan=True)
