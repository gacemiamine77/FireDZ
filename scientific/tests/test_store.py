"""Stockage des rasters en tuiles (WKB PostGIS) : aller-retour, reprojection, quantification, reconstitution."""
import base64
import io
import os

import numpy as np
import pytest

rasterio = pytest.importorskip("rasterio")
from rasterio.transform import from_origin  # noqa: E402

from terrain import store  # noqa: E402
from fire_model_engine import terrain  # noqa: E402


def prepare(data: bytes, kind: str, unite=None, tmp=None):
    """Chemin réel de l'import : dépôt sur disque, plan, puis lots de tuiles."""
    import tempfile
    fd, p = tempfile.mkstemp(suffix=".tif")
    os.write(fd, data)
    os.close(fd)
    try:
        pl = store.plan(p)
        tiles, k, vmin, vmax, hors, valid = [], 0, np.inf, -np.inf, 0, 0
        while True:
            b = store.tiles_batch(p, pl, kind, unite, k, 7)
            tiles += [t["wkb"] for t in b["tuiles"]]
            hors += b["pixels_hors_plage"]
            valid += b["pixels_valides"]
            if b["min"] is not None:
                vmin, vmax = min(vmin, b["min"]), max(vmax, b["max"])
            k = b["suivant"]
            if b["fini"]:
                break
        return pl | {"tuiles": tiles, "min": vmin, "max": vmax, "hors": hors, "valides": valid}
    finally:
        os.remove(p)


def _tif(arr, transform, crs, nodata=None, dtype="float32"):
    buf = io.BytesIO()
    with rasterio.MemoryFile() as mf:
        with mf.open(driver="GTiff", width=arr.shape[1], height=arr.shape[0], count=1, dtype=dtype, crs=crs, transform=transform, nodata=nodata) as ds:
            ds.write(arr.astype(dtype), 1)
        buf.write(mf.read())
    return buf.getvalue()


def test_wkb_aller_retour():
    a = np.arange(12, dtype=np.int16).reshape(3, 4)
    a[0, 0] = store.NODATA
    b = store.encode_wkb(a, 4.0, 36.7, 0.001, -0.001)
    arr, ulx, uly, sx, sy, srid = store.decode_wkb(b)
    assert np.array_equal(arr, a) and (ulx, uly, sx, sy, srid) == (4.0, 36.7, 0.001, -0.001, 4326)


def test_mnt_utm_reprojete_en_tuiles_puis_reconstitue(tmp_path):
    # MNT à 30 m en UTM 31N (EPSG:32631) autour de Tizi Ouzou : plan incliné montant vers l'est (10 %)
    n = 600
    x0, y0 = 600_000, 4_060_000
    xs = np.arange(n) * 30.0
    z = 200.0 + 0.10 * np.tile(xs, (n, 1))
    z[:5, :5] = -9999
    data = _tif(z, from_origin(x0, y0, 30, 30), "EPSG:32631", nodata=-9999)
    r = prepare(data, "mnt")
    assert r["crs_origine"] == "EPSG:32631"
    assert 29 < r["resolution_m"] < 31
    assert len(r["tuiles"]) >= 4
    assert r["min"] >= 199 and r["max"] <= 200 + 0.1 * 30 * n + 1
    p = store.tiles_to_geotiff(r["tuiles"], "mnt", str(tmp_path / "m.tif"))
    # la pente recalculée depuis le MNT reconstitué : ≈ 10 %, montée vers l'est (90°)
    b = r["bounds_4326"]
    lon, lat = np.meshgrid(np.linspace(b[0] + 0.03, b[2] - 0.03, 40), np.linspace(b[3] - 0.03, b[1] + 0.03, 40))
    dx = (lon[0, 1] - lon[0, 0]) * 111_320 * np.cos(np.radians(lat.mean()))
    dy = (lat[0, 0] - lat[1, 0]) * 110_574
    slope, up, info = terrain.terrain_for(lon, lat, dx, dy, [{"kind": "mnt", "path": p, "nom": "MNT"}])
    assert abs(np.nanmedian(slope) - 10) < 1.0
    assert abs(np.nanmedian(up) - 90) < 8


def test_quantification_pente_exposition_et_controles():
    q = store.quantize(np.array([[10.0, 100.0, np.nan]]), "pente", "pourcent")
    assert q[0, 0] == round(np.degrees(np.arctan(0.1)) * 100) and q[0, 1] == 4500 and q[0, 2] == store.NODATA
    e = store.quantize(np.array([[-1.0, 359.9, 0.0]]), "exposition", None)
    assert list(e[0]) == [-10, 3599, 0]
    with pytest.raises(store.StoreError, match="altitudes"):
        store.quantize(np.full((10, 10), 5000.0), "mnt", None)


def test_materialise_et_nettoie(tmp_path):
    z = np.full((300, 300), 500.0)
    data = _tif(z, from_origin(4.0, 36.8, 0.00027, 0.00027), "EPSG:4326")
    r = prepare(data, "mnt")
    with store.Materialized([{"kind": "mnt", "tuiles": r["tuiles"], "nom": "x"}, {"kind": "mnt", "path": "/autre.tif"}]) as srcs:
        p = srcs[0]["path"]
        assert os.path.exists(p) and "tuiles" not in srcs[0] and srcs[1]["path"] == "/autre.tif"
        v = terrain.sample_raster(p, np.array([4.02]), np.array([36.78]))
        assert abs(v[0] - 500) < 0.05
    assert not os.path.exists(p)


def test_sans_crs_refuse():
    data = _tif(np.ones((10, 10)), from_origin(0, 10, 1, 1), None)
    with pytest.raises(store.StoreError, match="CRS"):
        prepare(data, "mnt")


def test_valeurs_hors_plage_comptees():
    z = np.full((300, 300), 400.0)
    z[:30, :] = 9999  # 10 % de valeurs aberrantes
    r = prepare(_tif(z, from_origin(4.0, 36.8, 0.00027, 0.00027), "EPSG:4326"), "mnt")
    assert r["hors"] == 30 * 300 and r["valides"] == 270 * 300


def test_memoire_bornee_sur_un_grand_mnt(tmp_path):
    """Un MNT compressé de 6 000 × 6 000 px (≈ 36 M pixels) s'importe avec une mémoire bornée (offre gratuite : 512 Mo)."""
    import subprocess
    import sys
    n = 6000
    p = tmp_path / "grand.tif"
    with rasterio.open(p, "w", driver="GTiff", width=n, height=n, count=1, dtype="int16", crs="EPSG:32631",
                       transform=from_origin(450000, 4100000, 30, 30), nodata=-32768, compress="lzw", tiled=True) as ds:
        for r0 in range(0, n, 500):
            rows = np.arange(r0, r0 + 500)[:, None]
            ds.write((200 + (rows + np.arange(n)[None, :]) % 1500).astype("int16"), 1, window=rasterio.windows.Window(0, r0, n, 500))
    code = f"""
import sys, resource; sys.path.insert(0, {repr(os.path.dirname(os.path.dirname(store.__file__)))})
from terrain import store
pl = store.plan({repr(str(p))}); k = 0; n = 0
while True:
    b = store.tiles_batch({repr(str(p))}, pl, 'mnt', None, k, 32); n += len(b['tuiles']); k = b['suivant']
    if b['fini']: break
hwm = [l for l in open('/proc/self/status') if l.startswith('VmHWM')][0].split()[1]
print(n, int(hwm) // 1024)
"""
    out = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, check=True).stdout.split()
    tuiles, mo = int(out[0]), int(out[1])
    assert tuiles > 500
    assert mo < 250, f"mémoire maximale {mo} Mo"
