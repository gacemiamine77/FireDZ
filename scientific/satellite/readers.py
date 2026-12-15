"""
Lecteurs de produits satellitaires de feux actifs MTG-FCI.

1) EUMETSAT MTG FCI L2 « Active Fire Monitoring » (FIR, collection EO:EUM:DAT:0682)
   – netCDF-4 (souvent livré en ZIP), grille géostationnaire 2 km, variables :
       fire_probability (%), fire_result (classification, type énuméré netCDF, remplissage -127),
       x, y (angles de balayage en radians), mtg_geos_projection (paramètres de projection).
   – Géolocalisation : projection « geos » (sweep = y) comme dans satpy (fci_l2_nc.py) :
       x_m = -x_rad · h ; y_m = y_rad · h  (l'axe x du fichier est orienté vers l'ouest, d'où le signe −).

2) LSA SAF MTG FRP-Pixel (MTFRPPixel) – liste de pixels de feu (lat/lon/FRP/incertitude/confiance).
   Le format exact du produit MTG n'a PAS pu être vérifié sur un fichier réel : les noms des variables
   sont recherchés parmi plusieurs variantes connues (conventions MSG FRP-PIXEL : LATITUDE, LONGITUDE,
   FRP, FRP_UNCERTAINTY, FIRE_CONFIDENCE, avec attribut SCALING_FACTOR) et peuvent être imposés via
   le paramètre `mapping`. Si une variable indispensable manque, le lecteur échoue explicitement.

Les pixels contigus d'une même scène sont regroupés (composantes connexes) en une détection unique
avec centroïde pondéré, nombre de pixels et emprise. Rien n'est inventé : une valeur absente reste nulle.
"""
from __future__ import annotations

import io
import re
import zipfile
from dataclasses import dataclass, field, asdict
from datetime import datetime, timezone
from typing import Any

import numpy as np

ALGERIA_BBOX = (-8.7, 18.9, 12.0, 37.2)  # lon_min, lat_min, lon_max, lat_max


@dataclass
class ParsedDetection:
    lat: float
    lon: float
    pixel_count: int
    fire_probability: float | None = None
    fire_class: str | None = None
    frp_mw: float | None = None
    frp_uncertainty_mw: float | None = None
    confidence: float | None = None        # 0–1 si fournie par le produit
    footprint: list[list[float]] | None = None  # anneau [lon, lat] fermé
    pixel_size_m: float | None = None


@dataclass
class ParsedProduct:
    kind: str
    sensing_start: str | None
    sensing_end: str | None
    platform: str | None
    detections: list[ParsedDetection] = field(default_factory=list)
    pixels_total: int = 0           # pixels de feu dans tout le fichier
    pixels_bbox: int = 0            # pixels dans l'emprise demandée
    quality: dict[str, Any] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self):
        return asdict(self)


# ---------------------------------------------------------------- utilitaires
def _open_bytes(data: bytes, prefer_ext=(".nc", ".h5", ".hdf5", ".hdf")) -> tuple[bytes, str | None]:
    """Extrait le premier fichier de données d'une archive ZIP (format de livraison du Data Store)."""
    if data[:3] == b"BZh":                      # fichiers LSA SAF compressés en .bz2
        import bz2
        data = bz2.decompress(data)
    elif data[:2] == b"\x1f\x8b":
        import gzip
        data = gzip.decompress(data)
    if data[:2] == b"PK":
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            names = [n for n in z.namelist() if n.lower().endswith(prefer_ext)]
            if not names:
                raise ValueError(f"Archive sans fichier de données ({', '.join(z.namelist()[:5])})")
            names.sort(key=lambda n: z.getinfo(n).file_size, reverse=True)
            return z.read(names[0]), names[0]
    return data, None


def _nc_dataset(raw: bytes):
    import netCDF4
    return netCDF4.Dataset("inmemory.nc", mode="r", memory=raw)


def _parse_time(s: Any) -> str | None:
    if s is None:
        return None
    if isinstance(s, bytes):
        s = s.decode(errors="ignore")
    s = str(s).strip()
    for fmt in ("%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%dT%H:%M:%S", "%Y%m%d%H%M%S", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(s, fmt).replace(tzinfo=timezone.utc).isoformat()
        except ValueError:
            continue
    return None


_FNAME_TIMES = re.compile(r"_(\d{14})_(\d{14})_")      # convention MTG : ..._<début>_<fin>_...
_FNAME_ONE = re.compile(r"(\d{12,14})")


def times_from_filename(name: str | None) -> tuple[str | None, str | None]:
    if not name:
        return None, None
    m = _FNAME_TIMES.search(name)
    if m:
        return _parse_time(m.group(1)), _parse_time(m.group(2))
    m = _FNAME_ONE.search(name)
    if m:
        t = m.group(1).ljust(14, "0")
        return _parse_time(t), None
    return None, None


def _attr(ds, *names):
    for n in names:
        if n in ds.ncattrs():
            return ds.getncattr(n)
    return None


def _cluster(mask_idx_rows, mask_idx_cols, shape):
    """Composantes connexes (8-voisinage) sur une grille ; retourne une étiquette par pixel."""
    from scipy import ndimage
    m = np.zeros(shape, dtype=bool)
    m[mask_idx_rows, mask_idx_cols] = True
    labels, n = ndimage.label(m, structure=np.ones((3, 3), dtype=int))
    return labels[mask_idx_rows, mask_idx_cols], n


def _cluster_points(lat, lon, dist_m):
    """Regroupement de points (liste de pixels) par distance — union-find simple, O(n²) sur de petits volumes."""
    n = len(lat)
    parent = list(range(n))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    if n > 1 and dist_m > 0:
        la = np.radians(lat)
        lo = np.radians(lon)
        for i in range(n):
            dlat = la[i + 1:] - la[i]
            dlon = lo[i + 1:] - lo[i]
            a = np.sin(dlat / 2) ** 2 + np.cos(la[i]) * np.cos(la[i + 1:]) * np.sin(dlon / 2) ** 2
            d = 2 * 6371000 * np.arcsin(np.sqrt(np.minimum(a, 1)))
            for j in np.nonzero(d <= dist_m)[0]:
                ri, rj = find(i), find(i + 1 + int(j))
                if ri != rj:
                    parent[rj] = ri
    return np.array([find(i) for i in range(n)])


def _footprint(lats, lons, half_deg):
    lo0, lo1 = float(np.min(lons) - half_deg), float(np.max(lons) + half_deg)
    la0, la1 = float(np.min(lats) - half_deg), float(np.max(lats) + half_deg)
    return [[lo0, la0], [lo1, la0], [lo1, la1], [lo0, la1], [lo0, la0]]


# ---------------------------------------------------------------- MTG FIR (EUMETSAT)
def _fire_classes(var) -> tuple[dict[int, str], set[int]]:
    """Lit la table de classes de fire_result (type énuméré netCDF ou flag_values/flag_meanings)."""
    names: dict[int, str] = {}
    try:
        enum = var.datatype.enum_dict  # netCDF4.EnumType
        names = {int(v): k for k, v in enum.items()}
    except AttributeError:
        fv = getattr(var, "flag_values", None)
        fm = getattr(var, "flag_meanings", None)
        if fv is not None and fm is not None:
            names = {int(v): m for v, m in zip(np.atleast_1d(fv), str(fm).split())}
    fire = {v for v, n in names.items() if re.search(r"fire", n, re.I) and not re.search(r"no[_ ]?fire|not|non", n, re.I)}
    return names, fire


def parse_mtg_fir(data: bytes, file_name: str | None = None, bbox=ALGERIA_BBOX, min_probability: float = 50.0,
                  fire_values: list[int] | None = None) -> ParsedProduct:
    import pyproj

    raw, inner = _open_bytes(data)
    ds = _nc_dataset(raw)
    ds.set_auto_mask(False)
    warnings: list[str] = []
    try:
        for v in ("x", "y", "mtg_geos_projection"):
            if v not in ds.variables:
                raise ValueError(f"Variable « {v} » absente : ce fichier n'est pas un produit FCI L2 FIR reconnu.")
        if "fire_probability" not in ds.variables and "fire_result" not in ds.variables:
            raise ValueError("Ni « fire_probability » ni « fire_result » dans le fichier.")

        p = ds.variables["mtg_geos_projection"]
        a = float(p.getncattr("semi_major_axis"))
        h = float(p.getncattr("perspective_point_height"))
        rf = float(p.getncattr("inverse_flattening")) if "inverse_flattening" in p.ncattrs() else 298.257223563
        lon0 = float(p.getncattr("longitude_of_projection_origin")) if "longitude_of_projection_origin" in p.ncattrs() else 0.0
        x = np.asarray(ds.variables["x"][:], dtype="f8")
        y = np.asarray(ds.variables["y"][:], dtype="f8")
        # Les variables x/y sont éventuellement compressées (scale_factor/add_offset) : netCDF4 les applique.

        prob = None
        if "fire_probability" in ds.variables:
            pv = ds.variables["fire_probability"]
            prob = np.asarray(pv[:], dtype="f8")
            fill = getattr(pv, "_FillValue", None)
            sf = float(getattr(pv, "scale_factor", 1.0))
            of = float(getattr(pv, "add_offset", 0.0))
            if fill is not None:
                bad = prob == float(fill)
            else:
                bad = np.zeros_like(prob, dtype=bool)
            prob = prob * sf + of
            prob[bad] = np.nan
        res = None
        class_names: dict[int, str] = {}
        fire_set: set[int] = set()
        if "fire_result" in ds.variables:
            rv = ds.variables["fire_result"]
            res = np.asarray(rv[:]).astype("i2")
            class_names, fire_set = _fire_classes(rv)
            if fire_values:
                fire_set = set(int(v) for v in fire_values)
            if not fire_set:
                warnings.append("Classes de fire_result non identifiables : seule fire_probability est utilisée.")
        shape = (prob if prob is not None else res).shape

        # Pixels candidats
        cand = np.zeros(shape, dtype=bool)
        if res is not None and fire_set:
            cand |= np.isin(res, list(fire_set))
        if prob is not None:
            cand |= np.nan_to_num(prob, nan=-1) >= min_probability
        rows, cols = np.nonzero(cand)
        total = int(rows.size)

        proj = pyproj.Proj(proj="geos", h=h, a=a, rf=rf, lon_0=lon0, sweep="y")
        xm = -x[cols] * h
        ym = y[rows] * h
        lon, lat = proj(xm, ym, inverse=True)
        lon = np.asarray(lon, dtype="f8")
        lat = np.asarray(lat, dtype="f8")
        ok = np.isfinite(lon) & np.isfinite(lat) & (np.abs(lon) < 1e10)
        inb = ok & (lon >= bbox[0]) & (lon <= bbox[2]) & (lat >= bbox[1]) & (lat <= bbox[3])
        rows, cols, lon, lat = rows[inb], cols[inb], lon[inb], lat[inb]

        dets: list[ParsedDetection] = []
        if rows.size:
            lab, n = _cluster(rows, cols, shape)
            dx = float(np.abs(np.diff(x)).mean()) * h if x.size > 1 else 2000.0
            half_deg = (dx / 2) / 111_000
            for k in range(1, n + 1):
                sel = lab == k
                if not sel.any():
                    continue
                pr = prob[rows[sel], cols[sel]] if prob is not None else None
                w = np.nan_to_num(pr, nan=1.0) if pr is not None else np.ones(sel.sum())
                w = np.where(w <= 0, 1.0, w)
                cls = None
                if res is not None:
                    vals = res[rows[sel], cols[sel]]
                    top = int(np.bincount(vals - vals.min()).argmax() + vals.min())
                    cls = class_names.get(top, str(top))
                pmax = float(np.nanmax(pr)) if pr is not None and np.isfinite(pr).any() else None
                dets.append(ParsedDetection(
                    lat=float(np.average(lat[sel], weights=w)), lon=float(np.average(lon[sel], weights=w)),
                    pixel_count=int(sel.sum()), fire_probability=pmax, fire_class=cls,
                    confidence=None if pmax is None else round(pmax / 100.0, 3),
                    footprint=_footprint(lat[sel], lon[sel], half_deg), pixel_size_m=round(dx),
                ))

        # Horodatage : attributs globaux puis nom de fichier
        s0 = _parse_time(_attr(ds, "time_coverage_start", "sensing_start_time", "start_time"))
        s1 = _parse_time(_attr(ds, "time_coverage_end", "sensing_end_time", "end_time"))
        if not s0:
            s0, s1b = times_from_filename(file_name or inner)
            s1 = s1 or s1b
            if s0:
                warnings.append("Heure d'acquisition déduite du nom de fichier (attributs globaux absents).")
        if not s0:
            warnings.append("Heure d'acquisition introuvable dans le fichier.")
        quality = {}
        for k in ("product_completeness", "product_timeliness", "processing_level", "facility_or_tool", "platform"):
            v = _attr(ds, k)
            if v is not None:
                quality[k] = v if not isinstance(v, (np.generic,)) else v.item()
        if class_names:
            quality["fire_result_classes"] = {str(k): v for k, v in class_names.items()}
            quality["fire_result_classes_retenues"] = sorted(fire_set)
        return ParsedProduct(kind="mtg_fir", sensing_start=s0, sensing_end=s1, platform=_attr(ds, "platform", "platform_name"),
                             detections=dets, pixels_total=total, pixels_bbox=int(rows.size), quality=quality, warnings=warnings)
    finally:
        ds.close()


# ---------------------------------------------------------------- LSA SAF MTG FRP-Pixel
DEFAULT_FRP_MAPPING = {
    "lat": ["LATITUDE", "latitude", "lat", "Latitude"],
    "lon": ["LONGITUDE", "longitude", "lon", "Longitude"],
    "frp": ["FRP", "frp", "fire_radiative_power"],
    "frp_uncertainty": ["FRP_UNCERTAINTY", "frp_uncertainty", "FRP_UNC"],
    "confidence": ["FIRE_CONFIDENCE", "fire_confidence", "confidence", "CONFIDENCE"],
    "pixel_size": ["PIXEL_SIZE", "pixel_size", "PIXEL_AREA"],
}


def _h5_tables(raw: bytes) -> dict[str, tuple[np.ndarray, dict]]:
    """Lit toutes les variables 1D d'un fichier HDF5/netCDF-4 (h5py lit les deux)."""
    import h5py
    out: dict[str, tuple[np.ndarray, dict]] = {}
    with h5py.File(io.BytesIO(raw), "r") as f:
        def visit(name, obj):
            if isinstance(obj, h5py.Dataset) and obj.ndim == 1 and obj.dtype.kind in "iuf":
                out[name.split("/")[-1]] = (obj[:], {k: (v.decode() if isinstance(v, bytes) else v) for k, v in obj.attrs.items()})
        f.visititems(visit)
        gattrs = {k: (v.decode() if isinstance(v, bytes) else v) for k, v in f.attrs.items()}
    out["__global__"] = (np.array([]), gattrs)
    return out


def _decode(arr: np.ndarray, attrs: dict) -> np.ndarray:
    a = arr.astype("f8")
    fill = attrs.get("_FillValue", attrs.get("MISSING_VALUE", attrs.get("missing_value")))
    if fill is not None:
        a[arr == np.asarray(fill).ravel()[0]] = np.nan
    if "SCALING_FACTOR" in attrs:          # convention LSA SAF (MSG) : valeur = brute / facteur
        sf = float(np.asarray(attrs["SCALING_FACTOR"]).ravel()[0])
        if sf not in (0.0, 1.0):
            a = a / sf
    else:
        a = a * float(np.asarray(attrs.get("scale_factor", 1.0)).ravel()[0]) + float(np.asarray(attrs.get("add_offset", 0.0)).ravel()[0])
    return a


def parse_lsasaf_frp(data: bytes, file_name: str | None = None, bbox=ALGERIA_BBOX, mapping: dict[str, list[str]] | None = None,
                     cluster_distance_m: float = 3000.0, min_confidence: float = 0.0) -> ParsedProduct:
    raw, inner = _open_bytes(data)
    tables = _h5_tables(raw)
    gattrs = tables.pop("__global__")[1]
    mp = {**DEFAULT_FRP_MAPPING, **(mapping or {})}
    found: dict[str, np.ndarray] = {}
    used: dict[str, str] = {}
    for key, cands in mp.items():
        for c in cands:
            if c in tables:
                found[key] = _decode(*tables[c])
                used[key] = c
                break
    missing = [k for k in ("lat", "lon", "frp") if k not in found]
    if missing:
        raise ValueError(f"Variables indispensables absentes : {', '.join(missing)} (variables présentes : {', '.join(sorted(tables)[:20])}). "
                         "Le format MTG FRP-Pixel n'a pas été vérifié sur un fichier réel : ajuster le paramètre « mapping ».")
    warnings: list[str] = []
    lat, lon, frp = found["lat"], found["lon"], found["frp"]
    n = len(lat)
    unc = found.get("frp_uncertainty", np.full(n, np.nan))
    conf = found.get("confidence", np.full(n, np.nan))
    if np.nanmax(conf, initial=0) > 1.0:   # pourcentage → 0–1
        conf = conf / 100.0
    if "confidence" not in found:
        warnings.append("Pas de variable de confiance : la confiance reste nulle (non inventée).")
    psize = found.get("pixel_size")
    ok = np.isfinite(lat) & np.isfinite(lon) & np.isfinite(frp)
    total = int(ok.sum())
    inb = ok & (lon >= bbox[0]) & (lon <= bbox[2]) & (lat >= bbox[1]) & (lat <= bbox[3])
    if min_confidence > 0 and "confidence" in found:
        inb &= np.nan_to_num(conf, nan=0) >= min_confidence
    idx = np.nonzero(inb)[0]
    dets: list[ParsedDetection] = []
    if idx.size:
        groups = _cluster_points(lat[idx], lon[idx], cluster_distance_m)
        for g in np.unique(groups):
            s = idx[groups == g]
            w = np.where(np.nan_to_num(frp[s]) > 0, frp[s], 1.0)
            u = unc[s]
            dets.append(ParsedDetection(
                lat=float(np.average(lat[s], weights=w)), lon=float(np.average(lon[s], weights=w)),
                pixel_count=int(s.size), frp_mw=float(np.nansum(frp[s])),
                frp_uncertainty_mw=float(np.sqrt(np.nansum(u ** 2))) if np.isfinite(u).any() else None,
                confidence=float(np.nanmax(conf[s])) if np.isfinite(conf[s]).any() else None,
                footprint=_footprint(lat[s], lon[s], 0.006),
                pixel_size_m=float(np.nanmean(psize[s])) if psize is not None and np.isfinite(psize[s]).any() else None,
            ))
    s0 = _parse_time(gattrs.get("time_coverage_start") or gattrs.get("SENSING_START_TIME") or gattrs.get("IMAGE_ACQUISITION_TIME"))
    s1 = _parse_time(gattrs.get("time_coverage_end") or gattrs.get("SENSING_END_TIME"))
    if not s0:
        s0, s1b = times_from_filename(file_name or inner)
        s1 = s1 or s1b
        warnings.append("Heure d'acquisition déduite du nom de fichier." if s0 else "Heure d'acquisition introuvable dans le fichier.")
    return ParsedProduct(kind="lsasaf_frp", sensing_start=s0, sensing_end=s1,
                         platform=gattrs.get("platform") or gattrs.get("SATELLITE"), detections=dets, pixels_total=total,
                         pixels_bbox=int(idx.size), quality={"variables_utilisees": used}, warnings=warnings)


def parse(kind: str, data: bytes, file_name: str | None = None, **kw) -> ParsedProduct:
    if kind == "mtg_fir":
        return parse_mtg_fir(data, file_name, **kw)
    if kind == "lsasaf_frp":
        return parse_lsasaf_frp(data, file_name, **kw)
    raise ValueError(f"Type de produit inconnu : {kind}")
