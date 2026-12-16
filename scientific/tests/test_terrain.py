"""Pente et exposition par cellule depuis des rasters fournis (MNT, pente, exposition) et effet sur la propagation."""
import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

from fire_model_engine import terrain
from fire_model_engine.engines import ENGINES

LON0, LAT0 = 7.40, 36.95


def _write(path, arr, res=0.0003, nodata=-9999):
    with rasterio.open(path, "w", driver="GTiff", width=arr.shape[1], height=arr.shape[0], count=1, dtype="float32",
                       crs="EPSG:4326", transform=from_origin(LON0 - 0.15, LAT0 + 0.15, res, res), nodata=nodata) as ds:
        ds.write(arr.astype("float32"), 1)


@pytest.fixture(scope="module")
def rasters(tmp_path_factory):
    d = tmp_path_factory.mktemp("relief")
    n = 1000                                            # 0,3° × 0,3° à ~30 m
    lat_m = 0.0003 * 110574.0
    rows = np.arange(n)[:, None]
    # versant qui MONTE vers le nord : +35 % de pente (35 m pour 100 m)
    z = 2000 - rows * lat_m * 0.35 + 0 * np.arange(n)[None, :]
    _write(d / "mnt.tif", z)
    _write(d / "pente_deg.tif", np.full((n, n), np.degrees(np.arctan(0.35))))
    _write(d / "expo.tif", np.full((n, n), 180.0))       # versant exposé au SUD (la descente regarde le sud)
    return d


def test_slope_aspect_from_dem(rasters):
    lon, lat = np.meshgrid(np.linspace(LON0 - 0.05, LON0 + 0.05, 30), np.linspace(LAT0 + 0.05, LAT0 - 0.05, 30))
    dx = 0.1 / 29 * 111320 * np.cos(np.radians(LAT0))
    dy = 0.1 / 29 * 110574
    s, up, info = terrain.terrain_for(lon, lat, dx, dy, [{"kind": "mnt", "path": str(rasters / "mnt.tif"), "nom": "MNT test"}])
    assert info["couverture"] == 1
    assert np.nanmedian(s) == pytest.approx(35, abs=2)
    assert np.nanmedian(up) == pytest.approx(0, abs=3) or np.nanmedian(up) == pytest.approx(360, abs=3)   # monte vers le nord


def test_slope_and_aspect_rasters_take_priority(rasters):
    lon, lat = np.meshgrid(np.linspace(LON0 - 0.05, LON0 + 0.05, 10), np.linspace(LAT0 + 0.05, LAT0 - 0.05, 10))
    s, up, info = terrain.terrain_for(lon, lat, 300, 300, [
        {"kind": "pente", "path": str(rasters / "pente_deg.tif"), "unite": "degres", "nom": "pente"},
        {"kind": "exposition", "path": str(rasters / "expo.tif"), "nom": "expo"}])
    assert np.nanmean(s) == pytest.approx(35, abs=0.5)
    assert np.nanmean(up) == pytest.approx(0, abs=0.5)     # exposé au sud → monte vers le nord
    assert {r["kind"] for r in info["rasters"]} == {"pente", "exposition"}


BASE = {"start_time": "2026-07-15T12:00:00Z", "horizons_min": [60], "ignition": {"lon": LON0, "lat": LAT0},
        "weather": {"wind_speed_kmh": 3, "wind_from_deg": 90, "temp_c": 32, "rh_pct": 25}, "resolution_m": 30,
        "fuels": {"outside": "A2"}}


def _extent(r):
    from shapely.geometry import shape
    g = shape(r["horizons"][0]["prevu"])
    minx, miny, maxx, maxy = g.bounds
    return (maxy - LAT0) * 110574, (LAT0 - miny) * 110574


def test_fire_runs_upslope_with_dem(rasters):
    flat = ENGINES["rothermel_mtt"].run_simulation(dict(BASE))
    hill = ENGINES["rothermel_mtt"].run_simulation({**BASE, "terrain": {"rasters": [{"kind": "mnt", "path": str(rasters / "mnt.tif"), "nom": "MNT test"}]}})
    hyp = [a for a in hill["hypotheses"] if a["parametre"] == "pente"][0]
    assert "par cellule" in hyp["valeur"] and "MNT test" in hyp["origine"]
    n_flat, s_flat = _extent(flat)
    n_hill, s_hill = _extent(hill)
    assert n_hill > 1.5 * n_flat                         # beaucoup plus loin vers le haut du versant
    assert n_hill > 1.5 * s_hill                         # asymétrie montée / descente
    flat_h = [a for a in flat["hypotheses"] if a["parametre"] == "pente"][0]
    assert flat_h["valeur"] == "terrain plat"


def test_raster_outside_zone_is_reported(tmp_path, rasters):
    r = ENGINES["rothermel_mtt"].run_simulation({**BASE, "ignition": {"lon": 3.0, "lat": 36.5},
                                                  "terrain": {"rasters": [{"kind": "mnt", "path": str(rasters / "mnt.tif"), "nom": "MNT test"}]}})
    assert any("ne couvrant pas la zone" in w for w in r["avertissements"])
