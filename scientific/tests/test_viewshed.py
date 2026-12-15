"""Champ de vision sur MNT SYNTHÉTIQUES (géométrie contrôlée)."""
import math
import numpy as np
import pytest
from shapely.geometry import shape, Point

from terrain.viewshed import viewshed, synthetic_dem, inspect_dem


@pytest.fixture(scope="module")
def ridge(tmp_path_factory):
    return synthetic_dem(str(tmp_path_factory.mktemp("dem") / "ridge.tif"), size=801)


@pytest.fixture(scope="module")
def flat(tmp_path_factory):
    return synthetic_dem(str(tmp_path_factory.mktemp("dem") / "flat.tif"), size=401, res_deg=0.003, ridge_h=0.0)


def test_inspect(ridge):
    i = inspect_dem(ridge)
    assert i.crs == "EPSG:4326" and 25 < i.resolution_m < 30
    assert i.z_min == pytest.approx(300, abs=1) and i.z_max > 850


def test_ridge_masks_the_far_side(ridge):
    r = viewshed(ridge, 4.47, 36.6, radius_m=7000, observer_height_m=10)
    g = shape(r["geometry"])
    assert g.contains(Point(4.50, 36.6))          # avant la crête
    assert g.contains(Point(4.53, 36.6))          # sommet de la crête
    assert not g.contains(Point(4.545, 36.61))     # derrière la crête
    assert g.contains(Point(4.43, 36.6))          # côté ouest (plateau dégagé)
    assert 0.5 < r["visible_ratio"] < 0.99
    assert r["observer_altitude_m"] == pytest.approx(300, abs=1)


def test_earth_curvature_and_target_height(flat):
    near = viewshed(flat, 4.5, 36.6, radius_m=40000, observer_height_m=10, target_height_m=0)
    g = shape(near["geometry"])
    # horizon géométrique (k=0,13) pour 10 m : ≈ 12 km ; au-delà le sol n'est plus visible
    assert g.contains(Point(4.5 + 8000 / (111320 * math.cos(math.radians(36.6))), 36.6))
    assert not g.contains(Point(4.5 + 25000 / (111320 * math.cos(math.radians(36.6))), 36.6))
    smoke = viewshed(flat, 4.5, 36.6, radius_m=40000, observer_height_m=10, target_height_m=100)
    assert shape(smoke["geometry"]).contains(Point(4.5 + 25000 / (111320 * math.cos(math.radians(36.6))), 36.6))
    assert smoke["area_km2"] > near["area_km2"]


def test_outside_dem(ridge):
    with pytest.raises(ValueError):
        viewshed(ridge, 6.0, 36.6, radius_m=3000)
