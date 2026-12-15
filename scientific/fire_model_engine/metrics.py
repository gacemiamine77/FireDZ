"""Indicateurs de comparaison entre périmètres prévus et observés (géométries en mètres)."""
from __future__ import annotations

import math

import numpy as np

from .geo import symmetric_front_distance


def compare_perimeters(pred, obs, initial=None, dt_hours: float | None = None) -> dict:
    """IoU, Dice, précision, rappel, F1, erreur de surface, distance entre fronts, erreur de vitesse d'expansion."""
    if pred is None or pred.is_empty or obs is None or obs.is_empty:
        return {"valide": False}
    inter = pred.intersection(obs).area
    union = pred.union(obs).area
    ap, ao = pred.area, obs.area
    precision = inter / ap if ap else 0.0
    recall = inter / ao if ao else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    mean_d, haus = symmetric_front_distance(pred, obs)
    out = {
        "valide": True,
        "iou": round(inter / union, 4) if union else 0.0,
        "dice": round(2 * inter / (ap + ao), 4) if ap + ao else 0.0,
        "precision": round(precision, 4),
        "rappel": round(recall, 4),
        "f1": round(f1, 4),
        "surface_prevue_ha": round(ap / 1e4, 2),
        "surface_observee_ha": round(ao / 1e4, 2),
        "erreur_surface_ha": round((ap - ao) / 1e4, 2),
        "erreur_surface_pct": round(100 * (ap - ao) / ao, 1) if ao else None,
        "distance_moyenne_fronts_m": round(mean_d, 1),
        "distance_hausdorff_m": round(haus, 1),
    }
    if initial is not None and dt_hours:
        a0 = initial.area
        out["vitesse_expansion_prevue_ha_h"] = round((ap - a0) / 1e4 / dt_hours, 2)
        out["vitesse_expansion_observee_ha_h"] = round((ao - a0) / 1e4 / dt_hours, 2)
        out["erreur_vitesse_ha_h"] = round((ap - ao) / 1e4 / dt_hours, 2)
    return out


def brier_and_calibration(prob: np.ndarray, observed: np.ndarray, bins: int = 5) -> dict:
    """Score de Brier et courbe de fiabilité (cellules de la grille de simulation)."""
    p = prob.ravel().astype(float)
    o = observed.ravel().astype(float)
    mask = (p > 0) | (o > 0)  # on ignore les cellules hors de toute atteinte et non brûlées
    if not mask.any():
        return {"brier": None}
    p, o = p[mask], o[mask]
    curve = []
    edges = np.linspace(0, 1, bins + 1)
    for i in range(bins):
        sel = (p >= edges[i]) & ((p < edges[i + 1]) if i < bins - 1 else (p <= 1))
        if sel.any():
            curve.append({"p_moyenne": round(float(p[sel].mean()), 3), "frequence_observee": round(float(o[sel].mean()), 3), "n": int(sel.sum())})
    return {"brier": round(float(np.mean((p - o) ** 2)), 4), "courbe_calibration": curve, "cellules": int(mask.sum())}


def nan_to_none(x):
    if isinstance(x, float) and (math.isnan(x) or math.isinf(x)):
        return None
    return x
