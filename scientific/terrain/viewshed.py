"""
Champ de vision (viewshed) d'un poste de vigie à partir d'un modèle numérique de terrain (MNT, GeoTIFF).

Méthode : balayage radial (« radial sweep ») depuis l'observateur.
  * des rayons sont lancés tous les Δθ (espacement ≤ 1 cellule à la distance maximale) ;
  * le long de chaque rayon, la pente de visée maximale rencontrée est conservée ;
  * un point est visible si la pente vers (sol + hauteur de cible) est ≥ à cette pente maximale.
Corrections : courbure terrestre et réfraction atmosphérique standard
  Δz = d² · (1 − k) / (2 R),  R = 6 371 km,  k = 0,13 (coefficient de réfraction usuel).
Hauteur de cible : 0 m = sol visible ; une valeur positive (ex. 30 m) représente la base d'une colonne de fumée.
Hauteur d'observation : altitude du MNT au poste + hauteur de l'œil / de la tour.

Limites (affichées dans l'interface) : la végétation et les bâtiments ne sont pas dans un MNT (un MNS les inclurait) ;
la résolution du MNT borne la précision ; la visibilité atmosphérique (brume, fumée) n'est pas modélisée.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

EARTH_R = 6_371_000.0


@dataclass
class DemInfo:
    crs: str
    bounds_4326: list[float]
    resolution_m: float
    width: int
    height: int
    nodata: float | None
    dtype: str
    z_min: float | None
    z_max: float | None


def inspect_dem(path: str) -> DemInfo:
    import rasterio
    from rasterio.warp import transform_bounds
    with rasterio.open(path) as ds:
        if ds.crs is None:
            raise ValueError("MNT sans système de coordonnées (CRS) : fichier GeoTIFF géoréférencé requis.")
        b = transform_bounds(ds.crs, "EPSG:4326", *ds.bounds, densify_pts=21)
        res = _res_m(ds)
        sample = ds.read(1, out_shape=(min(ds.height, 400), min(ds.width, 400)), masked=True)
        zmin = float(sample.min()) if sample.count() else None
        zmax = float(sample.max()) if sample.count() else None
        return DemInfo(crs=ds.crs.to_string(), bounds_4326=[float(x) for x in b], resolution_m=round(res, 2),
                       width=ds.width, height=ds.height, nodata=ds.nodata, dtype=ds.dtypes[0], z_min=zmin, z_max=zmax)


def _res_m(ds) -> float:
    rx, ry = abs(ds.transform.a), abs(ds.transform.e)
    if ds.crs.is_geographic:
        lat = (ds.bounds.top + ds.bounds.bottom) / 2
        return float((rx * 111_320 * math.cos(math.radians(lat)) + ry * 110_574) / 2)
    return float((rx + ry) / 2)


def viewshed(path: str, lon: float, lat: float, radius_m: float, observer_height_m: float = 10.0,
             target_height_m: float = 0.0, refraction_k: float = 0.13, simplify_m: float | None = None) -> dict:
    import rasterio
    from rasterio import features
    from rasterio.windows import from_bounds
    from rasterio.warp import transform as warp_xy, transform_geom
    from shapely.geometry import shape, mapping, MultiPolygon
    from shapely.ops import unary_union

    with rasterio.open(path) as ds:
        if ds.crs is None:
            raise ValueError("MNT sans CRS")
        xs, ys = warp_xy("EPSG:4326", ds.crs, [lon], [lat])
        ox, oy = xs[0], ys[0]
        geographic = ds.crs.is_geographic
        if geographic:
            mx = 111_320 * math.cos(math.radians(lat))  # mètres par degré de longitude
            my = 110_574.0
        else:
            mx = my = 1.0
        half_x, half_y = radius_m / mx, radius_m / my
        win = from_bounds(ox - half_x, oy - half_y, ox + half_x, oy + half_y, ds.transform).round_offsets().round_lengths()
        z = ds.read(1, window=win, boundless=True, masked=True).astype("f8")
        if z.size == 0:
            raise ValueError("Le poste est en dehors de l'emprise du MNT.")
        tr = ds.window_transform(win)
        zf = z.filled(np.nan)
        rows, cols = zf.shape
        # position de l'observateur en indices (fractionnaires) de la fenêtre
        oc = (ox - tr.c) / tr.a
        orow = (oy - tr.f) / tr.e
        ir, ic = int(round(orow)), int(round(oc))
        if not (0 <= ir < rows and 0 <= ic < cols) or not np.isfinite(zf[ir, ic]):
            raise ValueError("Altitude du poste inconnue (hors MNT ou valeur manquante).")
        cell_x = abs(tr.a) * mx
        cell_y = abs(tr.e) * my
        cell = min(cell_x, cell_y)
        z0 = zf[ir, ic] + observer_height_m

        # Rayons : espacement angulaire ≤ 1 cellule au bord
        n_rays = max(360, int(math.ceil(2 * math.pi * radius_m / cell)))
        theta = np.linspace(0, 2 * math.pi, n_rays, endpoint=False)
        dx, dy = np.sin(theta), np.cos(theta)           # est, nord
        step = cell * 0.7
        n_steps = int(radius_m / step)
        visible = np.zeros((rows, cols), dtype=bool)
        visible[ir, ic] = True
        max_slope = np.full(n_rays, -np.inf)
        curv = (1 - refraction_k) / (2 * EARTH_R)
        sign_e = 1.0 if tr.e < 0 else -1.0
        for k in range(1, n_steps + 1):
            d = k * step
            c = oc + dx * d / cell_x
            r = orow - sign_e * dy * d / cell_y
            ci = np.rint(c).astype(int)
            ri = np.rint(r).astype(int)
            ok = (ci >= 0) & (ci < cols) & (ri >= 0) & (ri < rows)
            zz = np.full(n_rays, np.nan)
            zz[ok] = zf[ri[ok], ci[ok]]
            drop = d * d * curv
            ground = (zz - drop - z0) / d
            target = (zz + target_height_m - drop - z0) / d
            vis = ok & np.isfinite(zz) & (target >= max_slope)
            visible[ri[vis], ci[vis]] = True
            upd = np.isfinite(ground)
            max_slope[upd] = np.maximum(max_slope[upd], ground[upd])

        # Restriction au disque de rayon demandé
        yy, xx = np.mgrid[0:rows, 0:cols]
        dist = np.hypot((xx - oc) * cell_x, (yy - orow) * cell_y)
        visible &= dist <= radius_m
        visible &= np.isfinite(zf)

        polys = [shape(g) for g, v in features.shapes(visible.astype("uint8"), mask=visible, transform=tr) if v == 1]
        geom = unary_union(polys) if polys else None
        if geom is None or geom.is_empty:
            return {"geometry": None, "area_km2": 0.0, "visible_ratio": 0.0, "observer_altitude_m": float(zf[ir, ic])}
        tol = simplify_m if simplify_m is not None else cell * 0.75
        geom = geom.simplify(tol / (mx if geographic else 1.0), preserve_topology=True)
        g4326 = shape(transform_geom(ds.crs, "EPSG:4326", mapping(geom)))
        if g4326.geom_type == "Polygon":
            g4326 = MultiPolygon([g4326])
        elif g4326.geom_type == "GeometryCollection":
            g4326 = MultiPolygon([p for p in g4326.geoms if p.geom_type == "Polygon"])
        area_km2 = float(visible.sum() * cell_x * cell_y / 1e6)
        disc = float((dist <= radius_m).sum())
        return {
            "geometry": mapping(g4326),
            "area_km2": round(area_km2, 2),
            "visible_ratio": round(float(visible.sum()) / disc, 4) if disc else 0.0,
            "observer_altitude_m": round(float(zf[ir, ic]), 1),
            "dem_resolution_m": round(cell, 1),
            "rays": n_rays,
        }


def synthetic_dem(path: str, lon0=4.5, lat0=36.6, size=401, res_deg=0.00027, ridge_lon=4.53, ridge_h=600.0, base=300.0):
    """MNT SYNTHÉTIQUE pour les tests : plateau à `base` m et une crête nord-sud culminant à base+ridge_h à l'est."""
    import rasterio
    from rasterio.transform import from_origin
    half = size // 2
    t = from_origin(lon0 - half * res_deg, lat0 + half * res_deg, res_deg, res_deg)
    lons = lon0 + (np.arange(size) - half) * res_deg
    z = np.full((size, size), base, dtype="f4")
    ridge = ridge_h * np.exp(-((lons - ridge_lon) / 0.004) ** 2)
    z += ridge[None, :].astype("f4")
    with rasterio.open(path, "w", driver="GTiff", width=size, height=size, count=1, dtype="float32", crs="EPSG:4326",
                       transform=t, nodata=-9999) as ds:
        ds.write(z, 1)
        ds.update_tags(SYNTHETIC="true")
    return path
