"""Modèle journalier d'éclosion sur un monde SYNTHÉTIQUE dont la vraie probabilité est connue."""
from datetime import date, timedelta

import numpy as np
import pytest

from risk import occurrence as occ

G = {"west": 0.0, "south": 36.0, "step": 0.05, "ncols": 40, "nrows": 30}
N = G["ncols"] * G["nrows"]


def world(seed=0, g=G, intercept=-10.2):
    n = g["ncols"] * g["nrows"]
    rng = np.random.default_rng(seed)
    x = rng.uniform(0, 1, n)                       # facteur statique utile (ex. part de cultures)
    noise = rng.uniform(0, 1, n)                   # facteur sans effet
    st = [[0.5, 37.0], [1.5, 37.0], [1.0, 36.3]]
    months = [6, 7, 8, 9]
    jours, fires = {}, []
    for y in (2021, 2022, 2023, 2024):
        d = date(y, 1, 1)
        while d.year == y:
            if d.month in months:
                fwi = float(rng.gamma(4, 6))
                jours[d.isoformat()] = [[i, fwi + rng.normal(0, 1), fwi / 3, 300.0, 5.0] for i in range(3)]
                logit = intercept + 3.0 * x + 0.06 * fwi
                p = 1 / (1 + np.exp(-logit))
                for c in np.where(rng.random(n) < p)[0]:
                    fires.append({"idx": int(c), "date": d.isoformat()})
            d += timedelta(days=1)
    payload = {
        "grid": g, "cellules": list(range(n)), "fires": fires, "mois_saison": months, "temoins_par_feu": 20,
        "statiques": {"x": x.tolist(), "bruit": noise.tolist()},
        "dynamiques": [{"code": "fwi", "source": {"type": "meteo", "variable": "fwi"}},
                       {"code": "mois", "source": {"type": "calendrier", "variable": "mois"}}],
        "meteo": {"stations": st, "jours": jours}, "calendrier": {"feries": ["07-05"], "agricole": {}},
        "wilayas": [15] * n, "algorithms": ["logreg", "lightgbm"], "comparer": ["x", "bruit"],
    }
    return payload


@pytest.fixture(scope="module")
def trained(tmp_path_factory):
    d = tmp_path_factory.mktemp("models") / "models"
    occ.MODELS_DIR = d
    p = world()
    return p, occ.train(p), d


def test_prior_correction_inverts_sampling():
    p_true = np.array([1e-4, 1e-3, 1e-2])
    f = 0.002
    odds_s = p_true / (1 - p_true) / f
    p_s = odds_s / (1 + odds_s)
    assert np.allclose(occ.prior_correct(p_s, f), p_true, rtol=1e-6)


def test_training_discriminates_and_is_calibrated(trained):
    p, r, _ = trained
    best = next(m for m in r["models"] if m["algorithm"] == r["best_algorithm"])["metrics"]
    assert best["temporelle"]["auc_roc"] > 0.7
    ratio = best["temporelle"]["rapport"]
    assert 0.6 < ratio < 1.6, ratio                      # départs attendus ≈ observés sur l'année de test
    n_fires = len([f for f in p["fires"] if int(f["date"][5:7]) in p["mois_saison"]])
    days = len(occ.season_days([2021, 2022, 2023, 2024], p["mois_saison"]))
    assert r["base_rate"] == pytest.approx(n_fires / (N * days), rel=0.5)


def test_diagnostics(trained):
    _, r, _ = trained
    comp = {c["facteur"]: c for c in r["comparaison"]}
    assert comp["x"]["gain_auc_temporel"] > 0.02 and comp["x"]["verdict"] == "utile"
    assert comp["bruit"]["verdict"] in ("neutre", "nuisible (à retirer)")
    assert r["permutation"]["fwi"]["baisse_auc"] > 0
    assert r["ecartes"].get("mois") is None


def test_leak_is_flagged(tmp_path):
    occ.MODELS_DIR = tmp_path / "models"
    big = {"west": 0.0, "south": 36.0, "step": 0.01, "ncols": 120, "nrows": 100}
    p = world(1, big, intercept=-13.6)               # départs rares par cellule, comme dans la réalité
    leak = np.zeros(big["ncols"] * big["nrows"])
    for f in p["fires"]:
        leak[f["idx"]] = 1.0                            # « couche » construite à partir des feux eux-mêmes
    p["statiques"]["fuite"] = leak.tolist()
    p["statiques"]["x_bis"] = (np.array(p["statiques"]["x"]) * 2 + 0.01).tolist()   # doublon : colinéarité
    p["algorithms"] = ["logreg"]
    p["comparer"] = []
    r = occ.train(p)
    assert any(l["facteur"] == "fuite" for l in r["fuites"])
    assert any("Suspicion de fuite" in w for w in r["avertissements"])
    assert any({c["a"], c["b"]} == {"x", "x_bis"} for c in r["colinearite"])


def test_predict_day_and_refuses_missing_meteo(trained):
    p, r, d = trained
    occ.MODELS_DIR = d
    q = {**p, "artifact": r["artifact"], "jour": "2025-07-15"}
    q["meteo"] = {"stations": p["meteo"]["stations"], "jours": {"2025-07-15": [[i, 30.0, 10.0, 300.0, 5.0] for i in range(3)]}}
    out = occ.predict(q)
    assert out["ok"]
    vals = [v for v in out["values"] if v is not None]
    assert len(vals) == N and all(0 <= v < 0.05 for v in vals)
    assert out["attendus_wilaya"][15] == pytest.approx(out["attendus_total"])
    q["meteo"] = {"stations": p["meteo"]["stations"], "jours": {}}
    out2 = occ.predict(q)
    assert not out2["ok"] and "fwi" in out2["manque"]
