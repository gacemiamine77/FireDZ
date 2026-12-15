"""Projection locale, rastérisation et polygonisation (grilles métriques locales)."""
from __future__ import annotations

import math

import numpy as np
import shapely
from shapely.geometry import MultiPolygon, Polygon, box, mapping, shape
from shapely.ops import transform


class LocalProjection:
    """Projection équirectangulaire centrée (erreur < 0,5 % sur quelques dizaines de km)."""

    def __init__(self, lon0: float, lat0: float):
        self.lon0, self.lat0 = lon0, lat0
        self.kx = 111320.0 * math.cos(math.radians(lat0))
        self.ky = 110574.0

    def fwd(self, geom):
        return transform(lambda x, y, z=None: ((np.asarray(x) - self.lon0) * self.kx, (np.asarray(y) - self.lat0) * self.ky), geom)

    def inv(self, geom):
        return transform(lambda x, y, z=None: (np.asarray(x) / self.kx + self.lon0, np.asarray(y) / self.ky + self.lat0), geom)


def geojson_to_geom(gj):
    if gj is None:
        return None
    if gj.get("type") == "FeatureCollection":
        return shapely.union_all([shape(f["geometry"]) for f in gj["features"]])
    if gj.get("type") == "Feature":
        return shape(gj["geometry"])
    return shape(gj)


def to_multipolygon_geojson(geom) -> dict | None:
    if geom is None or geom.is_empty:
        return None
    geom = shapely.make_valid(geom)
    polys = [g for g in getattr(geom, "geoms", [geom]) if isinstance(g, Polygon)]
    if isinstance(geom, MultiPolygon):
        polys = list(geom.geoms)
    if not polys:
        return None
    return mapping(MultiPolygon(polys))


class Grid:
    """Grille régulière métrique : ligne 0 = nord."""

    def __init__(self, xmin: float, ymax: float, cell: float, ncols: int, nrows: int):
        self.xmin, self.ymax, self.cell, self.ncols, self.nrows = xmin, ymax, cell, ncols, nrows

    @property
    def shape(self):
        return (self.nrows, self.ncols)

    def centers(self):
        xs = self.xmin + (np.arange(self.ncols) + 0.5) * self.cell
        ys = self.ymax - (np.arange(self.nrows) + 0.5) * self.cell
        return np.meshgrid(xs, ys)

    def rasterize(self, geom) -> np.ndarray:
        """Cellules dont le centre est dans la géométrie (ou la cellule contenant un point)."""
        out = np.zeros(self.shape, dtype=bool)
        if geom is None or geom.is_empty:
            return out
        X, Y = self.centers()
        out |= shapely.contains_xy(geom, X, Y)
        if not out.any():  # géométrie plus petite qu'une cellule : on prend la cellule du point représentatif
            p = geom.representative_point()
            c = int((p.x - self.xmin) // self.cell)
            r = int((self.ymax - p.y) // self.cell)
            if 0 <= r < self.nrows and 0 <= c < self.ncols:
                out[r, c] = True
        return out

    def polygonize(self, mask: np.ndarray):
        """Union des cellules vraies (fusion préalable des segments de ligne pour la performance)."""
        boxes = []
        for r in range(self.nrows):
            row = mask[r]
            if not row.any():
                continue
            padded = np.concatenate(([False], row, [False]))
            d = np.diff(padded.astype(np.int8))
            starts, ends = np.where(d == 1)[0], np.where(d == -1)[0]
            y1 = self.ymax - r * self.cell
            for s, e in zip(starts, ends):
                boxes.append(box(self.xmin + s * self.cell, y1 - self.cell, self.xmin + e * self.cell, y1))
        if not boxes:
            return None
        return shapely.union_all(boxes).buffer(0)


def symmetric_front_distance(a, b, step: float = 25.0) -> tuple[float, float]:
    """Distance moyenne symétrique et distance de Hausdorff entre deux contours (m, géométries métriques)."""
    if a is None or b is None or a.is_empty or b.is_empty:
        return float("nan"), float("nan")

    def sample(g):
        line = g.boundary
        n = max(8, min(2000, int(line.length / step)))
        return [line.interpolate(i / n, normalized=True) for i in range(n)]

    da = [b.boundary.distance(p) for p in sample(a)]
    db = [a.boundary.distance(p) for p in sample(b)]
    return float((np.mean(da) + np.mean(db)) / 2), float(max(max(da), max(db)))
