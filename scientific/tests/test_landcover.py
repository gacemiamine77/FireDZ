"""Carte des combustibles depuis l'occupation du sol (tuiles de type ESA WorldCover, synthétiques ici)."""
import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

from fire_model_engine.engines import ENGINES
from fire_model_engine.landcover import LandcoverError, sample_classes, tile_name

MAPPING = {"10": "A9", "20": "A6", "30": "A1", "40": "A3", "50": "NB", "60": "NB", "80": "NB"}


@pytest.fixture(scope="module")
def tiles(tmp_path_factory):
    d = tmp_path_factory.mktemp("wc")
    res = 0.001  # tuile basse résolution (la vraie est à 10 m) : 3000 × 3000
    arr = np.full((3000, 3000), 20, dtype=np.uint8)          # arbustes partout
    arr[:, 1500:] = 40                                        # cultures à l'est de 7,5° E
    arr[1400:1420, :] = 80                                    # bande d'eau vers 37,6° N
    with rasterio.open(d / "WC_N36E006_Map.tif", "w", driver="GTiff", width=3000, height=3000, count=1, dtype="uint8",
                       crs="EPSG:4326", transform=from_origin(6.0, 39.0, res, res), tiled=True, compress="deflate") as ds:
        ds.write(arr, 1)
    return str(d / "WC_{tuile}_Map.tif")


def test_tile_names():
    assert tile_name(36.9, 7.7) == "N36E006"
    assert tile_name(-0.5, -1.2) == "S03W003"


def test_sampling_reads_the_right_classes(tiles):
    lon = np.array([[7.0, 8.0], [7.0, 8.0]])
    lat = np.array([[37.0, 37.0], [37.59, 37.59]])
    c = sample_classes(lon, lat, tiles, 100)
    assert c.tolist() == [[20, 40], [80, 80]]
    with pytest.raises(LandcoverError):
        sample_classes(np.array([[1.0]]), np.array([[30.0]]), tiles, 100)


BASE = {"start_time": "2026-07-15T12:00:00Z", "horizons_min": [30, 60], "ignition": {"lon": 7.49, "lat": 37.2},
        "weather": {"wind_speed_kmh": 25, "wind_from_deg": 270, "temp_c": 34, "rh_pct": 22}, "resolution_m": 60}


def test_engine_uses_landcover_and_inventory_has_priority(tiles):
    raw = {**BASE, "fuels": {"outside": "A1", "landcover": {"source": tiles, "correspondance": MAPPING, "nom": "test", "attribution": "© test"},
                             "polygons": [{"label": "Massif test", "fuel": "A10", "geometry": {"type": "Polygon", "coordinates": [[
                                 [7.40, 37.15], [7.45, 37.15], [7.45, 37.25], [7.40, 37.25], [7.40, 37.15]]]}}]}}
    r = ENGINES["rothermel_mtt"].run_simulation(raw)
    share = r["resultats"]["repartition_combustibles"] if "resultats" in r else r.get("repartition_combustibles") or r["synthese"]["repartition_combustibles"]
    assert share.get("A6", 0) > 0 and share.get("A3", 0) > 0 and share.get("A10", 0) > 0
    assert share.get("A1", 0) == 0  # plus d'hypothèse « herbe courte » : tout est couvert par la carte
    hyp = [a for a in r["hypotheses"] if a["parametre"] == "combustible hors massifs recensés"]
    assert hyp and hyp[0]["valeur"] == "carte d'occupation du sol" and "Arbustes" in hyp[0]["remarque"] and "© test" in hyp[0]["remarque"]


def test_unreadable_source_is_reported_not_hidden(tmp_path):
    raw = {**BASE, "fuels": {"outside": "A1", "landcover": {"source": str(tmp_path / "absent_{tuile}.tif"), "correspondance": MAPPING}}}
    r = ENGINES["rothermel_mtt"].run_simulation(raw)
    assert any("Occupation du sol indisponible" in w for w in r["avertissements"])
    hyp = [a for a in r["hypotheses"] if a["parametre"] == "combustible hors massifs recensés"]
    assert hyp[0]["valeur"] == "A1" and "n'a pas pu être lue" in hyp[0]["remarque"]
