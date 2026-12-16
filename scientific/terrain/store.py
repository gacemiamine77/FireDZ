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


# ------------------------------------------------------------------ préparation à l'import
def prepare(data: bytes, kind: str, unite: str | None = None, tile: int = TILE) -> dict:
    """GeoTIFF (octets) → tuiles WKB (base64) en EPSG:4326, quantifiées en int16."""
    import rasterio
    from rasterio.io import MemoryFile
    from rasterio.warp import Resampling, calculate_default_transform, reproject, transform_bounds

    if kind not in SCALE:
        raise StoreError(f"nature de raster inconnue : {kind}")
    try:
        mf = MemoryFile(data)
        src = mf.open()
    except Exception as e:  # noqa: BLE001
        raise StoreError(f"fichier illisible (GeoTIFF attendu) : {e}") from e
    with src:
        if src.crs is None:
            raise StoreError("raster sans système de coordonnées (CRS) : fichier GeoTIFF géoréférencé requis")
        crs_src = src.crs.to_string()
        b = transform_bounds(src.crs, "EPSG:4326", *src.bounds, densify_pts=21)
        lat0 = (b[1] + b[3]) / 2
        res_m = _res_m(src)
        if src.crs.to_epsg() == 4326:
            z = src.read(1, masked=True).astype("float64").filled(np.nan)
            transform, w, h = src.transform, src.width, src.height
        else:
            # même résolution qu'à l'origine, exprimée en degrés (pixels « carrés au sol »)
            rx = res_m / (111_320 * math.cos(math.radians(lat0)))
            ry = res_m / 110_574
            transform, w, h = calculate_default_transform(src.crs, "EPSG:4326", src.width, src.height, *src.bounds, resolution=(rx, ry))
            z = np.full((h, w), np.nan)
            nod = src.nodata
            reproject(rasterio.band(src, 1), z, src_nodata=nod, dst_nodata=np.nan, dst_transform=transform, dst_crs="EPSG:4326",
                      resampling=Resampling.nearest if kind == "exposition" else Resampling.bilinear)
            if nod is not None:
                z[z == nod] = np.nan

    q = quantize(z, kind, unite)
    sx, sy, ulx, uly = transform.a, transform.e, transform.c, transform.f
    tiles = []
    valid = int((q != NODATA).sum())
    for r0 in range(0, h, tile):
        for c0 in range(0, w, tile):
            t = q[r0:r0 + tile, c0:c0 + tile]
            if not (t != NODATA).any():
                continue
            tiles.append(base64.b64encode(encode_wkb(t, ulx + c0 * sx, uly + r0 * sy, sx, sy)).decode())
    if not tiles:
        raise StoreError("aucune valeur valide dans le raster")
    vals = q[q != NODATA].astype(float) * SCALE[kind]
    return {
        "tuiles": tiles, "crs_origine": crs_src, "bounds_4326": [float(x) for x in b], "resolution_m": round(res_m, 2),
        "largeur": w, "hauteur": h, "pixels_valides": valid, "octets": int(sum(len(t) * 3 // 4 for t in tiles)),
        "echelle": SCALE[kind], "min": float(vals.min()), "max": float(vals.max()),
    }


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
