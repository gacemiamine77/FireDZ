"""
Carte des combustibles déduite de l'occupation du sol (par défaut ESA WorldCover 10 m 2021 v200).

- Les tuiles sont des GeoTIFF optimisés pour le nuage (COG), 3° × 3°, en EPSG:4326, nommées par leur coin
  sud-ouest (ex. N36E006). Seule la fenêtre couvrant le domaine de simulation est lue (lecture HTTP partielle),
  au pas de la grille de calcul (aperçus du COG).
- La source est un modèle d'adresse contenant « {tuile} » : URL (https://…) ou chemin local (tuiles déposées
  sur le serveur, fonctionnement hors ligne).
- Chaque classe d'occupation du sol est traduite en modèle de combustible par une table de correspondance
  fournie à chaque appel (modifiable dans la plateforme). Classe absente de la table ou pixel sans donnée :
  la cellule garde le combustible par défaut, et c'est signalé.
- Licence ESA WorldCover : CC BY 4.0 – attribution « © ESA WorldCover project 2021 / Contains modified
  Copernicus Sentinel data (2021) processed by ESA WorldCover consortium ».
"""
from __future__ import annotations

import math
import os
from collections import OrderedDict

import numpy as np

WORLDCOVER_CLASSES = {
    10: "Couvert arboré", 20: "Arbustes (maquis, garrigue)", 30: "Prairies, herbacées", 40: "Cultures",
    50: "Bâti", 60: "Sol nu, végétation clairsemée", 70: "Neige et glace", 80: "Eau permanente",
    90: "Zones humides herbacées", 95: "Mangroves", 100: "Mousses et lichens",
}

os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
os.environ.setdefault("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", ".tif,.tiff")
os.environ.setdefault("GDAL_HTTP_TIMEOUT", "20")
os.environ.setdefault("GDAL_HTTP_MAX_RETRY", "1")
os.environ.setdefault("VSI_CACHE", "TRUE")

_cache: "OrderedDict[tuple, tuple]" = OrderedDict()
_failed: dict = {}  # (source, tuile) -> (instant, message) : évite de relancer une lecture qui vient d'échouer
_FAIL_TTL_S = 600
_CACHE_MAX = 12


class LandcoverError(Exception):
    pass


def tile_name(lat: float, lon: float) -> str:
    la = int(math.floor(lat / 3.0) * 3)
    lo = int(math.floor(lon / 3.0) * 3)
    return f"{'N' if la >= 0 else 'S'}{abs(la):02d}{'E' if lo >= 0 else 'W'}{abs(lo):03d}"


def _path(template: str, tile: str) -> str:
    p = template.replace("{tuile}", tile)
    return f"/vsicurl/{p}" if p.startswith(("http://", "https://")) else p


def _read_window(template: str, tile: str, west: float, south: float, east: float, north: float, step_deg: float):
    """Fenêtre de la tuile couvrant l'emprise, lue au pas demandé (plus proche voisin) ; renvoie (tableau, transformée)."""
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.windows import from_bounds

    key = (template, tile, round(west, 3), round(south, 3), round(east, 3), round(north, 3), round(step_deg, 6))
    if key in _cache:
        _cache.move_to_end(key)
        return _cache[key]
    path = _path(template, tile)
    import time
    f = _failed.get((template, tile))
    if f and time.time() - f[0] < _FAIL_TTL_S:
        raise LandcoverError(f"tuile {tile} : échec récent ({f[1]}), nouvel essai dans moins de 10 min")
    try:
        with rasterio.open(path) as ds:
            b = ds.bounds
            w, s, e, n = max(west, b.left), max(south, b.bottom), min(east, b.right), min(north, b.top)
            if w >= e or s >= n:
                out = (None, None)
            else:
                win = from_bounds(w, s, e, n, ds.transform).round_offsets().round_lengths()
                ncols = max(1, int(math.ceil((e - w) / step_deg)))
                nrows = max(1, int(math.ceil((n - s) / step_deg)))
                # jamais plus fin que la donnée source
                ncols, nrows = min(ncols, int(win.width) or 1), min(nrows, int(win.height) or 1)
                arr = ds.read(1, window=win, out_shape=(nrows, ncols), resampling=Resampling.nearest, boundless=False)
                wt = ds.window_transform(win)
                # transformée ajustée au rééchantillonnage
                tr = wt * wt.scale(win.width / arr.shape[1], win.height / arr.shape[0])
                out = (arr, tr)
    except Exception as e:  # noqa: BLE001
        _failed[(template, tile)] = (time.time(), str(e)[:200])
        raise LandcoverError(f"tuile {tile} illisible ({path}) : {e}") from e
    _cache[key] = out
    while len(_cache) > _CACHE_MAX:
        _cache.popitem(last=False)
    return out


def sample_classes(lon: np.ndarray, lat: np.ndarray, template: str, cell_m: float) -> np.ndarray:
    """Classe d'occupation du sol au centre de chaque cellule (0 = pas de donnée)."""
    west, east, south, north = float(lon.min()), float(lon.max()), float(lat.min()), float(lat.max())
    pad = 0.002
    west, east, south, north = west - pad, east + pad, south - pad, north + pad
    step = max(cell_m / 111320.0 / 2.0, 1 / 12000)  # deux échantillons par cellule, sans descendre sous 10 m
    out = np.zeros(lon.shape, dtype=np.int16)
    tiles = set()
    la = math.floor(south / 3) * 3
    while la < north:
        lo = math.floor(west / 3) * 3
        while lo < east:
            tiles.add(tile_name(la + 0.5, lo + 0.5))
            lo += 3
        la += 3
    read_any = False
    for t in sorted(tiles):
        try:
            arr, tr = _read_window(template, t, west, south, east, north, step)
        except LandcoverError as e:
            # tuile inexistante (pleine mer, hors couverture) : ignorée ; toute autre erreur est remontée
            if any(k in str(e) for k in ("404", "does not exist", "No such file", "not recognized")):
                continue
            raise
        if arr is None:
            continue
        read_any = True
        inv = ~tr
        cols, rows = inv * (lon, lat)
        cols = np.floor(cols).astype(np.int64)
        rows = np.floor(rows).astype(np.int64)
        ok = (rows >= 0) & (rows < arr.shape[0]) & (cols >= 0) & (cols < arr.shape[1])
        vals = np.zeros(lon.shape, dtype=np.int16)
        vals[ok] = arr[rows[ok], cols[ok]]
        out = np.where((out == 0) & (vals > 0), vals, out)
    if not read_any:
        raise LandcoverError("aucune tuile ne couvre la zone")
    return out


def fuel_from_classes(classes: np.ndarray, mapping: dict) -> tuple[np.ndarray, dict]:
    """Codes de combustible (chaînes, '' = non traduit) et statistiques par classe."""
    codes = np.full(classes.shape, "", dtype=object)
    stats: dict = {}
    for c in np.unique(classes):
        c = int(c)
        m = classes == c
        code = mapping.get(str(c)) if c else None
        if code:
            codes[m] = code
        stats[c] = {"classe": WORLDCOVER_CLASSES.get(c, "pas de donnée" if c == 0 else f"classe {c}"),
                    "part": round(float(m.mean()), 4), "combustible": code or None}
    return codes, stats
