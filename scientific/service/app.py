"""
Service scientifique HTTP (FastAPI), appelé uniquement par le backend Node.js.
Lancement : uvicorn service.app:app --port 8001   (depuis le dossier scientific/)
"""
from __future__ import annotations

import traceback

from fastapi import FastAPI, HTTPException, UploadFile, File, Form
from fastapi.responses import JSONResponse

from fire_model_engine.engines import ENGINES, EMULATOR, UNAVAILABLE
from fire_model_engine.fuels import FUEL_MODELS, VEGETATION_TO_FUEL
from risk import susceptibility

app = FastAPI(title="Moteur scientifique – incendies de forêt", version="1.0.0")

# Jeton partagé avec la plateforme : obligatoire dès que SCIENCE_TOKEN est défini (service exposé sur Internet,
# ex. hébergement Render). En local (variable absente), le service reste ouvert sur localhost.
import os as _os
import hmac as _hmac
_TOKEN = _os.environ.get("SCIENCE_TOKEN", "")


@app.middleware("http")
async def _check_token(request, call_next):
    if _TOKEN and request.url.path not in ("/health", "/"):
        if not _hmac.compare_digest(request.headers.get("x-science-token", ""), _TOKEN):
            return JSONResponse({"detail": "jeton du moteur scientifique manquant ou invalide"}, status_code=401)
    return await call_next(request)


def clean(o):
    """Remplace NaN / infini par null (JSON strict) et convertit les types numpy."""
    import math
    import numpy as np
    if isinstance(o, dict):
        return {k: clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [clean(v) for v in o]
    if isinstance(o, (np.floating, float)):
        f = float(o)
        return None if math.isnan(f) or math.isinf(f) else f
    if isinstance(o, np.integer):
        return int(o)
    if isinstance(o, np.bool_):
        return bool(o)
    return o


def _err(e: Exception, status=400):
    raise HTTPException(status_code=status, detail=str(e)) from e


@app.get("/health")
def health():
    return {"status": "ok", "engines": list(ENGINES)}


@app.get("/models")
def models():
    out = []
    for mid, eng in ENGINES.items():
        try:
            md = eng.get_metadata().to_dict()
            out.append({"id": mid, "disponible": True, **md})
        except Exception as e:  # noqa: BLE001
            out.append({"id": mid, "disponible": False, "raison": str(e)})
    out += [{**u, "disponible": False} for u in UNAVAILABLE]
    return clean({"models": out, "fuels": [{"code": c, "nom": f.name, "famille": f.family, "verifie": f.verified} for c, f in FUEL_MODELS.items()],
            "correspondance_vegetation": [{"mot_cle": k, "modele": c, "justification": j} for k, c, j in VEGETATION_TO_FUEL]})


@app.post("/models/{model_id}/validate-inputs")
def validate_inputs(model_id: str, body: dict):
    eng = ENGINES.get(model_id) or _err(ValueError("Modèle inconnu ou non intégré"), 404)
    r = eng.validate_inputs(body)
    return {"ok": r.ok, "missing": r.missing, "warnings": r.warnings}


@app.post("/simulate")
def simulate(body: dict):
    model_id = body.get("model_id")
    eng = ENGINES.get(model_id)
    if eng is None:
        _err(ValueError(f"Modèle « {model_id} » non intégré"), 404)
    rep = eng.validate_inputs(body)
    if not rep.ok:
        return JSONResponse(status_code=422, content={"detail": "Paramètres manquants", "missing": rep.missing, "warnings": rep.warnings})
    try:
        eng.configure(body.get("params") or {})
        res = eng.run_simulation(body)
        res["modele"] = {"id": model_id, **eng.get_metadata().to_dict()}
        return clean(res)
    except ValueError as e:
        _err(e, 422)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        _err(e, 500)


@app.post("/models/{model_id}/validate")
def validate_model(model_id: str, body: dict):
    eng = ENGINES.get(model_id) or _err(ValueError("Modèle inconnu"), 404)
    return clean(eng.validate_model(body.get("fires") or []))


@app.post("/risk/susceptibility/train")
def train(body: dict):
    try:
        return clean(susceptibility.train(body))
    except ValueError as e:
        _err(e, 422)


@app.post("/risk/susceptibility/predict")
def predict(body: dict):
    try:
        return clean(susceptibility.predict(body))
    except (ValueError, FileNotFoundError) as e:
        _err(e, 422)


@app.on_event("startup")
def warmup():
    # Entraîne (ou recharge) l'émulateur IA une fois au démarrage
    try:
        EMULATOR.load_or_train()
    except Exception:  # noqa: BLE001
        traceback.print_exc()


# ------------------------------------------------------------------ satellites (MTG FIR / LSA SAF FRP-Pixel)
@app.post("/satellite/parse")
async def satellite_parse(kind: str = Form(...), file: UploadFile = File(...), params: str = Form("{}")):
    """Décode un produit satellitaire et renvoie les détections (regroupées) dans l'emprise demandée."""
    import json
    from satellite import readers
    try:
        kw = json.loads(params or "{}")
        if "bbox" in kw:
            kw["bbox"] = tuple(float(v) for v in kw["bbox"])
        data = await file.read()
        return clean(readers.parse(kind, data, file.filename, **kw).to_dict())
    except ValueError as e:
        _err(e, 422)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        _err(e, 422)


@app.post("/satellite/synthetic")
def satellite_synthetic(body: dict):
    """Fichier SYNTHÉTIQUE (démonstration / tests) – jamais présenté comme une observation."""
    import base64
    from datetime import datetime
    from satellite import synthetic
    start = datetime.fromisoformat(body["start"].replace("Z", "+00:00")) if body.get("start") else None
    if body.get("kind") == "lsasaf_frp":
        data, name = synthetic.lsasaf_frp_hdf5([tuple(p) for p in body.get("pixels", [])], start)
    else:
        data, name = synthetic.mtg_fir_netcdf([tuple(f) for f in body.get("fires", [])], start)
    return {"file_name": name, "content_b64": base64.b64encode(data).decode(), "synthetic": True}


# ------------------------------------------------------------------ terrain : MNT et champ de vision des vigies
@app.post("/terrain/inspect")
def terrain_inspect(body: dict):
    from dataclasses import asdict
    from terrain.viewshed import inspect_dem
    try:
        return clean(asdict(inspect_dem(body["path"])))
    except Exception as e:  # noqa: BLE001
        _err(e, 422)


@app.post("/terrain/viewshed")
def terrain_viewshed(body: dict):
    """body = { path, observers: [{id, lon, lat, radius_m, observer_height_m}], target_height_m, refraction_k }"""
    from terrain.viewshed import viewshed
    out = []
    for o in body.get("observers", []):
        try:
            r = viewshed(body["path"], float(o["lon"]), float(o["lat"]), float(o["radius_m"]),
                         float(o.get("observer_height_m", 10)), float(body.get("target_height_m", 0)), float(body.get("refraction_k", 0.13)))
            out.append({"id": o["id"], "ok": True, **r})
        except Exception as e:  # noqa: BLE001
            out.append({"id": o["id"], "ok": False, "erreur": str(e)})
    return clean({"resultats": out})


@app.post("/terrain/synthetic-dem")
def terrain_synthetic(body: dict):
    """MNT SYNTHÉTIQUE (tests / démonstration uniquement)."""
    from terrain.viewshed import synthetic_dem
    return {"path": synthetic_dem(body["path"], lon0=float(body.get("lon0", 4.5)), lat0=float(body.get("lat0", 36.6)),
                                  size=int(body.get("size", 801)), res_deg=float(body.get("res_deg", 0.00027)),
                                  ridge_lon=float(body.get("ridge_lon", 4.53))), "synthetic": True}


# ------------------------------------------------------------------ diagnostic d'installation
PACKAGES = [("fastapi", "service HTTP"), ("numpy", "calcul"), ("scipy", "propagation (graphes, MTT)"), ("shapely", "géométries"),
            ("sklearn", "IA risque / émulateur"), ("xgboost", "IA risque"), ("lightgbm", "IA risque"), ("shap", "explicabilité"),
            ("joblib", "export des modèles"), ("pyproj", "projections (MTG)"), ("netCDF4", "produits MTG FIR"), ("h5py", "FRP-Pixel"),
            ("rasterio", "MNT / champ de vision"), ("multipart", "téléversement de fichiers")]


@app.post("/fuels/preview")
def fuels_preview(body: dict):
    """Aperçu de la carte des combustibles autour d'un point : classes d'occupation du sol traduites par la correspondance."""
    import numpy as np
    from fire_model_engine.landcover import LandcoverError, WORLDCOVER_CLASSES, fuel_from_classes, sample_classes
    try:
        lon, lat = float(body["lon"]), float(body["lat"])
        half = min(25.0, max(1.0, float(body.get("demi_cote_km", 5)))) * 1000
        cell = min(500.0, max(20.0, float(body.get("pas_m", 100))))
        n = int(2 * half / cell)
        kx, ky = 111320.0 * np.cos(np.radians(lat)), 110574.0
        xs = (np.arange(n) + 0.5) * cell - half
        ys = half - (np.arange(n) + 0.5) * cell
        X, Y = np.meshgrid(xs, ys)
        classes = sample_classes(X / kx + lon, Y / ky + lat, body["source"], cell)
    except LandcoverError as e:
        _err(ValueError(f"Occupation du sol illisible : {e}"), 422)
    except (KeyError, ValueError) as e:
        _err(ValueError(f"Paramètres invalides : {e}"), 422)
    codes, stats = fuel_from_classes(classes, {str(k): v for k, v in (body.get("correspondance") or {}).items() if v in FUEL_MODELS})
    legend = sorted({c for c in codes.ravel().tolist() if c})
    grid = [[(legend.index(c) + 1) if c else 0 for c in row] for row in codes.tolist()]
    return clean({
        "centre": {"lon": lon, "lat": lat}, "pas_m": cell, "taille": n,
        "emprise": [lon - half / kx, lat - half / ky, lon + half / kx, lat + half / ky],
        "legende": [{"code": c, "nom": FUEL_MODELS[c].name, "combustible": FUEL_MODELS[c].burnable} for c in legend],
        "grille": grid, "classes": {str(k): v for k, v in stats.items()},
        "nomenclature": {str(k): v for k, v in WORLDCOVER_CLASSES.items()},
    })


@app.post("/risk/occurrence/train")
def occurrence_train(body: dict):
    from risk import occurrence
    try:
        return clean(occurrence.train(body))
    except ValueError as e:
        _err(e, 422)


@app.post("/risk/occurrence/predict")
def occurrence_predict(body: dict):
    from risk import occurrence
    try:
        return clean(occurrence.predict(body))
    except (ValueError, FileNotFoundError) as e:
        _err(e, 422)


def _subcell_mesh(g: dict, cells, k: int):
    """Points de k × k sous-échantillons par cellule (longitudes, latitudes : tableaux (n, k*k))."""
    import numpy as np
    cells = np.asarray(cells, dtype=int)
    r, c = np.divmod(cells, g["ncols"])
    off = (np.arange(k) + 0.5) / k
    ox, oy = np.meshgrid(off, off)
    lon = g["west"] + (c[:, None] + ox.ravel()[None, :]) * g["step"]
    lat = g["south"] + (g["nrows"] - r[:, None] - oy.ravel()[None, :]) * g["step"]
    return lon, lat


def _window_mean(g: dict, full, rayon_m: float):
    """Moyenne glissante sur un disque de rayon donné (grille complète, NaN ignorés)."""
    import math
    import numpy as np
    from scipy.ndimage import convolve
    a = np.asarray(full, dtype=float).reshape(g["nrows"], g["ncols"])
    if rayon_m <= 0:
        return a
    dx = g["step"] * 111320.0 * math.cos(math.radians(g["south"] + g["nrows"] * g["step"] / 2))
    dy = g["step"] * 110574.0
    rx, ry = int(math.ceil(rayon_m / dx)), int(math.ceil(rayon_m / dy))
    yy, xx = np.mgrid[-ry:ry + 1, -rx:rx + 1]
    k = ((xx * dx) ** 2 + (yy * dy) ** 2 <= rayon_m ** 2).astype(float)
    ok = np.isfinite(a)
    num = convolve(np.where(ok, a, 0.0), k, mode="constant")
    den = convolve(ok.astype(float), k, mode="constant")
    return np.where(den > 0, num / np.where(den > 0, den, 1), np.nan)


@app.post("/factors/landcover-share")
def factors_landcover(body: dict):
    """Part des classes d'occupation du sol demandées autour de chaque cellule (4 × 4 échantillons par cellule)."""
    import numpy as np
    from fire_model_engine.landcover import LandcoverError, sample_classes
    g, cells = body["grid"], np.asarray(body["cellules"], dtype=int)
    classes = set(int(c) for c in body["classes"])
    full = np.full(g["ncols"] * g["nrows"], np.nan)
    cell_m = g["step"] * 111320.0 / 4
    try:
        for i in range(0, len(cells), 20000):
            part = cells[i:i + 20000]
            lon, lat = _subcell_mesh(g, part, 4)
            cl = sample_classes(lon, lat, body["source"], cell_m)
            valid = cl > 0
            share = np.where(valid.sum(axis=1) > 0, np.isin(cl, list(classes)).sum(axis=1) / np.maximum(1, valid.sum(axis=1)), np.nan)
            full[part] = share
    except LandcoverError as e:
        _err(ValueError(f"Occupation du sol illisible : {e}"), 422)
    out = _window_mean(g, full, float(body.get("rayon_m", 0))).ravel()
    res = np.full(len(out), np.nan)
    res[cells] = out[cells]
    return clean({"values": [None if not np.isfinite(v) else round(float(v), 4) for v in res]})


@app.post("/factors/relief")
def factors_relief(body: dict):
    """Altitude moyenne ou pente moyenne (degrés) par cellule, à partir d'un MNT (4 × 4 échantillons par cellule)."""
    import math
    import numpy as np
    import rasterio
    from pyproj import Transformer
    g, cells, var = body["grid"], np.asarray(body["cellules"], dtype=int), body["variable"]
    full = np.full(g["ncols"] * g["nrows"], np.nan)
    try:
        ds = rasterio.open(body["path"])
    except Exception as e:  # noqa: BLE001
        _err(ValueError(f"MNT illisible : {e}"), 422)
    with ds:
        tr = Transformer.from_crs("EPSG:4326", ds.crs, always_xy=True) if ds.crs and ds.crs.to_epsg() != 4326 else None
        k = 4
        for i in range(0, len(cells), 20000):
            part = cells[i:i + 20000]
            lon, lat = _subcell_mesh(g, part, k)
            x, y = (tr.transform(lon.ravel(), lat.ravel()) if tr else (lon.ravel(), lat.ravel()))
            z = np.array([v[0] for v in ds.sample(zip(x, y))], dtype=float).reshape(lon.shape)
            if ds.nodata is not None:
                z[z == ds.nodata] = np.nan
            inside = (np.asarray(x).reshape(lon.shape) >= ds.bounds.left) & (np.asarray(x).reshape(lon.shape) <= ds.bounds.right) & \
                     (np.asarray(y).reshape(lon.shape) >= ds.bounds.bottom) & (np.asarray(y).reshape(lon.shape) <= ds.bounds.top)
            z[~inside] = np.nan
            if var == "altitude":
                full[part] = np.nanmean(np.where(np.isfinite(z), z, np.nan), axis=1)
            else:
                zz = z.reshape(len(part), k, k)
                dx = g["step"] / k * 111320.0 * math.cos(math.radians(36))
                dy = g["step"] / k * 110574.0
                gy, gx = np.gradient(zz, dy, dx, axis=(1, 2))
                full[part] = np.degrees(np.arctan(np.nanmean(np.hypot(gx, gy), axis=(1, 2))))
    return clean({"values": [None if not np.isfinite(v) else round(float(v), 3) for v in full]})


@app.post("/diagnostic")
def diagnostic(body: dict | None = None):
    """Vérifie réellement l'installation : bibliothèques, exécution de chaque moteur de propagation sur un cas test,
    chargement des modèles de risque exportés (liste fournie par le backend)."""
    import importlib
    import platform
    import time
    from importlib.metadata import version, PackageNotFoundError

    body = body or {}
    libs = []
    for mod, role in PACKAGES:
        try:
            importlib.import_module(mod)
            dist = {"sklearn": "scikit-learn", "multipart": "python-multipart"}.get(mod, mod)
            try:
                v = version(dist)
            except PackageNotFoundError:
                v = "?"
            libs.append({"module": mod, "role": role, "ok": True, "version": v})
        except Exception as e:  # noqa: BLE001
            libs.append({"module": mod, "role": role, "ok": False, "erreur": str(e)[:200]})

    case = {"start_time": "2026-07-15T12:00:00Z", "horizons_min": [30, 60], "ignition": {"lon": 4.43, "lat": 36.73},
            "weather": {"wind_speed_kmh": 20, "wind_from_deg": 270, "temp_c": 34, "rh_pct": 22}, "fuel_override": "A1"}
    engines = []
    reference = None
    for mid, eng in ENGINES.items():
        t = time.time()
        try:
            eng.configure({})
            inp = dict(case)
            if mid == "hybride_calibre":
                if reference is None:
                    ref = ENGINES["rothermel_mtt"]
                    ref.configure({})
                    reference = ref.run_simulation({**case, "horizons_min": [20, 50]})
                per = [{"observed_at": h["valid_at"], "geometry": h["prevu"]} for h in reference["horizons"]]
                inp = {**case, "start_time": per[-1]["observed_at"], "ignition": None, "initial_perimeter": per[-1]["geometry"],
                       "calibration_perimeters": per, "horizons_min": [30]}
            rep = eng.validate_inputs(inp)
            if not rep.ok:
                raise ValueError("paramètres manquants : " + ", ".join(rep.missing))
            r = eng.run_simulation(inp)
            last = r["horizons"][-1]
            ok = last.get("surface_ha", 0) > 0
            engines.append({"id": mid, "nom": eng.get_metadata().to_dict().get("name", mid), "ok": ok,
                            "duree_s": round(time.time() - t, 2), "surface_test_ha": round(float(last.get("surface_ha", 0)), 2),
                            "message": None if ok else "simulation exécutée mais surface nulle"})
        except Exception as e:  # noqa: BLE001
            engines.append({"id": mid, "ok": False, "duree_s": round(time.time() - t, 2), "erreur": str(e)[:300]})

    models = []
    import joblib
    from risk.susceptibility import MODELS_DIR
    for art in body.get("artifacts", []):
        try:
            obj = joblib.load(MODELS_DIR.parent / art)
            models.append({"artifact": art, "ok": hasattr(obj["model"], "predict_proba"), "variables": len(obj.get("features", []))})
        except Exception as e:  # noqa: BLE001
            models.append({"artifact": art, "ok": False, "erreur": str(e)[:200]})
    return clean({"python": platform.python_version(), "bibliotheques": libs, "moteurs_propagation": engines,
                  "non_integres": [u.get("id") for u in UNAVAILABLE], "modeles_risque": models,
                  "emulateur_ia": (MODELS_DIR / "ia_emulateur_rf.joblib").exists()})
