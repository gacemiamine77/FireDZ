"""
Moteurs de propagation interchangeables, tous conformes au même contrat (section 24.7) :
validate_inputs / configure / run_simulation / get_results / get_metadata / validate_model.

  rothermel_mtt     physique      Rothermel + ellipse d'Anderson + temps de parcours minimal sur grille
                                  (principe de FlamMap-MTT, Finney 2002) – combustibles hétérogènes.
  huygens_ellipse   semi-empirique Ellipse de Van Wagner (1969) / principe de Huygens (FARSITE) – combustible
                                  homogène, très rapide.
  hybride_calibre   hybride       rothermel_mtt dont la vitesse est corrigée par un facteur k ajusté sur les
                                  périmètres OBSERVÉS du même feu (assimilation) ; forme et directions inchangées.
  ia_emulateur_rf   IA            Forêt aléatoire émulant Rothermel (vitesse de tête, L/B, déviation), utilisée
                                  dans le même moteur spatial. Entraînée sur données SYNTHÉTIQUES : non validée
                                  sur des feux réels.

Modèles non intégrés (déclarés indisponibles) : FARSITE, FlamMap, WRF-SFIRE, Level Set, U-Net, ConvLSTM, GNN.
"""
from __future__ import annotations

import copy
import math
import time
import uuid
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
import shapely
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra
from shapely.geometry import Point, Polygon
from shapely.affinity import rotate, translate

from .contract import FireSpreadModel, ModelMetadata, ValidationReport
from .fuels import DEFAULT_OUTSIDE_FOREST, FUEL_MODELS, fuel_for_vegetation
from .geo import Grid, LocalProjection, geojson_to_geom, to_multipolygon_geojson
from .metrics import brier_and_calibration, compare_perimeters
from .landcover import LandcoverError, fuel_from_classes, sample_classes
from . import terrain
from .rothermel import Moisture, SpreadResult, directional_ros, estimate_dead_moisture, ffmc_to_moisture, rothermel

OFFSETS = [(-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1),
           (-2, -1), (-2, 1), (2, -1), (2, 1), (-1, -2), (-1, 2), (1, -2), (1, 2)]
MAX_CELLS_SIDE = 360
MAX_HALF_SIZE_M = 30000
MODELS_DIR = Path(__file__).resolve().parent.parent / "models"


# ---------------------------------------------------------------------------------------------
# Préparation des entrées : toutes les valeurs non mesurées sont tracées dans `assumptions`.
# ---------------------------------------------------------------------------------------------
class PreparedInputs:
    def __init__(self, raw: dict):
        self.raw = raw
        self.assumptions: list[dict] = []
        self.warnings: list[str] = []
        self.missing: list[str] = []

        self.start = datetime.fromisoformat(raw["start_time"].replace("Z", "+00:00"))
        self.horizons = sorted({int(h) for h in raw.get("horizons_min", [15, 30, 60, 120, 360]) if int(h) > 0})
        if not self.horizons:
            self.missing.append("horizons_min")

        ign = raw.get("ignition")
        self.initial_ll = geojson_to_geom(raw.get("initial_perimeter"))
        if self.initial_ll is None and not ign:
            self.missing.append("ignition ou initial_perimeter")
            self.origin = (0.0, 0.0)
        else:
            c = self.initial_ll.centroid if self.initial_ll is not None else Point(ign["lon"], ign["lat"])
            self.origin = (c.x, c.y)
        self.proj = LocalProjection(*self.origin)
        if self.initial_ll is not None:
            self.initial = self.proj.fwd(shapely.make_valid(self.initial_ll))
        else:
            self.initial = self.proj.fwd(Point(ign["lon"], ign["lat"])) if ign else Point(0, 0)

        w = raw.get("weather") or {}
        if w.get("wind_speed_kmh") is None or w.get("wind_from_deg") is None:
            self.missing.append("vent (vitesse et direction)")
        self.wind_kmh = float(w.get("wind_speed_kmh") or 0)
        self.wind_from = float(w.get("wind_from_deg") or 0)
        self.forecast = sorted(w.get("forecast") or [], key=lambda f: f["at"])
        if not self.forecast:
            self.assumptions.append({"parametre": "vent", "valeur": f"{self.wind_kmh} km/h du {self.wind_from}° constant",
                                     "origine": w.get("source", "saisie"), "remarque": "aucune prévision fournie : vent supposé constant sur tout l'horizon"})
        else:
            n_after = sum(1 for f in self.forecast if datetime.fromisoformat(f["at"].replace("Z", "+00:00")) > self.start)
            self.assumptions.append({"parametre": "vent", "valeur": f"départ {self.wind_kmh} km/h du {self.wind_from}°, puis {n_after} valeur(s) de vent sur l'horizon",
                                     "origine": w.get("forecast_source") or "série de vent fournie",
                                     "remarque": "vent variable selon la série fournie (mesures puis prévisions), constant entre deux valeurs ; température et humidité de l'état initial conservées pour l'humidité des combustibles"})

        waf = raw.get("wind_adjustment_factor")
        if waf is None:
            waf = 0.4
            self.assumptions.append({"parametre": "facteur d'ajustement du vent (10 m → mi-flamme)", "valeur": 0.4,
                                     "origine": "hypothèse", "remarque": "végétation non abritée (Albini & Baughman 1979) ; 0,1–0,3 sous couvert forestier"})
        self.waf = float(waf)

        m = raw.get("moisture") or {}
        temp, rh = w.get("temp_c"), w.get("rh_pct")
        def pick(key, est, why):
            if m.get(key) is not None:
                return float(m[key]) / 100.0
            self.assumptions.append({"parametre": f"humidité {key}", "valeur": round(est * 100, 1), "origine": "estimation", "remarque": why})
            return est
        if m.get("d1") is None and w.get("ffmc") is not None:
            d1 = ffmc_to_moisture(float(w["ffmc"]))
            why1 = f"conversion du FFMC {float(w['ffmc']):.1f} (Van Wagner 1987)"
        elif m.get("d1") is None and temp is not None and rh is not None:
            d1 = estimate_dead_moisture(float(temp), float(rh))
            why1 = f"équilibre hygroscopique (Simard 1968) pour {temp} °C et {rh} % HR"
        else:
            d1 = None
            why1 = ""
        if m.get("d1") is None and d1 is None:
            self.missing.append("humidité des combustibles morts (ou température + humidité relative)")
            d1 = 0.08
        self.moist = Moisture(
            d1=pick("d1", d1, why1),
            d10=pick("d10", (m.get("d1") and float(m["d1"]) / 100 or d1) + 0.01, "1 h + 1 point (approximation usuelle)"),
            d100=pick("d100", (m.get("d1") and float(m["d1"]) / 100 or d1) + 0.02, "1 h + 2 points (approximation usuelle)"),
            herb=pick("herb", 0.30, "herbacées estivales sèches (30 %) – à mesurer"),
            woody=pick("woody", 0.90, "ligneux méditerranéens en été (90 %) – à mesurer"),
        )

        t = raw.get("terrain") or {}
        self.terrain_rasters = None
        if t.get("slope_pct") is not None:
            # pente saisie par l'opérateur : uniforme, prioritaire sur les rasters
            self.slope, self.upslope = float(t["slope_pct"]), (float(t.get("aspect_deg", 0)) + 180) % 360
            self.assumptions.append({"parametre": "pente", "valeur": f"{self.slope} % uniforme, montée vers {self.upslope}°",
                                     "origine": t.get("source", "saisie"), "remarque": "pente uniforme saisie : les rasters de relief ne sont pas utilisés"})
        elif t.get("rasters"):
            # pente et exposition CELLULE PAR CELLULE (rasters fournis : MNT, pente, exposition) – voir SpatialDomain
            self.slope, self.upslope = 0.0, 0.0
            self.terrain_rasters = t["rasters"]
        else:
            self.slope, self.upslope = 0.0, 0.0
            self.assumptions.append({"parametre": "pente", "valeur": "terrain plat", "origine": "hypothèse",
                                     "remarque": "aucun MNT, raster de pente ou d'exposition ne couvre la zone : l'effet de la pente est IGNORÉ, ce qui sous-estime la propagation en montée"})

        self.fuel_override = raw.get("fuel_override")
        if self.fuel_override and self.fuel_override not in FUEL_MODELS:
            self.warnings.append(f"Modèle de combustible inconnu : {self.fuel_override}")
            self.fuel_override = None
        self.fuel_polys = []
        for fp in (raw.get("fuels") or {}).get("polygons", []):
            code = fp.get("fuel")
            why = fp.get("fuel_source") or "choisi par l'utilisateur"
            if code and code not in FUEL_MODELS:
                self.warnings.append(f"Modèle de combustible inconnu « {code} » pour {fp.get('label', '?')} : déduit de l'essence")
                code = None
            if not code:
                code, why = fuel_for_vegetation(fp.get("vegetation"))
            self.fuel_polys.append((self.proj.fwd(geojson_to_geom(fp["geometry"])), code, fp.get("label", ""), why))
        self.fuel_outside = (raw.get("fuels") or {}).get("outside", DEFAULT_OUTSIDE_FOREST)
        # Carte des combustibles issue de l'occupation du sol (hors massifs de l'inventaire)
        lc = (raw.get("fuels") or {}).get("landcover")
        self.landcover = None
        if lc and lc.get("source") and lc.get("correspondance") and not self.fuel_override:
            bad = {k: v for k, v in lc["correspondance"].items() if v and v not in FUEL_MODELS}
            if bad:
                self.warnings.append(f"Correspondance occupation du sol : modèles inconnus ignorés {bad}")
            self.landcover = {**lc, "correspondance": {str(k): v for k, v in lc["correspondance"].items() if v in FUEL_MODELS}}
        if self.fuel_override:
            self.assumptions.append({"parametre": "combustible", "valeur": f"{self.fuel_override} uniforme", "origine": "saisie", "remarque": FUEL_MODELS[self.fuel_override].name})
        else:
            for _, code, label, why in self.fuel_polys:
                self.assumptions.append({"parametre": f"combustible {label}", "valeur": code,
                                         "origine": "inventaire (modèle fourni)" if why.startswith("IFN") else "correspondance végétation → modèle", "remarque": why})
            if not self.landcover:
                self.assumptions.append({"parametre": "combustible hors massifs recensés", "valeur": self.fuel_outside,
                                         "origine": "hypothèse", "remarque": FUEL_MODELS[self.fuel_outside].name + " ; carte des combustibles (occupation du sol) non activée"})
        self.assumptions.append({"parametre": "obstacles (routes, zones urbaines, eau)", "valeur": "non pris en compte", "origine": "hypothèse",
                                 "remarque": "aucune couche de coupures de combustible importée"})

        ens = raw.get("ensemble") or {}
        self.members = max(1, min(50, int(ens.get("members", 1))))
        self.ws_sd = float(ens.get("wind_speed_sd_pct", 20)) / 100
        self.wd_sd = float(ens.get("wind_dir_sd_deg", 15))
        self.m_sd = float(ens.get("moisture_sd_pts", 2)) / 100
        self.seed = int(ens.get("seed", 42))
        self.resolution = max(10.0, float(raw.get("resolution_m", 50)))
        self.ros_factor = 1.0

    def segments(self, horizon_max: int, wind_scale=1.0, dir_shift=0.0):
        """Segments temporels (minutes depuis le départ) avec vent constant sur chaque segment."""
        pts = [(0.0, self.wind_kmh, self.wind_from)]
        for f in self.forecast:
            t = (datetime.fromisoformat(f["at"].replace("Z", "+00:00")) - self.start).total_seconds() / 60
            if 0 < t < horizon_max:
                pts.append((t, float(f["wind_speed_kmh"]), float(f["wind_from_deg"])))
        out = []
        for i, (t0, ws, wd) in enumerate(pts):
            t1 = pts[i + 1][0] if i + 1 < len(pts) else float(horizon_max)
            out.append((t0, t1, ws * wind_scale, (wd + dir_shift) % 360))
        return out


def member_perturbations(p: PreparedInputs):
    rng = np.random.default_rng(p.seed)
    out = [{"wind_scale": 1.0, "dir_shift": 0.0, "dm": 0.0, "base": True}]
    for _ in range(p.members - 1):
        out.append({"wind_scale": float(np.exp(rng.normal(0, p.ws_sd))), "dir_shift": float(rng.normal(0, p.wd_sd)),
                    "dm": float(rng.normal(0, p.m_sd)), "base": False})
    return out


def perturbed_moisture(m: Moisture, dm: float) -> Moisture:
    clamp = lambda x: max(0.02, x)
    return Moisture(clamp(m.d1 + dm), clamp(m.d10 + dm), clamp(m.d100 + dm), m.herb, m.woody)


# ---------------------------------------------------------------------------------------------
# Moteur spatial : temps de parcours minimal (Dijkstra) sur grille à 16 voisins
# ---------------------------------------------------------------------------------------------
class SpatialDomain:
    def __init__(self, p: PreparedInputs, spread_fn):
        self.p = p
        self.spread_fn = spread_fn
        fuels_present = {p.fuel_override} if p.fuel_override else {p.fuel_outside, *[c for _, c, _, _ in p.fuel_polys]}
        if p.landcover:  # taille du domaine prudente : tous les combustibles possibles de la correspondance
            fuels_present |= set(p.landcover["correspondance"].values())
        max_wind = max([p.wind_kmh] + [float(f["wind_speed_kmh"]) for f in p.forecast]) * (1 + 2 * p.ws_sd if p.members > 1 else 1)
        max_ros = 0.0
        for code in fuels_present:
            fm = FUEL_MODELS[code]
            if fm.burnable:
                r = spread_fn(fm, perturbed_moisture(p.moist, -2 * p.m_sd), max_wind * p.waf, 0.0,
                              60.0 if p.terrain_rasters else p.slope, 0.0 if p.terrain_rasters else p.upslope)
                max_ros = max(max_ros, r.ros_head_m_min)
        max_ros *= p.ros_factor
        reach = max_ros * max(p.horizons) * 1.15 + 300
        half = min(MAX_HALF_SIZE_M, reach)
        if reach > MAX_HALF_SIZE_M:
            p.warnings.append(f"Domaine limité à {MAX_HALF_SIZE_M / 1000:.0f} km autour du feu : la propagation au-delà n'est pas calculée.")
        minx, miny, maxx, maxy = p.initial.bounds
        span = max(maxx - minx, maxy - miny) + 2 * half
        cell = max(p.resolution, span / MAX_CELLS_SIDE)
        if cell > p.resolution:
            p.warnings.append(f"Résolution dégradée à {cell:.0f} m pour respecter la taille de domaine.")
        ncols = int(math.ceil((maxx - minx + 2 * half) / cell))
        nrows = int(math.ceil((maxy - miny + 2 * half) / cell))
        self.grid = Grid(minx - half, maxy + half, cell, ncols, nrows)
        self.cell = cell
        # Raster des combustibles
        codes = sorted(fuels_present)
        self.codes = codes
        idx = np.full(self.grid.shape, codes.index(p.fuel_override or p.fuel_outside), dtype=np.int16)
        self.landcover_stats = None
        if p.landcover:
            self._apply_landcover(idx, codes)
        if not p.fuel_override:
            for g, code, _, _ in p.fuel_polys:
                idx[self.grid.rasterize(g)] = codes.index(code)
        self.fuel_idx = idx
        # Relief par cellule : classe de pente × secteur de montée (0 = plat ou inconnu)
        self.slope_bin = np.zeros(self.grid.shape, dtype=int)
        self.sector = np.zeros(self.grid.shape, dtype=int)
        self.terrain_info = None
        if p.terrain_rasters:
            self._apply_terrain()
        self.sources = self.grid.rasterize(p.initial.buffer(cell * 0.5) if p.initial.geom_type == "Point" else p.initial)
        self.fuel_share = {c: round(float((idx == i).mean()), 3) for i, c in enumerate(codes)}

    def _apply_terrain(self):
        p = self.p
        X, Y = self.grid.centers()
        lon = X / p.proj.kx + p.proj.lon0
        lat = Y / p.proj.ky + p.proj.lat0
        slope, upslope, info = terrain.terrain_for(lon, lat, self.cell, self.cell, p.terrain_rasters)
        p.warnings.extend(info["avertissements"])
        cov = info["couverture"]
        if cov == 0:
            p.warnings.append("Rasters de relief présents mais ne couvrant pas la zone de calcul : terrain supposé plat.")
            p.assumptions.append({"parametre": "pente", "valeur": "terrain plat", "origine": "hypothèse",
                                  "remarque": "aucun raster de relief ne couvre la zone : l'effet de la pente est IGNORÉ"})
            return
        self.slope_bin, self.sector = terrain.classes(slope, upslope)
        s = slope[np.isfinite(slope)]
        self.terrain_info = {"couverture": cov, "pente_moyenne_pct": round(float(s.mean()), 1), "pente_max_pct": round(float(s.max()), 1), "rasters": info["rasters"]}
        noms = ", ".join(sorted({f"{r['nom']} ({r['kind']})" for r in info["rasters"]}))
        p.assumptions.append({
            "parametre": "pente", "valeur": f"par cellule : moyenne {self.terrain_info['pente_moyenne_pct']} %, maximum {self.terrain_info['pente_max_pct']} %",
            "origine": noms or "rasters fournis",
            "remarque": "pente et direction de montée de chaque cellule (classes de pente, 16 secteurs)"
                        + ("" if cov >= 0.999 else f" ; {round((1 - cov) * 100)} % de la zone sans donnée de relief : supposé plat"),
        })

    def _apply_landcover(self, idx, codes):
        """Combustible de chaque cellule d'après l'occupation du sol ; les massifs de l'inventaire sont appliqués ensuite (prioritaires)."""
        p, lc = self.p, self.p.landcover
        X, Y = self.grid.centers()
        lon = X / p.proj.kx + p.proj.lon0
        lat = Y / p.proj.ky + p.proj.lat0
        try:
            classes = sample_classes(lon, lat, lc["source"], self.cell)
        except LandcoverError as e:
            p.warnings.append(f"Occupation du sol indisponible ({e}) : combustible {p.fuel_outside} supposé hors massifs recensés.")
            p.assumptions.append({"parametre": "combustible hors massifs recensés", "valeur": p.fuel_outside, "origine": "hypothèse",
                                  "remarque": f"{FUEL_MODELS[p.fuel_outside].name} ; la carte d'occupation du sol n'a pas pu être lue"})
            return
        fuel_codes, stats = fuel_from_classes(classes, lc["correspondance"])
        for code in set(fuel_codes[fuel_codes != ""].tolist()):
            idx[fuel_codes == code] = codes.index(code)
        untranslated = sum(v["part"] for k, v in stats.items() if not v["combustible"])
        self.landcover_stats = stats
        p.assumptions.append({
            "parametre": "combustible hors massifs recensés", "valeur": "carte d'occupation du sol",
            "origine": lc.get("nom", "occupation du sol"),
            "remarque": "correspondance classe → modèle (modifiable) : " + ", ".join(
                f"{v['classe']} {round(v['part'] * 100)} % → {v['combustible'] or p.fuel_outside + ' (non traduit)'}" for k, v in sorted(stats.items(), key=lambda kv: -kv[1]["part"]) if v["part"] >= 0.005)
                + (f" ; {round(untranslated * 100)} % sans donnée ou non traduit → {p.fuel_outside}" if untranslated >= 0.005 else "")
                + (f" ; {lc['attribution']}" if lc.get("attribution") else ""),
        })

    def arrival(self, moist: Moisture, wind_kmh: float, wind_from: float, sources: np.ndarray, ros_factor: float = 1.0):
        """Temps d'arrivée (min) depuis les cellules sources, vent constant."""
        p = self.p
        az = np.array([math.degrees(math.atan2(dc, -dr)) % 360 for dr, dc in OFFSETS])
        dist = np.array([self.cell * math.hypot(dr, dc) for dr, dc in OFFSETS])
        NS, NA = len(terrain.SLOPE_MID), terrain.N_SECTORS
        # classe de chaque cellule : combustible × classe de pente × secteur de montée
        cls_grid = (self.fuel_idx.astype(np.int64) * NS + self.slope_bin) * NA + self.sector
        uniq, inv = np.unique(cls_grid, return_inverse=True)
        cls_dense = inv.reshape(cls_grid.shape)
        ros = np.zeros((len(uniq), len(OFFSETS)))
        info = {}
        for k, c in enumerate(uniq.tolist()):
            fi, rem = divmod(c, NS * NA)
            sb, sec = divmod(rem, NA)
            code = self.codes[fi]
            fm = FUEL_MODELS[code]
            if not fm.burnable:
                continue
            if self.p.terrain_rasters and self.terrain_info:
                slope, up = float(terrain.SLOPE_MID[sb]), sec * (360.0 / NA)
            else:
                slope, up = p.slope, p.upslope
            res = self.spread_fn(fm, moist, wind_kmh * p.waf, (wind_from + 180) % 360, slope, up)
            if sb == 0 or code not in info:
                info[code] = res  # résumé : plat de préférence
            ros[k] = directional_ros(res, az) * ros_factor
        nr, nc = self.grid.shape
        flat = np.arange(nr * nc).reshape(nr, nc)
        rows_src, cols_tgt, costs = [], [], []
        for o, (dr, dc) in enumerate(OFFSETS):
            r0, r1 = max(0, -dr), min(nr, nr - dr)
            c0, c1 = max(0, -dc), min(nc, nc - dc)
            fa = cls_dense[r0:r1, c0:c1]
            fb = cls_dense[r0 + dr:r1 + dr, c0 + dc:c1 + dc]
            ra, rb = ros[fa, o], ros[fb, o]
            ok = (ra > 0) & (rb > 0)
            cost = 0.5 * dist[o] / np.where(ok, ra, 1) + 0.5 * dist[o] / np.where(ok, rb, 1)
            rows_src.append(flat[r0:r1, c0:c1][ok])
            cols_tgt.append(flat[r0 + dr:r1 + dr, c0 + dc:c1 + dc][ok])
            costs.append(cost[ok])
        mat = csr_matrix((np.concatenate(costs), (np.concatenate(rows_src), np.concatenate(cols_tgt))), shape=(nr * nc, nr * nc))
        src = flat[sources]
        if src.size == 0:
            return np.full((nr, nc), np.inf), info
        d = dijkstra(mat, directed=True, indices=src, min_only=True)
        return d.reshape(nr, nc), info

    def arrival_segments(self, moist: Moisture, segments, ros_factor=1.0):
        """Propagation par segments de vent : chaque segment repart de la surface brûlée à son début."""
        total = np.full(self.grid.shape, np.inf)
        total[self.sources] = 0.0
        burned = self.sources.copy()
        info_all = None
        for t0, t1, ws, wd in segments:
            arr, info = self.arrival(moist, ws, wd, burned, ros_factor)
            info_all = info_all or info
            arr = arr + t0
            newly = (arr <= t1) & ~np.isfinite(total)
            total[newly] = arr[newly]
            # cellules atteintes plus tard : conservent la valeur de ce segment (extrapolation) si dernier segment
            if (t0, t1, ws, wd) == segments[-1]:
                later = ~np.isfinite(total) & np.isfinite(arr)
                total[later] = arr[later]
            burned = np.isfinite(total) & (total <= t1)
        return total, info_all


def spread_summary(res: SpreadResult | None) -> dict | None:
    if res is None:
        return None
    return {k: round(v, 3) if isinstance(v, float) else v for k, v in res.__dict__.items()}


class BaseEngine(FireSpreadModel):
    id = "base"
    params: dict = {}

    def configure(self, params):
        self.params = dict(params or {})

    def validate_inputs(self, inputs: dict) -> ValidationReport:
        p = PreparedInputs(inputs)
        return ValidationReport(ok=not p.missing, missing=p.missing, warnings=p.warnings)

    # -- utilitaires communs --
    def _finalize(self, p: PreparedInputs, horizon_geoms: dict, envelopes: dict, member_areas: dict, extras: dict,
                  prob_grid=None, grid=None, t0=None):
        out_h = []
        init_area = p.initial.area if p.initial.geom_type != "Point" else 0.0
        for h in p.horizons:
            g = horizon_geoms.get(h)
            entry = {"horizon_min": h, "valid_at": (p.start + timedelta(minutes=h)).isoformat(),
                     "prevu": to_multipolygon_geojson(p.proj.inv(g)) if g is not None else None}
            if g is not None and not g.is_empty:
                area = g.area
                entry["surface_ha"] = round(area / 1e4, 2)
                entry["surface_nouvelle_ha"] = round((area - init_area) / 1e4, 2)
                # distance maximale parcourue depuis le contour initial et direction dominante
                far = max((p.initial.distance(Point(c)) for c in np.asarray(g.exterior.coords if g.geom_type == "Polygon" else
                          [xy for poly in g.geoms for xy in poly.exterior.coords])), default=0.0)
                entry["distance_max_m"] = round(far, 1)
                entry["vitesse_moyenne_m_min"] = round(far / h, 2)
                new = g.difference(p.initial) if init_area else g
                if not new.is_empty:
                    c0, c1 = p.initial.centroid, new.centroid
                    entry["direction_deg"] = round((math.degrees(math.atan2(c1.x - c0.x, c1.y - c0.y)) + 360) % 360)
            areas = member_areas.get(h)
            if areas and len(areas) > 1:
                a = np.array(areas) / 1e4
                entry["incertitude"] = {"surface_p10_ha": round(float(np.percentile(a, 10)), 2), "surface_p50_ha": round(float(np.percentile(a, 50)), 2),
                                        "surface_p90_ha": round(float(np.percentile(a, 90)), 2), "coefficient_variation": round(float(a.std() / a.mean()), 3) if a.mean() else None}
            env = envelopes.get(h, {})
            entry["enveloppes"] = [{"probabilite": pr, "geometrie": to_multipolygon_geojson(p.proj.inv(eg))} for pr, eg in env.items() if eg is not None]
            out_h.append(entry)
        return {"horizons": out_h, "hypotheses": p.assumptions, "avertissements": p.warnings, **extras,
                "duree_calcul_ms": int((time.time() - t0) * 1000) if t0 else None}

    def _validation_metrics(self, p: PreparedInputs, predict_at, prob_at=None, grid: Grid | None = None):
        """Comparaison avec les périmètres observés postérieurs au départ (mode rétrospectif)."""
        out = []
        for ob in p.raw.get("observed_validation") or []:
            t = (datetime.fromisoformat(ob["observed_at"].replace("Z", "+00:00")) - p.start).total_seconds() / 60
            if t <= 0:
                continue
            obs = p.proj.fwd(geojson_to_geom(ob["geometry"]))
            pred = predict_at(t)
            m = compare_perimeters(pred, obs, p.initial if p.initial.geom_type != "Point" else None, t / 60)
            m["observe_a"] = ob["observed_at"]
            m["delai_min"] = round(t)
            if prob_at is not None and grid is not None:
                m.update(brier_and_calibration(prob_at(t), grid.rasterize(obs)))
            out.append(m)
        return out


class RothermelMTT(BaseEngine):
    id = "rothermel_mtt"
    spread = staticmethod(rothermel)

    def get_metadata(self):
        return ModelMetadata(
            name="Rothermel – temps de parcours minimal", version="1.0.0", family="physique",
            required_inputs=["ignition ou initial_perimeter", "vent 10 m (vitesse, direction)", "température + humidité relative, ou humidités des combustibles"],
            spatial_resolution_m=50, temporal_step_min=None,
            validity_domain="Feux de surface, régime établi, combustibles continus ; vent et pente uniformes par segment temporel.",
            known_limits="Pas de feu de cimes ni de sautes de feu ; pente ignorée sans MNT ; correspondance végétation → combustible non calibrée en Algérie.",
            validation_status="en_cours", references=["Rothermel 1972", "Albini 1976", "Anderson 1983", "Finney 2002 (MTT)"])

    def _ros_factor(self, p):
        return float(self.params.get("ros_factor", 1.0))

    def run_simulation(self, inputs: dict) -> dict:
        t0 = time.time()
        p = PreparedInputs(inputs)
        if p.missing:
            raise ValueError("Paramètres manquants : " + ", ".join(p.missing))
        k = self._ros_factor(p)
        p.ros_factor = k
        dom = SpatialDomain(p, self.spread)
        hmax = max(p.horizons + [int(math.ceil((datetime.fromisoformat(o["observed_at"].replace("Z", "+00:00")) - p.start).total_seconds() / 60))
                                 for o in p.raw.get("observed_validation") or []])
        members = member_perturbations(p)
        arrivals, base_info = [], None
        for mbr in members:
            segs = p.segments(hmax, mbr["wind_scale"], mbr["dir_shift"])
            arr, info = dom.arrival_segments(perturbed_moisture(p.moist, mbr["dm"]), segs, k)
            arrivals.append(arr)
            if mbr["base"]:
                base_info = info
        base = arrivals[0]
        grid = dom.grid

        def geom_at(arr, t):
            g = grid.polygonize(arr <= t)
            if g is None:
                return None
            g = g.simplify(dom.cell * 0.5)
            return g.union(p.initial) if p.initial.geom_type != "Point" else g

        horizon_geoms = {h: geom_at(base, h) for h in p.horizons}
        envelopes, member_areas = {}, {}
        prob = lambda t: np.mean([a <= t for a in arrivals], axis=0)
        if len(arrivals) > 1:
            for h in p.horizons:
                member_areas[h] = [float((a <= h).sum()) * dom.cell ** 2 for a in arrivals]
                levels = [0.1] + ([0.5, 0.9] if h == max(p.horizons) else [])
                envelopes[h] = {lv: geom_at_mask(grid, prob(h) >= lv, dom.cell, p) for lv in levels}
        dominant = max(base_info, key=lambda c: dom.fuel_share.get(c, 0)) if base_info else None
        extras = {
            "comportement": {c: spread_summary(r) for c, r in (base_info or {}).items()},
            "combustible_dominant": dominant,
            "repartition_combustibles": dom.fuel_share,
            "relief": getattr(dom, "terrain_info", None),
            "occupation_du_sol": getattr(dom, "landcover_stats", None),
            "grille": {"cellule_m": round(dom.cell, 1), "colonnes": grid.ncols, "lignes": grid.nrows},
            "facteur_vitesse": k,
            "membres": len(arrivals),
            "validation": self._validation_metrics(p, lambda t: geom_at(base, t), prob if len(arrivals) > 1 else None, grid),
        }
        return self._finalize(p, horizon_geoms, envelopes, member_areas, extras, t0=t0)

    # Contrat : get_results est assuré par la valeur de retour de run_simulation (exécution synchrone).
    def get_results(self, run_id):
        raise NotImplementedError("Exécution synchrone : les résultats sont renvoyés par run_simulation")

    def validate_model(self, fires: list[dict]) -> dict:
        return backtest(self, fires)


def geom_at_mask(grid: Grid, mask, cell, p):
    g = grid.polygonize(mask)
    if g is None:
        return None
    g = g.simplify(cell * 0.5)
    return g.union(p.initial) if p.initial.geom_type != "Point" else g


class HybridCalibrated(RothermelMTT):
    id = "hybride_calibre"

    def get_metadata(self):
        md = super().get_metadata()
        md.name, md.family, md.version = "Hybride : Rothermel calibré par les observations", "hybride", "1.0.0"
        md.required_inputs = md.required_inputs + ["au moins 2 périmètres observés antérieurs au départ (calibration_perimeters)"]
        md.known_limits += " Le facteur k suppose que l'erreur du modèle physique est persistante sur l'horizon."
        md.references = md.references + ["Assimilation par facteur d'ajustement de vitesse (ROS adjustment factor)"]
        return md

    def validate_inputs(self, inputs):
        rep = super().validate_inputs(inputs)
        if len(inputs.get("calibration_perimeters") or []) < 2:
            rep.ok = False
            rep.missing.append("au moins 2 périmètres observés antérieurs (calibration)")
        return rep

    def _ros_factor(self, p: PreparedInputs):
        cal = sorted(p.raw.get("calibration_perimeters") or [], key=lambda o: o["observed_at"])
        if len(cal) < 2:
            raise ValueError("Calibration impossible : au moins 2 périmètres observés sont nécessaires")
        ks, details = [], []
        for a, b in zip(cal[:-1], cal[1:]):
            dt = (datetime.fromisoformat(b["observed_at"].replace("Z", "+00:00")) - datetime.fromisoformat(a["observed_at"].replace("Z", "+00:00"))).total_seconds() / 60
            if dt < 5:  # intervalle trop court (relevés quasi simultanés) : pas d'information sur la vitesse
                continue
            raw = copy.deepcopy(p.raw)
            raw.update({"initial_perimeter": a["geometry"], "ignition": None, "start_time": a["observed_at"], "horizons_min": [int(dt)],
                        "ensemble": {"members": 1}, "observed_validation": []})
            q = PreparedInputs(raw)
            # vent au début de la fenêtre de calage : dernière valeur connue de la série (observée) à cette heure
            t_a = datetime.fromisoformat(a["observed_at"].replace("Z", "+00:00"))
            prior = [f for f in p.forecast if datetime.fromisoformat(f["at"].replace("Z", "+00:00")) <= t_a]
            if prior:
                q.wind_kmh, q.wind_from = float(prior[-1]["wind_speed_kmh"]), float(prior[-1]["wind_from_deg"])
            q.proj = p.proj  # même repère
            q.initial = p.proj.fwd(shapely.make_valid(geojson_to_geom(a["geometry"])))
            q.ros_factor = 5.0
            dom = SpatialDomain(q, rothermel)
            arr, _ = dom.arrival_segments(q.moist, q.segments(int(dt)), 1.0)
            obs = p.proj.fwd(geojson_to_geom(b["geometry"]))
            best = (0.0, 1.0)
            for k in np.geomspace(0.2, 5.0, 61):
                g = dom.grid.polygonize(arr <= k * dt)
                if g is None:
                    continue
                g = g.union(q.initial)
                iou = g.intersection(obs).area / g.union(obs).area
                if iou > best[0]:
                    best = (iou, float(k))
            g1 = dom.grid.polygonize(arr <= dt)
            iou1 = (g1.union(q.initial).intersection(obs).area / g1.union(q.initial).union(obs).area) if g1 is not None else 0.0
            ks.append(best[1])
            details.append({"de": a["observed_at"], "a": b["observed_at"], "k": round(best[1], 3), "iou_sans_calibration": round(iou1, 3), "iou_calibre": round(best[0], 3)})
        if not ks:
            raise ValueError("Calibration impossible : dates de périmètres incohérentes")
        w = np.arange(1, len(ks) + 1, dtype=float)  # les paires récentes pèsent davantage
        k = float(np.exp(np.sum(w * np.log(ks)) / w.sum()))
        if k <= 0.21 or k >= 4.9:
            p.warnings.append(f"Facteur de calibration en butée ({k:.2f}) : l'écart modèle/observation dépasse ce que corrige un facteur de vitesse.")
        p.assumptions.append({"parametre": "facteur de vitesse k (calibration)", "valeur": round(k, 3), "origine": "périmètres observés",
                              "remarque": "vitesses Rothermel multipliées par k ; forme et directions inchangées ; " + ("vent de chaque intervalle de calage pris dans la série fournie (mesures)" if p.forecast else "calibration effectuée avec le vent du départ (pas de série de vent sur les intervalles)"), "detail": details})
        self.last_calibration = details
        return k


class HuygensEllipse(BaseEngine):
    id = "huygens_ellipse"

    def get_metadata(self):
        return ModelMetadata(
            name="Ellipse de Huygens (combustible homogène)", version="1.0.0", family="semi_empirique",
            required_inputs=["ignition ou initial_perimeter", "vent", "humidités ou T/HR"], spatial_resolution_m=None, temporal_step_min=None,
            validity_domain="Combustible homogène autour du feu ; estimation rapide de premier niveau.",
            known_limits="Ignore l'hétérogénéité des combustibles ; vitesse issue du combustible au point d'éclosion.",
            validation_status="en_cours", references=["Van Wagner 1969", "Anderson 1983", "Richards 1990 (principe de Huygens)"])

    def _fuel_at_origin(self, p):
        if p.fuel_override:
            return p.fuel_override
        c = p.initial.centroid
        for g, code, _, _ in p.fuel_polys:
            if g.contains(c) or g.distance(c) < 1:
                return code
        return p.fuel_outside

    @staticmethod
    def _expand(geom, res: SpreadResult, dt: float, nmax: int = 240):
        if dt <= 0 or res.ros_head_m_min <= 0:
            return geom
        dh, db = res.ros_head_m_min * dt, res.ros_back_m_min * dt
        a = (dh + db) / 2
        b = a / res.length_to_breadth
        ell = shapely.affinity.scale(Point(0, 0).buffer(1, quad_segs=16), a, b)
        ell = rotate(ell, 90 - res.heading_deg, origin=(0, 0))  # axe majeur vers le cap
        off = dh - a
        ell = translate(ell, off * math.sin(math.radians(res.heading_deg)), off * math.cos(math.radians(res.heading_deg)))
        if geom.geom_type == "Point":
            pts = [geom]
        else:
            line = geom.boundary
            n = max(8, min(nmax, int(line.length / max(20.0, b / 2))))
            pts = [line.interpolate(i / n, normalized=True) for i in range(n)]
        waves = [translate(ell, pt.x, pt.y) for pt in pts]
        out = shapely.union_all(waves + ([geom] if geom.geom_type != "Point" else []))
        return out.simplify(max(5.0, b / 20))

    def run_simulation(self, inputs: dict) -> dict:
        t0 = time.time()
        p = PreparedInputs(inputs)
        if p.missing:
            raise ValueError("Paramètres manquants : " + ", ".join(p.missing))
        code = self._fuel_at_origin(p)
        fm = FUEL_MODELS[code]
        p.assumptions.append({"parametre": "combustible homogène", "valeur": code, "origine": "point d'éclosion", "remarque": fm.name})
        obs_times = [(datetime.fromisoformat(o["observed_at"].replace("Z", "+00:00")) - p.start).total_seconds() / 60 for o in p.raw.get("observed_validation") or []]
        hmax = max(p.horizons + [int(math.ceil(t)) for t in obs_times if t > 0])
        members = member_perturbations(p)
        times = sorted(set(p.horizons + [t for t in obs_times if t > 0]))
        results = []  # par membre : {t: geom}
        base_res = None
        for mbr in members:
            moist = perturbed_moisture(p.moist, mbr["dm"])
            segs = p.segments(hmax, mbr["wind_scale"], mbr["dir_shift"])
            geom, out = p.initial, {}
            for t0s, t1s, ws, wd in segs:
                res = rothermel(fm, moist, ws * p.waf, (wd + 180) % 360, p.slope, p.upslope)
                if mbr["base"] and base_res is None:
                    base_res = res
                for t in times:
                    if t0s < t <= t1s:
                        out[t] = self._expand(geom, res, t - t0s)
                geom = self._expand(geom, res, t1s - t0s)
            results.append(out)
        base = results[0]
        horizon_geoms = {h: base.get(h) for h in p.horizons}
        envelopes, member_areas = {}, {}
        if len(results) > 1:
            for h in p.horizons:
                geoms = sorted([r[h] for r in results if h in r], key=lambda g: g.area)
                member_areas[h] = [g.area for g in geoms]
                envelopes[h] = {0.1: shapely.union_all(geoms)}  # union des membres = zone potentiellement atteignable
        extras = {"comportement": {code: spread_summary(base_res)}, "combustible_dominant": code, "membres": len(results),
                  "enveloppe_methode": "union des membres de l'ensemble",
                  "validation": self._validation_metrics(p, lambda t: base.get(t) or (self._expand(p.initial, base_res, t) if base_res else None))}
        return self._finalize(p, horizon_geoms, envelopes, member_areas, extras, t0=t0)

    def get_results(self, run_id):
        raise NotImplementedError

    def validate_model(self, fires):
        return backtest(self, fires)


# ---------------------------------------------------------------------------------------------
# Émulateur IA (forêt aléatoire) de Rothermel
# ---------------------------------------------------------------------------------------------
BURNABLE = [c for c, f in FUEL_MODELS.items() if f.burnable and f.verified]


def _emulator_features(fm, moist: Moisture, wind_mid_kmh, slope_pct, rel_angle_deg):
    return [fm.sav_1h, fm.load_1h, fm.load_10h, fm.load_100h, fm.load_herb + fm.load_woody, fm.depth_ft, fm.mx_dead,
            moist.d1, moist.d10, moist.d100, moist.herb, moist.woody, wind_mid_kmh, slope_pct,
            math.cos(math.radians(rel_angle_deg)), math.sin(math.radians(rel_angle_deg))]


class IAEmulator:
    path = MODELS_DIR / "ia_emulateur_rf.joblib"

    def __init__(self):
        self.model = None
        self.report = None

    def load_or_train(self, n: int = 12000, seed: int = 7):
        import joblib
        if self.model is not None:
            return
        if self.path.exists():
            obj = joblib.load(self.path)
            self.model, self.report = obj["model"], obj["report"]
            return
        from sklearn.ensemble import RandomForestRegressor
        from sklearn.model_selection import train_test_split
        rng = np.random.default_rng(seed)
        X, Y = [], []
        for _ in range(n):
            fm = FUEL_MODELS[BURNABLE[rng.integers(len(BURNABLE))]]
            d1 = rng.uniform(0.02, 0.2)
            m = Moisture(d1, d1 + rng.uniform(0, 0.03), d1 + rng.uniform(0.01, 0.05), rng.uniform(0.3, 1.2), rng.uniform(0.6, 1.5))
            w = rng.uniform(0, 35)
            s = rng.choice([0.0, rng.uniform(0, 70)])
            rel = rng.uniform(-180, 180)
            r = rothermel(fm, m, w, 0.0, s, rel)
            X.append(_emulator_features(fm, m, w, s, rel))
            dev = ((r.heading_deg + 180) % 360) - 180
            Y.append([math.log1p(r.ros_head_m_min), r.length_to_breadth, math.cos(math.radians(dev)), math.sin(math.radians(dev))])
        X, Y = np.array(X), np.array(Y)
        Xtr, Xte, Ytr, Yte = train_test_split(X, Y, test_size=0.2, random_state=seed)
        model = RandomForestRegressor(n_estimators=80, min_samples_leaf=2, n_jobs=-1, random_state=seed).fit(Xtr, Ytr)
        pred = model.predict(Xte)
        r2 = [float(1 - ((Yte[:, i] - pred[:, i]) ** 2).sum() / ((Yte[:, i] - Yte[:, i].mean()) ** 2).sum()) for i in range(Y.shape[1])]
        ros_true, ros_pred = np.expm1(Yte[:, 0]), np.expm1(pred[:, 0])
        self.report = {"echantillons": n, "r2_log_vitesse": round(r2[0], 4), "r2_LB": round(r2[1], 4),
                       "erreur_relative_mediane_vitesse": round(float(np.median(np.abs(ros_pred - ros_true) / np.maximum(ros_true, 0.05))), 4),
                       "donnees": "synthétiques (sorties du modèle de Rothermel)"}
        MODELS_DIR.mkdir(parents=True, exist_ok=True)
        joblib.dump({"model": model, "report": self.report}, self.path, compress=3)
        self.model = model

    def spread(self, fm, moist, wind_mid_kmh, wind_to_deg, slope_pct=0.0, upslope_deg=0.0):
        self.load_or_train()
        if not fm.burnable:
            return rothermel(fm, moist, 0, 0)
        rel = upslope_deg - wind_to_deg
        y = self.model.predict(np.array([_emulator_features(fm, moist, wind_mid_kmh, slope_pct, rel)]))[0]
        ros = max(0.0, math.expm1(y[0]))
        lb = max(1.0, float(y[1]))
        ecc = math.sqrt(lb * lb - 1) / lb
        dev = math.degrees(math.atan2(y[3], y[2]))
        ref = rothermel(fm, moist, 0, 0)  # intensité sans vent pour l'ordre de grandeur
        return SpreadResult(ref.ros_no_wind_m_min, ros, ros * (1 - ecc) / (1 + ecc), (wind_to_deg + dev) % 360, lb, ecc, float("nan"),
                            False, ref.reaction_intensity_kw_m2, float("nan"), float("nan"), float("nan"), float("nan"))


EMULATOR = IAEmulator()


class IAEmulatorEngine(RothermelMTT):
    id = "ia_emulateur_rf"
    spread = staticmethod(lambda *a, **k: EMULATOR.spread(*a, **k))

    def get_metadata(self):
        EMULATOR.load_or_train()
        return ModelMetadata(
            name="Émulateur IA (forêt aléatoire) de Rothermel", version="0.1.0", family="ia",
            required_inputs=["mêmes entrées que rothermel_mtt"], spatial_resolution_m=50, temporal_step_min=None,
            validity_domain="Domaine des données d'entraînement synthétiques (modèles d'Anderson, vent ≤ 35 km/h à mi-flamme).",
            known_limits="Entraîné sur des SORTIES DE MODÈLE et non sur des feux réels : n'apporte aucune information supplémentaire sur le comportement réel. "
                         "Sert d'architecture pour un futur apprentissage sur périmètres observés algériens.",
            validation_status="non_valide", performance=EMULATOR.report or {}, references=["Breiman 2001"])


# ---------------------------------------------------------------------------------------------
# Validation rétrospective sur des incendies indépendants
# ---------------------------------------------------------------------------------------------
def backtest(engine: BaseEngine, fires: list[dict]) -> dict:
    """Pour chaque feu : prévision P_i → P_{i+1}. Le modèle hybride n'est calibré que sur les paires
    antérieures (pas de fuite d'information depuis la période évaluée)."""
    rows = []
    for f in fires:
        per = sorted(f.get("perimeters") or [], key=lambda o: o["observed_at"])
        for i in range(len(per) - 1):
            a, b = per[i], per[i + 1]
            dt = (datetime.fromisoformat(b["observed_at"].replace("Z", "+00:00")) - datetime.fromisoformat(a["observed_at"].replace("Z", "+00:00"))).total_seconds() / 60
            if dt <= 0:
                continue
            inp = copy.deepcopy(f["inputs"])
            inp.update({"start_time": a["observed_at"], "initial_perimeter": a["geometry"], "ignition": None, "horizons_min": [int(dt)],
                        "ensemble": {"members": 1}, "observed_validation": [b]})
            if engine.id == "hybride_calibre":
                if i < 1:
                    continue
                inp["calibration_perimeters"] = per[: i + 1]
            try:
                r = engine.run_simulation(inp)
                v = (r.get("validation") or [{}])[0]
                v.update({"feu": f.get("id"), "paire": i})
                rows.append(v)
            except Exception as e:  # noqa: BLE001
                rows.append({"feu": f.get("id"), "paire": i, "valide": False, "erreur": str(e)})
    ok = [r for r in rows if r.get("valide")]
    agg = {}
    for key in ["iou", "dice", "f1", "precision", "rappel", "erreur_surface_pct", "distance_moyenne_fronts_m", "erreur_vitesse_ha_h"]:
        vals = [r[key] for r in ok if r.get(key) is not None]
        if vals:
            agg[key] = round(float(np.mean(vals)), 4)
    return {"modele": engine.id, "evaluations": len(ok), "echecs": len(rows) - len(ok), "moyennes": agg, "detail": rows,
            "avertissement": "Évaluation sur les périmètres disponibles en base ; sur données de démonstration, ces chiffres n'ont aucune valeur scientifique."}


ENGINES: dict[str, BaseEngine] = {e.id: e for e in [RothermelMTT(), HuygensEllipse(), HybridCalibrated(), IAEmulatorEngine()]}

UNAVAILABLE = [
    {"id": "farsite", "nom": "FARSITE", "famille": "physique", "raison": "Logiciel externe (USFS) non intégré ; nécessite paysage LCP (MNT, combustibles, couvert)."},
    {"id": "flammap", "nom": "FlamMap", "famille": "physique", "raison": "Logiciel externe non intégré ; le moteur rothermel_mtt en reprend le principe (MTT)."},
    {"id": "level_set", "nom": "Level Set", "famille": "physique", "raison": "Non implémenté."},
    {"id": "wrf_sfire", "nom": "WRF-SFIRE", "famille": "physique couplé atmosphère", "raison": "Nécessite un calcul haute performance et des données atmosphériques 3D."},
    {"id": "unet", "nom": "U-Net", "famille": "ia", "raison": "Aucune série de périmètres observés algériens disponible pour l'entraînement."},
    {"id": "convlstm", "nom": "ConvLSTM", "famille": "ia", "raison": "Aucune série temporelle de périmètres disponible pour l'entraînement."},
    {"id": "gnn", "nom": "Graph Neural Network", "famille": "ia", "raison": "Représentation en graphe du territoire non définie ; données d'entraînement absentes."},
]


def new_run_id() -> str:
    return str(uuid.uuid4())
