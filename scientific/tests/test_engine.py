import math

import numpy as np
import pytest
from shapely.geometry import Polygon, box

from fire_model_engine.engines import ENGINES, HuygensEllipse, PreparedInputs, RothermelMTT
from fire_model_engine.fuels import FUEL_MODELS, fuel_for_vegetation
from fire_model_engine.metrics import brier_and_calibration, compare_perimeters
from fire_model_engine.rothermel import Moisture, directional_ros, estimate_dead_moisture, ffmc_to_moisture, rothermel

# Référence : Anderson (1982), tableau des modèles à 8 % (morts) / 100 % (vivants), vent mi-flamme 5 mi/h, sans pente.
ANDERSON_REF_CH_H = {"A1": 78, "A2": 35, "A3": 104, "A4": 75, "A6": 32, "A8": 1.6, "A9": 7.5, "A10": 7.9, "A11": 6, "A12": 13, "A13": 13.5}


@pytest.mark.parametrize("code,ref", ANDERSON_REF_CH_H.items())
def test_rothermel_matches_anderson_reference(code, ref):
    r = rothermel(FUEL_MODELS[code], Moisture(0.08, 0.09, 0.10, 1.0, 1.0), 5 * 1.609344, 0)
    ch_h = r.ros_head_m_min / 0.3048 * 60 / 66
    assert abs(ch_h - ref) / ref < 0.12, f"{code}: {ch_h:.1f} ch/h vs {ref}"


def test_rothermel_physics_monotonic():
    fm = FUEL_MODELS["A4"]
    dry = rothermel(fm, Moisture(0.04, 0.05, 0.06, 0.6, 0.8), 10, 0).ros_head_m_min
    wet = rothermel(fm, Moisture(0.12, 0.13, 0.14, 0.6, 0.8), 10, 0).ros_head_m_min
    calm = rothermel(fm, Moisture(0.04, 0.05, 0.06, 0.6, 0.8), 0, 0)
    slope = rothermel(fm, Moisture(0.04, 0.05, 0.06, 0.6, 0.8), 0, 0, 40, 90)
    assert dry > wet > 0
    assert calm.length_to_breadth == pytest.approx(1.0, abs=0.01)
    assert slope.ros_head_m_min > calm.ros_head_m_min and slope.heading_deg == pytest.approx(90, abs=1)
    assert rothermel(FUEL_MODELS["NB"], Moisture(0.05, 0.05, 0.05, 1, 1), 10, 0).ros_head_m_min == 0


def test_directional_ros_ellipse():
    r = rothermel(FUEL_MODELS["A1"], Moisture(0.06, 0.07, 0.08, 1, 1), 15, 90)
    assert r.heading_deg == pytest.approx(90)
    assert directional_ros(r, 90) == pytest.approx(r.ros_head_m_min)
    assert directional_ros(r, 270) == pytest.approx(r.ros_back_m_min, rel=1e-6)
    assert directional_ros(r, 0) < r.ros_head_m_min


def test_moisture_estimates():
    assert 0.03 < estimate_dead_moisture(35, 15) < 0.06
    assert estimate_dead_moisture(20, 80) > estimate_dead_moisture(35, 15)
    assert ffmc_to_moisture(92) == pytest.approx(147.2 * 9 / 151.5 / 100, abs=1e-6)  # Van Wagner 1987


def test_vegetation_mapping():
    assert fuel_for_vegetation("Chêne-liège et maquis")[0] == "A4"
    assert fuel_for_vegetation("Pin d'Alep")[0] == "A7"


BASE = {"start_time": "2026-07-15T12:00:00Z", "horizons_min": [30, 60], "ignition": {"lon": 4.43, "lat": 36.73},
        "weather": {"wind_speed_kmh": 20, "wind_from_deg": 270, "temp_c": 34, "rh_pct": 22}, "fuel_override": "A1"}


def test_missing_parameters_are_reported_not_invented():
    rep = RothermelMTT().validate_inputs({"start_time": "2026-07-15T12:00:00Z", "ignition": {"lon": 4, "lat": 36}})
    assert not rep.ok and any("vent" in m for m in rep.missing)
    p = PreparedInputs(BASE)
    params = {a["parametre"] for a in p.assumptions}
    assert {"pente", "humidité d1", "facteur d'ajustement du vent (10 m → mi-flamme)"} <= params


def test_mtt_spreads_downwind_and_grows():
    r = RothermelMTT().run_simulation(BASE)
    h30, h60 = r["horizons"]
    assert h60["surface_ha"] > h30["surface_ha"] > 0
    assert abs(h60["direction_deg"] - 90) < 10
    ell = HuygensEllipse().run_simulation(BASE)
    # vitesses de tête cohérentes entre le moteur sur grille et l'ellipse analytique (±20 %)
    assert h60["vitesse_moyenne_m_min"] == pytest.approx(ell["horizons"][1]["vitesse_moyenne_m_min"], rel=0.2)


def test_fuel_heterogeneity_slows_fire():
    # Bande de litière compacte (A8, très lente) à l'est du point d'éclosion
    strip = box(4.445, 36.70, 4.46, 36.76)
    inp = {**BASE, "fuel_override": None, "fuels": {"outside": "A1", "polygons": [{"geometry": strip.__geo_interface__, "fuel": "A8", "label": "bande"}]}}
    with_strip = RothermelMTT().run_simulation(inp)["horizons"][1]["surface_ha"]
    without = RothermelMTT().run_simulation(BASE)["horizons"][1]["surface_ha"]
    assert with_strip < without


def test_ensemble_produces_envelopes_and_uncertainty():
    r = RothermelMTT().run_simulation({**BASE, "ensemble": {"members": 6, "seed": 1}})
    h = r["horizons"][-1]
    assert h["incertitude"]["surface_p90_ha"] >= h["incertitude"]["surface_p10_ha"]
    assert {e["probabilite"] for e in h["enveloppes"]} == {0.1, 0.5, 0.9}


def test_hybrid_recovers_known_speed_factor():
    """Périmètres « observés » générés avec un facteur de vitesse 1,6 : la calibration doit le retrouver."""
    truth = RothermelMTT()
    truth.configure({"ros_factor": 1.6})
    first = truth.run_simulation({**BASE, "horizons_min": [20, 50, 80]})
    per = [{"observed_at": h["valid_at"], "geometry": h["prevu"]} for h in first["horizons"]]
    hyb = ENGINES["hybride_calibre"]
    hyb.configure({})
    res = hyb.run_simulation({**BASE, "start_time": per[-1]["observed_at"], "ignition": None, "initial_perimeter": per[-1]["geometry"],
                              "calibration_perimeters": per, "horizons_min": [30]})
    k = next(a for a in res["hypotheses"] if a["parametre"].startswith("facteur de vitesse"))["valeur"]
    assert k == pytest.approx(1.6, rel=0.2)


def test_backtest_against_observed():
    truth = RothermelMTT()
    truth.configure({})
    sim = truth.run_simulation({**BASE, "horizons_min": [30, 60]})
    per = [{"observed_at": h["valid_at"], "geometry": h["prevu"]} for h in sim["horizons"]]
    rep = RothermelMTT().validate_model([{"id": "f1", "perimeters": per, "inputs": BASE}])
    assert rep["evaluations"] == 1 and rep["moyennes"]["iou"] > 0.8


def test_metrics():
    a = Polygon([(0, 0), (100, 0), (100, 100), (0, 100)])
    b = Polygon([(50, 0), (150, 0), (150, 100), (50, 100)])
    m = compare_perimeters(a, b)
    assert m["iou"] == pytest.approx(1 / 3, abs=1e-3)
    assert m["dice"] == pytest.approx(0.5, abs=1e-3)
    assert compare_perimeters(a, a)["iou"] == 1.0
    br = brier_and_calibration(np.array([1.0, 0.5, 0.0, 0.2]), np.array([1, 1, 0, 0]))
    assert br["brier"] == pytest.approx((0 + 0.25 + 0.04) / 3, abs=1e-3)


def test_forecast_wind_is_traced_with_its_source():
    raw = {**BASE, "weather": {**BASE["weather"], "forecast": [{"at": "2026-07-15T12:30:00Z", "wind_speed_kmh": 40, "wind_from_deg": 180}],
                               "forecast_source": "prévision ONM, station X à 12 km"}}
    p = PreparedInputs(raw)
    vent = [a for a in p.assumptions if a["parametre"] == "vent"]
    assert vent and vent[0]["origine"] == "prévision ONM, station X à 12 km" and "1 valeur" in vent[0]["valeur"]
    segs = p.segments(60)
    assert segs[0][2] == 20 and segs[1][2] == 40 and segs[1][3] == 180
