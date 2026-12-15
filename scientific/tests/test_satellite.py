"""Lecteurs MTG FIR / LSA SAF FRP-Pixel sur fichiers SYNTHÉTIQUES respectant la structure documentée."""
import io
import zipfile
from datetime import datetime, timezone

import numpy as np
import pytest

from satellite.readers import parse_mtg_fir, parse_lsasaf_frp, times_from_filename, _cluster_points
from satellite.synthetic import mtg_fir_netcdf, lsasaf_frp_hdf5


def _dist_km(a, b):
    la1, lo1, la2, lo2 = map(np.radians, (a[0], a[1], b[0], b[1]))
    h = np.sin((la2 - la1) / 2) ** 2 + np.cos(la1) * np.cos(la2) * np.sin((lo2 - lo1) / 2) ** 2
    return 2 * 6371 * np.arcsin(np.sqrt(h))


def test_fir_geolocation_round_trip():
    fires = [(36.75, 5.06, 85), (36.20, 1.30, 60), (35.40, 0.60, 30)]  # Béjaïa, Chlef, faible
    data, name = mtg_fir_netcdf(fires)
    assert data[:2] == b"PK"
    p = parse_mtg_fir(data, name, min_probability=50)
    assert p.sensing_start.startswith("2026-08-12T13:00")
    assert p.sensing_end.startswith("2026-08-12T13:10")
    # le feu à 30 % est retenu car sa classe est « possible_fire » (énumération lue dans le fichier)
    assert len(p.detections) == 3
    for lat, lon, _ in fires:
        best = min(_dist_km((lat, lon), (d.lat, d.lon)) for d in p.detections)
        assert best < 3.0, f"écart de géolocalisation {best:.2f} km"
    d0 = max(p.detections, key=lambda d: d.fire_probability)
    assert d0.fire_probability == 85 and d0.fire_class == "probable_fire" and d0.confidence == 0.85
    assert 1800 < d0.pixel_size_m < 2200
    assert p.quality["fire_result_classes_retenues"] == [1, 2]


def test_fir_bbox_and_threshold_without_classes():
    data, name = mtg_fir_netcdf([(36.75, 5.06, 85), (33.0, -12.0, 90)], use_enum=False, window=(-15, 18, 13, 38))
    p = parse_mtg_fir(data, name, min_probability=50, fire_values=[])
    assert len(p.detections) == 1          # le feu hors Algérie (Atlantique) est exclu
    assert p.pixels_total == 2 and p.pixels_bbox == 1


def test_fir_cluster_contiguous_pixels():
    fires = [(36.75, 5.06, 80), (36.765, 5.08, 90), (36.78, 5.10, 70)]
    p = parse_mtg_fir(mtg_fir_netcdf(fires)[0])
    assert len(p.detections) == 1 and p.detections[0].pixel_count == 3
    assert p.detections[0].fire_probability == 90
    ring = p.detections[0].footprint
    assert ring[0] == ring[-1] and len(ring) == 5


def test_fir_rejects_unrelated_file():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("readme.txt", "x")
    with pytest.raises(ValueError):
        parse_mtg_fir(buf.getvalue())


def test_lsasaf_frp_scaling_and_grouping():
    pix = [(36.75, 5.06, 42.0, 6.0, 0.9), (36.76, 5.07, 18.5, 3.0, 0.7), (35.20, 2.10, 7.2, 2.1, 0.5), (45.0, 2.0, 100, 5, 1)]
    data, name = lsasaf_frp_hdf5(pix)
    p = parse_lsasaf_frp(data, name, cluster_distance_m=3000)
    assert p.sensing_start.startswith("2026-08-12T13:00")
    assert p.pixels_total == 4 and p.pixels_bbox == 3
    assert len(p.detections) == 2
    big = max(p.detections, key=lambda d: d.frp_mw)
    assert big.pixel_count == 2 and abs(big.frp_mw - 60.5) < 1e-6
    assert abs(big.frp_uncertainty_mw - (36 + 9) ** 0.5) < 1e-6
    assert big.confidence == 0.9


def test_lsasaf_missing_variables_is_explicit():
    import h5py
    buf = io.BytesIO()
    with h5py.File(buf, "w") as f:
        f.create_dataset("LAT", data=np.array([1.0]))
    with pytest.raises(ValueError, match="mapping"):
        parse_lsasaf_frp(buf.getvalue())
    # avec un mapping explicite, la lecture fonctionne
    buf = io.BytesIO()
    with h5py.File(buf, "w") as f:
        f.create_dataset("LAT", data=np.array([36.0])); f.create_dataset("LON", data=np.array([3.0])); f.create_dataset("POW", data=np.array([12.0]))
    p = parse_lsasaf_frp(buf.getvalue(), "x_202608121300.h5", mapping={"lat": ["LAT"], "lon": ["LON"], "frp": ["POW"]})
    assert len(p.detections) == 1 and p.detections[0].confidence is None
    assert any("confiance" in w for w in p.warnings)


def test_filename_times():
    s, e = times_from_filename("W_XX-EUMETSAT-Darmstadt,IMG+SAT,MTI1+FCI-2-FIR--FD------NC4E_C_EUMT_20260812130000_20260812131000_N__O_0001_0000.nc")
    assert s == datetime(2026, 8, 12, 13, 0, tzinfo=timezone.utc).isoformat() and e.endswith("13:10:00+00:00")


def test_point_clustering():
    g = _cluster_points(np.array([36.0, 36.01, 37.0]), np.array([3.0, 3.0, 3.0]), 2000)
    assert g[0] == g[1] and g[0] != g[2]
