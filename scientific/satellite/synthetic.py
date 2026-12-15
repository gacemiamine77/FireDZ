"""
Générateurs de fichiers SYNTHÉTIQUES (tests et démonstration hors ligne uniquement).
Ils reproduisent la structure documentée des produits (variables, projection, attributs) mais ne
sont en aucun cas des observations : l'attribut global `synthetic = "true"` et le titre l'indiquent.
"""
from __future__ import annotations

import io
import os
import tempfile
import zipfile
from datetime import datetime, timedelta, timezone

import numpy as np

MTG_A = 6378137.0
MTG_H = 35786400.0
MTG_RF = 298.257223563

# Classes illustratives (les intitulés réels de l'énumération FIR sont lus dans le fichier, pas supposés).
SYN_CLASSES = {"no_fire": 0, "possible_fire": 1, "probable_fire": 2, "cloud": 3, "space": 4}


def _fname(prefix, start: datetime, end: datetime, ext):
    f = "%Y%m%d%H%M%S"
    return f"{prefix}_{start.strftime(f)}_{end.strftime(f)}_N__O_0001_0000{ext}"


def mtg_fir_netcdf(fires: list[tuple[float, float, float]], start: datetime | None = None, window=(-10.0, 18.0, 13.0, 38.0),
                   use_enum=True, zipped=True) -> tuple[bytes, str]:
    """fires : liste (lat, lon, probabilité %). Retourne (contenu, nom de fichier)."""
    import netCDF4
    import pyproj

    start = start or datetime(2026, 8, 12, 13, 0, tzinfo=timezone.utc)
    end = start + timedelta(minutes=10)
    proj = pyproj.Proj(proj="geos", h=MTG_H, a=MTG_A, rf=MTG_RF, lon_0=0.0, sweep="y")
    # Emprise de la fenêtre en angles de balayage (radians)
    xs, ys = proj([window[0], window[2], window[0], window[2]], [window[1], window[1], window[3], window[3]])
    step = 2000.0 / MTG_H * 1.0  # ~2 km au nadir, en radians
    xr = np.arange(-max(xs) / MTG_H, -min(xs) / MTG_H, step)  # axe x du fichier orienté vers l'ouest
    yr = np.arange(max(ys) / MTG_H, min(ys) / MTG_H, -step)
    prob = np.zeros((yr.size, xr.size), dtype="i1")
    res = np.zeros((yr.size, xr.size), dtype="i1")
    for lat, lon, p in fires:
        fx, fy = proj(lon, lat)
        c = int(np.argmin(np.abs(xr - (-fx / MTG_H))))
        r = int(np.argmin(np.abs(yr - fy / MTG_H)))
        prob[r, c] = int(p)
        res[r, c] = SYN_CLASSES["probable_fire"] if p >= 70 else SYN_CLASSES["possible_fire"]
    tmp = tempfile.NamedTemporaryFile(suffix=".nc", delete=False)
    tmp.close()
    try:
        ds = netCDF4.Dataset(tmp.name, "w")
        ds.title = "SYNTHETIC – MTG FCI L2 FIR structure test file (not an observation)"
        ds.synthetic = "true"
        ds.time_coverage_start = start.strftime("%Y-%m-%dT%H:%M:%SZ")
        ds.time_coverage_end = end.strftime("%Y-%m-%dT%H:%M:%SZ")
        ds.platform = "MTI1"
        ds.product_completeness = np.int32(100)
        ds.product_timeliness = np.int32(100)
        ds.createDimension("x", xr.size)
        ds.createDimension("y", yr.size)
        vx = ds.createVariable("x", "f8", ("x",)); vx[:] = xr; vx.units = "radian"
        vy = ds.createVariable("y", "f8", ("y",)); vy[:] = yr; vy.units = "radian"
        p = ds.createVariable("mtg_geos_projection", "i4")
        p.semi_major_axis = MTG_A
        p.perspective_point_height = MTG_H
        p.inverse_flattening = MTG_RF
        p.longitude_of_projection_origin = 0.0
        p.sweep_angle_axis = "y"
        vp = ds.createVariable("fire_probability", "i1", ("y", "x"), fill_value=np.int8(-127), zlib=True)
        vp[:] = prob
        vp.units = "%"
        if use_enum:
            et = ds.createEnumType(np.int8, "fire_result_t", SYN_CLASSES)
            vr = ds.createVariable("fire_result", et, ("y", "x"), zlib=True)
        else:
            vr = ds.createVariable("fire_result", "i1", ("y", "x"), zlib=True)
            vr.flag_values = np.array(list(SYN_CLASSES.values()), dtype="i1")
            vr.flag_meanings = " ".join(SYN_CLASSES.keys())
        vr[:] = res
        ds.close()
        with open(tmp.name, "rb") as f:
            raw = f.read()
    finally:
        os.unlink(tmp.name)
    name = _fname("W_XX-EUMETSAT-Darmstadt,IMG+SAT,MTI1+FCI-2-FIR--FD------NC4E_C_EUMT", start, end, ".nc")
    if not zipped:
        return raw, name
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr(name, raw)
        z.writestr("EOPMetadata.xml", "<synthetic/>")
    return buf.getvalue(), name.replace(".nc", ".zip")


def lsasaf_frp_hdf5(pixels: list[tuple[float, float, float, float, float]], start: datetime | None = None) -> tuple[bytes, str]:
    """pixels : (lat, lon, frp MW, incertitude MW, confiance 0–1). Convention de mise à l'échelle LSA SAF (SCALING_FACTOR)."""
    import h5py

    start = start or datetime(2026, 8, 12, 13, 0, tzinfo=timezone.utc)
    buf = io.BytesIO()
    a = np.array(pixels, dtype="f8").reshape(-1, 5)
    with h5py.File(buf, "w") as f:
        f.attrs["TITLE"] = "SYNTHETIC – LSA SAF FRP-Pixel structure test file (not an observation)"
        f.attrs["synthetic"] = "true"
        f.attrs["IMAGE_ACQUISITION_TIME"] = start.strftime("%Y%m%d%H%M%S")
        f.attrs["SATELLITE"] = "MTG-I1"
        for name, col, sf, dt in (("LATITUDE", 0, 100.0, "i4"), ("LONGITUDE", 1, 100.0, "i4"), ("FRP", 2, 10.0, "i4"),
                                  ("FRP_UNCERTAINTY", 3, 10.0, "i4"), ("FIRE_CONFIDENCE", 4, 100.0, "i2")):
            d = f.create_dataset(name, data=np.round(a[:, col] * sf).astype(dt))
            d.attrs["SCALING_FACTOR"] = sf
    name = f"LSA-509_MTG_MTFRPPixel-ListProduct_MTG-FD_{start.strftime('%Y%m%d%H%M')}.h5"
    return buf.getvalue(), name
