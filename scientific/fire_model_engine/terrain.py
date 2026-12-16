"""
Pente et exposition par cellule, à partir des rasters FOURNIS par l'utilisateur (aucun téléchargement) :
  - « mnt »        : altitude (m) ; pente et exposition en sont déduites ;
  - « pente »      : pente en degrés ou en pourcentage (champ « unite ») ;
  - « exposition » : orientation du versant (degrés depuis le nord, sens horaire, direction de la DESCENTE ;
                     valeur négative = terrain plat, convention des logiciels SIG).
Plusieurs rasters de même nature (un par wilaya) forment une mosaïque : la liste est donnée dans l'ordre de
préférence et chaque cellule prend la première valeur disponible.
"""
from __future__ import annotations

import math

import numpy as np


class TerrainError(Exception):
    pass


def sample_raster(path: str, lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    """Valeur (plus proche voisin) du raster aux coordonnées WGS84 ; NaN hors emprise ou sans donnée."""
    import rasterio
    from rasterio.windows import Window, from_bounds

    out = np.full(lon.shape, np.nan)
    try:
        ds = rasterio.open(path)
    except Exception as e:  # noqa: BLE001
        raise TerrainError(f"raster illisible ({path}) : {e}") from e
    with ds:
        if ds.crs and ds.crs.to_epsg() != 4326:
            from pyproj import Transformer
            x, y = Transformer.from_crs("EPSG:4326", ds.crs, always_xy=True).transform(lon.ravel(), lat.ravel())
            x, y = np.asarray(x).reshape(lon.shape), np.asarray(y).reshape(lat.shape)
        else:
            x, y = lon, lat
        b = ds.bounds
        px, py = abs(ds.res[0]) * 2, abs(ds.res[1]) * 2          # marge de deux pixels (arrondis de fenêtre)
        w, s = max(np.nanmin(x) - px, b.left), max(np.nanmin(y) - py, b.bottom)
        e, n = min(np.nanmax(x) + px, b.right), min(np.nanmax(y) + py, b.top)
        if w >= e or s >= n:
            return out
        win = from_bounds(w, s, e, n, ds.transform).round_offsets().round_lengths()
        win = win.intersection(Window(0, 0, ds.width, ds.height))
        arr = ds.read(1, window=win, masked=True).astype(float).filled(np.nan)
        inv = ~ds.window_transform(win)
        cols, rows = inv * (x, y)
        cols, rows = np.floor(cols).astype(np.int64), np.floor(rows).astype(np.int64)
        ok = (rows >= 0) & (rows < arr.shape[0]) & (cols >= 0) & (cols < arr.shape[1])
        out[ok] = arr[rows[ok], cols[ok]]
    return out


def mosaic(sources: list[dict], kind: str, lon: np.ndarray, lat: np.ndarray, warnings: list | None = None) -> tuple[np.ndarray, list]:
    """Mosaïque des rasters d'une nature donnée (ordre de préférence) ; renvoie aussi les rasters effectivement utilisés."""
    out = np.full(lon.shape, np.nan)
    used = []
    for s in [x for x in sources if x.get("kind") == kind]:
        missing = ~np.isfinite(out)
        if not missing.any():
            break
        try:
            v = sample_raster(s["path"], lon, lat)
        except TerrainError as e:
            if warnings is not None:
                warnings.append(str(e))
            continue
        if kind == "pente" and s.get("unite", "degres") == "degres":
            v = np.tan(np.radians(np.clip(v, 0, 85))) * 100.0
        fill = missing & np.isfinite(v)
        if fill.any():
            out[fill] = v[fill]
            used.append({"nom": s.get("nom"), "kind": kind, "wilaya": s.get("wilaya"), "cellules": int(fill.sum())})
    return out, used


def slope_aspect_from_dem(z: np.ndarray, dx_m: float, dy_m: float):
    """Pente (%) et exposition (azimut de la descente, ° depuis le nord) d'une grille d'altitudes (lignes du nord au sud)."""
    gr, gc = np.gradient(z, dy_m, dx_m)
    dzdx, dzdy = gc, -gr           # est, nord
    slope = np.hypot(dzdx, dzdy) * 100.0
    aspect = (np.degrees(np.arctan2(-dzdx, -dzdy)) + 360.0) % 360.0
    return slope, aspect


def terrain_for(lon: np.ndarray, lat: np.ndarray, dx_m: float, dy_m: float, sources: list[dict]):
    """Pente (%) et direction de montée (°) par cellule. NaN là où aucun raster ne couvre."""
    warnings: list = []
    slope, used_s = mosaic(sources, "pente", lon, lat, warnings)
    aspect, used_a = mosaic(sources, "exposition", lon, lat, warnings)
    used = used_s + used_a
    if (~np.isfinite(slope)).any() or (~np.isfinite(aspect)).any():
        z, used_z = mosaic(sources, "mnt", lon, lat, warnings)
        if np.isfinite(z).any():
            zz = z.copy()
            if (~np.isfinite(zz)).any():  # bords sans donnée : valeur voisine pour le gradient, puis remis à NaN
                zz[~np.isfinite(zz)] = np.nanmean(zz)
            s2, a2 = slope_aspect_from_dem(zz, dx_m, dy_m)
            s2[~np.isfinite(z)] = np.nan
            a2[~np.isfinite(z)] = np.nan
            fill_s, fill_a = ~np.isfinite(slope) & np.isfinite(s2), ~np.isfinite(aspect) & np.isfinite(a2)
            slope[fill_s], aspect[fill_a] = s2[fill_s], a2[fill_a]
            used += used_z
    flat = np.isfinite(aspect) & (aspect < 0)
    slope[flat] = 0.0
    aspect[flat] = 0.0
    upslope = (aspect + 180.0) % 360.0
    known = np.isfinite(slope) & np.isfinite(upslope)
    return np.where(known, slope, np.nan), np.where(known, upslope, np.nan), {"rasters": used, "avertissements": warnings,
                                                                              "couverture": round(float(known.mean()), 3)}


SLOPE_EDGES = np.array([2, 5, 10, 15, 20, 30, 40, 50, 60, 80, 100, 1e9])
SLOPE_MID = np.array([0, 3.5, 7.5, 12.5, 17.5, 25, 35, 45, 55, 70, 90, 110])
N_SECTORS = 16


def classes(slope_pct: np.ndarray, upslope_deg: np.ndarray):
    """Classe de pente (0 = plat) et secteur de montée (16 × 22,5°) ; terrain inconnu → plat."""
    s = np.where(np.isfinite(slope_pct), slope_pct, 0.0)
    sb = np.searchsorted(SLOPE_EDGES, s, side="right")
    sb = np.clip(sb, 0, len(SLOPE_MID) - 1)
    sec = np.where(np.isfinite(upslope_deg), np.round(upslope_deg / (360 / N_SECTORS)) % N_SECTORS, 0).astype(int)
    sec = np.where(sb == 0, 0, sec)
    return sb.astype(int), sec
