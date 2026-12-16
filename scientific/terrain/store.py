"""
Stockage compact des rasters de relief dans PostgreSQL / PostGIS (type « raster », format WKB).

Pourquoi : sur un hébergement sans disque permanent (Render) et avec un moteur scientifique séparé de la plateforme,
un fichier déposé sur le disque de la plateforme est perdu au redémarrage et illisible par le moteur. Les rasters sont
donc découpés en tuiles et rangés dans la base (Neon), puis renvoyés au moteur quand il en a besoin.

Encodage (entiers 16 bits signés, valeur absente −32768) :
  * MNT          : altitude en DÉCIMÈTRES (−3276,7 à 3276,7 m ; Algérie : −40 à 3003 m) – le décimètre évite le bruit
                   de pente qu'introduirait un arrondi au mètre sur une maille de 30 m ;
  * pente        : degrés × 100 (une pente en % est convertie en degrés) ;
  * exposition   : degrés × 10 depuis le nord ; plat (valeur négative) → −10.
Les rasters sont reprojetés en WGS84 (EPSG:4326) à une résolution équivalente à l'original (≈ 30 m pour un MNT à 30 m).

Le format WKB des rasters PostGIS est écrit et lu directement (pas besoin des pilotes GDAL côté base, souvent
désactivés chez les hébergeurs).
"""
from __future__ import annotations

import base64
import math
import os
import struct
import tempfile

import numpy as np

NODATA = -32768
SCALE = {"mnt": 0.1, "pente": 0.01, "exposition": 0.1}
PT_16BSI = 5
TILE = 256


class StoreError(Exception):
    pass


# ------------------------------------------------------------------ WKB des rasters PostGIS
def encode_wkb(arr: np.ndarray, ulx: float, uly: float, sx: float, sy: float, srid: int = 4326) -> bytes:
    """Une bande int16, valeur absente NODATA. sx > 0, sy < 0 (nord en haut)."""
    h, w = arr.shape
    head = struct.pack("<BHHddddddiHH", 1, 0, 1, sx, sy, ulx, uly, 0.0, 0.0, srid, w, h)
    band = struct.pack("<Bh", 0x40 | PT_16BSI, NODATA)
    return head + band + np.ascontiguousarray(arr, dtype="<i2").tobytes()


def decode_wkb(b: bytes):
    """→ (tableau int16, ulx, uly, sx, sy, srid). Accepte les deux boutismes ; une seule bande 16BSI attendue."""
    endian = "<" if b[0] == 1 else ">"
    _, _, nb, sx, sy, ulx, uly, kx, ky, srid, w, h = struct.unpack(endian + "BHHddddddiHH", b[:61])
    if nb != 1:
        raise StoreError(f"tuile à {nb} bandes : une seule attendue")
    if kx or ky:
        raise StoreError("tuile tournée (skew) non prise en charge")
    flags = b[61]
    if flags & 0x80:
        raise StoreError("tuile « hors base » (out-db) non prise en charge")
    if flags & 0x0F != PT_16BSI:
        raise StoreError(f"type de pixel {flags & 0x0F} inattendu (16 bits signés)")
    off = 62 + 2
    arr = np.frombuffer(b, dtype=endian + "i2", count=w * h, offset=off).reshape(h, w)
    return arr, ulx, uly, sx, sy, srid


# ------------------------------------------------------------------ quantification
def quantize(z: np.ndarray, kind: str, unite: str | None) -> np.ndarray:
    z = np.asarray(z, dtype="float64")
    ok = np.isfinite(z)
    if kind == "mnt":
        bad = ok & ((z < -500) | (z > 3270))
        if bad.mean() > 0.01:
            raise StoreError("altitudes hors de −500…3270 m : vérifier l'unité (mètres attendus) et la valeur « sans donnée »")
        ok &= ~bad
        v = np.round(z * 10)
    elif kind == "pente":
        zz = np.degrees(np.arctan(z / 100.0)) if unite == "pourcent" else z
        ok &= (zz >= 0) & (zz <= 90)
        v = np.round(zz * 100)
    else:  # exposition
        flat = ok & (z < 0)
        ok &= (z <= 360)
        v = np.where(flat, -10, np.round(np.mod(z, 360.0) * 10))
    out = np.full(z.shape, NODATA, dtype=np.int16)
    out[ok] = v[ok].astype(np.int16)
    return out


def _res_m(ds) -> float:
    rx, ry = abs(ds.transform.a), abs(ds.transform.e)
    if ds.crs.is_geographic:
        lat = (ds.bounds.top + ds.bounds.bottom) / 2
        return float((rx * 111_320 * math.cos(math.radians(lat)) + ry * 110_574) / 2)
    return float((rx + ry) / 2)


# ------------------------------------------------------------------ import par morceaux (mémoire bornée)
# Le fichier reçu est écrit sur le disque temporaire du moteur ; la grille cible (WGS84) est calculée à partir des
# seules métadonnées ; les tuiles sont ensuite produites par lots, chacune lue à travers une reprojection « virtuelle »
# (WarpedVRT) : la mémoire utilisée ne dépend que de la taille d'une tuile, pas de celle du MNT.
UPLOAD_DIR = os.path.join(tempfile.gettempdir(), "fdz_rasters")
# Cache de blocs de GDAL : par défaut 5 % de la mémoire de la MACHINE (pas celle du conteneur) – sur un hébergeur
# à 512 Mo, il peut à lui seul dépasser la limite. Plafonné ici (Mo), réglable par la variable d'environnement.
GDAL_CACHE_MB = int(os.environ.get("FDZ_GDAL_CACHE_MB", "64"))
# GDAL lit ce réglage UNE fois, au premier accès au cache : il doit être fixé avant toute ouverture de raster.
os.environ.setdefault("GDAL_CACHEMAX", str(GDAL_CACHE_MB))


def upload_path(upload_id: str) -> str:
    if not upload_id.isalnum():
        raise StoreError("identifiant de dépôt invalide")
    return os.path.join(UPLOAD_DIR, f"{upload_id}.tif")


def purge_uploads(max_age_s: int = 7200):
    import time
    if not os.path.isdir(UPLOAD_DIR):
        return
    for f in os.listdir(UPLOAD_DIR):
        p = os.path.join(UPLOAD_DIR, f)
        try:
            if time.time() - os.path.getmtime(p) > max_age_s:
                os.remove(p)
        except OSError:
            pass


def plan(path: str, tile: int = TILE) -> dict:
    """Grille cible et nombre de tuiles, sans lire les pixels."""
    import rasterio
    from rasterio.warp import calculate_default_transform, transform_bounds
    try:
        src = rasterio.open(path)
    except Exception as e:  # noqa: BLE001
        raise StoreError(f"fichier illisible (GeoTIFF attendu) : {e}") from e
    with src:
        if src.crs is None:
            raise StoreError("raster sans système de coordonnées (CRS) : fichier GeoTIFF géoréférencé requis")
        if src.count < 1:
            raise StoreError("raster sans bande")
        b = transform_bounds(src.crs, "EPSG:4326", *src.bounds, densify_pts=21)
        res_m = _res_m(src)
        if src.crs.to_epsg() == 4326:
            T, w, h = src.transform, src.width, src.height
        else:
            lat0 = (b[1] + b[3]) / 2
            rx = res_m / (111_320 * math.cos(math.radians(lat0)))
            ry = res_m / 110_574
            T, w, h = calculate_default_transform(src.crs, "EPSG:4326", src.width, src.height, *src.bounds, resolution=(rx, ry))
        nodata = src.nodata
        crs = src.crs.to_string()
    nx, ny = math.ceil(w / tile), math.ceil(h / tile)
    return {
        "crs_origine": crs, "bounds_4326": [float(x) for x in b], "resolution_m": round(res_m, 2), "largeur": int(w), "hauteur": int(h),
        "transform": [T.a, T.b, T.c, T.d, T.e, T.f], "tuiles_max": nx * ny, "tuiles_x": nx, "octets_max": int(w) * int(h) * 2,
        "nodata_source": None if nodata is None or (isinstance(nodata, float) and math.isnan(nodata)) else float(nodata),
    }


def tiles_batch(path: str, pl: dict, kind: str, unite: str | None, start: int, count: int, tile: int = TILE) -> dict:
    """Tuiles n° start … start+count−1 (ordre ligne par ligne). Les tuiles entièrement vides sont omises."""
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.transform import Affine
    from rasterio.vrt import WarpedVRT
    from rasterio.windows import Window

    if kind not in SCALE:
        raise StoreError(f"nature de raster inconnue : {kind}")
    with rasterio.Env(GDAL_CACHEMAX=GDAL_CACHE_MB):
        return _tiles_batch(path, pl, kind, unite, start, count, tile)


def _tiles_batch(path, pl, kind, unite, start, count, tile):
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.transform import Affine
    from rasterio.vrt import WarpedVRT
    from rasterio.windows import Window

    T = Affine(*pl["transform"])
    w, h, nx = pl["largeur"], pl["hauteur"], pl["tuiles_x"]
    out, valid, bad, vmin, vmax = [], 0, 0, math.inf, -math.inf
    with rasterio.open(path) as src:
        opts = dict(crs="EPSG:4326", transform=T, width=w, height=h, dtype="float32", nodata=np.nan,
                    resampling=Resampling.nearest if kind == "exposition" else Resampling.bilinear)
        if pl.get("nodata_source") is not None:
            opts["src_nodata"] = pl["nodata_source"]
        with WarpedVRT(src, **opts) as vrt:
            for k in range(start, min(start + count, pl["tuiles_max"])):
                r0, c0 = (k // nx) * tile, (k % nx) * tile
                win = Window(c0, r0, min(tile, w - c0), min(tile, h - r0))
                z = vrt.read(1, window=win).astype("float64")
                if pl.get("nodata_source") is not None:
                    z[z == pl["nodata_source"]] = np.nan
                finite = np.isfinite(z)
                q, nbad = _quantize_count(z, kind, unite)
                bad += nbad
                ok = q != NODATA
                if not ok.any():
                    continue
                valid += int(ok.sum())
                v = q[ok].astype(float) * SCALE[kind]
                if kind == "exposition":
                    v = v[v >= 0] if (v >= 0).any() else v
                vmin, vmax = min(vmin, float(v.min())), max(vmax, float(v.max()))
                out.append({"n": k, "wkb": base64.b64encode(encode_wkb(q, T.c + c0 * T.a, T.f + r0 * T.e, T.a, T.e)).decode()})
                del z, finite
    return {"tuiles": out, "suivant": min(start + count, pl["tuiles_max"]), "fini": start + count >= pl["tuiles_max"],
            "pixels_valides": valid, "pixels_hors_plage": bad, "min": None if valid == 0 else vmin, "max": None if valid == 0 else vmax}


def _quantize_count(z: np.ndarray, kind: str, unite: str | None):
    """Comme quantize, mais compte les valeurs hors plage au lieu de refuser (décision prise sur l'ensemble du raster)."""
    if kind == "mnt":
        ok = np.isfinite(z)
        bad = ok & ((z < -500) | (z > 3270))
        zz = np.where(bad, np.nan, z)
        return quantize(zz, kind, unite), int(bad.sum())
    return quantize(z, kind, unite), 0


# ------------------------------------------------------------------ reconstitution pour le calcul
def tiles_to_geotiff(tiles_b64: list[str], kind: str, path: str) -> str:
    """Assemble des tuiles d'un même raster en un GeoTIFF float32 temporaire (unités physiques, NaN = absent)."""
    import rasterio
    from rasterio.transform import Affine

    dec = [decode_wkb(base64.b64decode(t)) for t in tiles_b64]
    if not dec:
        raise StoreError("aucune tuile")
    sx, sy = dec[0][3], dec[0][4]
    west = min(d[1] for d in dec)
    north = max(d[2] for d in dec)
    east = max(d[1] + d[0].shape[1] * sx for d in dec)
    south = min(d[2] + d[0].shape[0] * sy for d in dec)
    w, h = int(round((east - west) / sx)), int(round((south - north) / sy))
    out = np.full((h, w), np.nan, dtype="float32")
    for arr, ulx, uly, *_ in dec:
        c0, r0 = int(round((ulx - west) / sx)), int(round((uly - north) / sy))
        a = arr.astype("float32")
        a[arr == NODATA] = np.nan
        if kind == "exposition":
            a = np.where(arr == -10, -1.0, a * SCALE[kind])
        else:
            a = a * SCALE[kind]
        a[arr == NODATA] = np.nan
        out[r0:r0 + a.shape[0], c0:c0 + a.shape[1]] = a
    with rasterio.open(path, "w", driver="GTiff", width=w, height=h, count=1, dtype="float32", crs="EPSG:4326",
                       transform=Affine(sx, 0, west, 0, sy, north), nodata=np.nan, compress="deflate") as ds:
        ds.write(out, 1)
    return path


class Materialized:
    """Contexte : remplace les sources « tuiles » par des fichiers temporaires, supprimés à la sortie.
    Pente fournie en tuiles : déjà en degrés (unite forcée à « degres »)."""

    def __init__(self, sources: list[dict] | None):
        self.sources = sources or []
        self.files: list[str] = []

    def __enter__(self) -> list[dict]:
        out = []
        for s in self.sources:
            if s.get("tuiles"):
                fd, p = tempfile.mkstemp(suffix=".tif", prefix="relief_")
                os.close(fd)
                self.files.append(p)
                tiles_to_geotiff(s["tuiles"], s.get("kind", "mnt"), p)
                s = {k: v for k, v in s.items() if k != "tuiles"} | {"path": p}
                if s.get("kind") == "pente":
                    s["unite"] = "degres"
            out.append(s)
        return out

    def __exit__(self, *exc):
        for p in self.files:
            try:
                os.remove(p)
            except OSError:
                pass
        return False
