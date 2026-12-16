"""Facteurs sur grille : part d'occupation du sol dans un rayon, altitude et pente depuis un MNT."""
import numpy as np
import rasterio
from rasterio.transform import from_origin

from service.app import factors_landcover, factors_relief

G = {"west": 6.5, "south": 36.5, "step": 0.02, "ncols": 50, "nrows": 25}   # 6,5–7,5° E ; 36,5–37° N


def test_landcover_share(tmp_path):
    arr = np.full((3000, 3000), 20, dtype=np.uint8)
    arr[:, 1000:] = 40                                   # cultures à l'est de 7,0° E (tuile N36E006, pas 0,001°)
    with rasterio.open(tmp_path / "WC_N36E006.tif", "w", driver="GTiff", width=3000, height=3000, count=1, dtype="uint8",
                       crs="EPSG:4326", transform=from_origin(6.0, 39.0, 0.001, 0.001)) as ds:
        ds.write(arr, 1)
    cells = list(range(G["ncols"] * G["nrows"]))
    r = factors_landcover({"grid": G, "cellules": cells, "classes": [40], "rayon_m": 0, "source": str(tmp_path / "WC_{tuile}.tif")})
    v = np.array(r["values"], dtype=float).reshape(G["nrows"], G["ncols"])
    assert v[:, :20].max() == 0 and v[:, 30:].min() == 1     # ouest : arbustes ; est : cultures
    r2 = factors_landcover({"grid": G, "cellules": cells, "classes": [40], "rayon_m": 5000, "source": str(tmp_path / "WC_{tuile}.tif")})
    v2 = np.array(r2["values"], dtype=float).reshape(G["nrows"], G["ncols"])
    assert 0.2 < v2[12, 25] < 0.8                            # mélange à la limite avec un rayon de 5 km


def test_relief(tmp_path):
    # MNT incliné vers l'est : +10 m par 0,001° de longitude (~ 9 m/0,9 km → environ 0,64°) ; plat au nord
    z = np.tile(np.arange(2000, dtype=np.float32) * 10.0, (1000, 1))
    with rasterio.open(tmp_path / "mnt.tif", "w", driver="GTiff", width=2000, height=1000, count=1, dtype="float32",
                       crs="EPSG:4326", transform=from_origin(6.0, 37.5, 0.001, 0.001), nodata=-9999) as ds:
        ds.write(z, 1)
    cells = list(range(G["ncols"] * G["nrows"]))
    src = [{"kind": "mnt", "path": str(tmp_path / "mnt.tif"), "nom": "MNT wilaya"}]
    alt = np.array(factors_relief({"grid": G, "cellules": cells, "variable": "altitude", "sources": src})["values"], dtype=float)
    pente = np.array(factors_relief({"grid": G, "cellules": cells, "variable": "pente", "sources": src})["values"], dtype=float)
    est = np.array(factors_relief({"grid": G, "cellules": cells, "variable": "exposition_est", "sources": src})["values"], dtype=float)
    nord = np.array(factors_relief({"grid": G, "cellules": cells, "variable": "exposition_nord", "sources": src})["values"], dtype=float)
    # le terrain monte vers l'est : les versants regardent l'OUEST
    assert np.nanmedian(est) < -0.95 and abs(np.nanmedian(nord)) < 0.05
    a = alt.reshape(G["nrows"], G["ncols"])
    assert a[0, 0] < a[0, -1]                                 # l'altitude croît vers l'est
    expected = np.degrees(np.arctan(10 / (0.001 * 111320 * np.cos(np.radians(36)))))
    assert np.nanmean(pente) == np.nanmean(pente) and abs(np.nanmedian(pente) - expected) < 0.2
