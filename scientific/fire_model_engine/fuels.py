"""
Modèles de combustibles.

- Les 13 modèles d'Anderson (1982, « Aids to determining fuel models for estimating fire behavior »,
  USDA GTR INT-122) sont intégrés avec leurs paramètres standard.
- Les 40 modèles de Scott & Burgan (2005, GTR RMRS-153) : la structure est prête (même format), mais
  seuls quelques modèles sont saisis ; leurs valeurs doivent être vérifiées contre la publication avant usage
  opérationnel (`verified=False`).
- La correspondance végétation algérienne → modèle est une HYPOTHÈSE DE DÉPART à calibrer avec les
  données de terrain (DGF, INRF) : elle est toujours renvoyée dans les hypothèses de la simulation.
"""
from __future__ import annotations

from dataclasses import dataclass

TONS_PER_ACRE_TO_LB_PER_FT2 = 0.0459137


@dataclass(frozen=True)
class FuelModel:
    code: str
    name: str
    load_1h: float      # t/acre
    load_10h: float
    load_100h: float
    load_herb: float
    load_woody: float
    sav_1h: float       # 1/ft
    sav_herb: float
    sav_woody: float
    depth_ft: float
    mx_dead: float      # humidité d'extinction des morts (fraction)
    heat: float = 8000.0  # BTU/lb
    family: str = "anderson"
    verified: bool = True

    @property
    def burnable(self) -> bool:
        return self.load_1h + self.load_10h + self.load_100h + self.load_herb + self.load_woody > 0


def _a(code, name, l1, l10, l100, live, sav, depth, mx, live_kind="woody"):
    return FuelModel(code, name, l1, l10, l100,
                     live if live_kind == "herb" else 0.0, live if live_kind == "woody" else 0.0,
                     sav, 1500.0, 1500.0, depth, mx / 100.0)


FUEL_MODELS: dict[str, FuelModel] = {m.code: m for m in [
    _a("A1", "Herbe courte (Anderson 1)", 0.74, 0, 0, 0, 3500, 1.0, 12),
    _a("A2", "Herbe sous couvert clair / savane (Anderson 2)", 2.0, 1.0, 0.5, 0.5, 3000, 1.0, 15, "herb"),
    _a("A3", "Herbe haute / céréales sur pied (Anderson 3)", 3.01, 0, 0, 0, 1500, 2.5, 25),
    _a("A4", "Maquis dense / chaparral (Anderson 4)", 5.01, 4.01, 2.0, 5.01, 2000, 6.0, 20),
    _a("A5", "Broussailles basses (Anderson 5)", 1.0, 0.5, 0, 2.0, 2000, 2.0, 20),
    _a("A6", "Broussailles sèches / garrigue (Anderson 6)", 1.5, 2.5, 2.0, 0, 1750, 2.5, 25),
    _a("A7", "Sous-bois inflammable sous résineux (Anderson 7)", 1.13, 1.87, 1.5, 0.37, 1750, 2.5, 40),
    _a("A8", "Litière compacte de forêt (Anderson 8)", 1.5, 1.0, 2.5, 0, 2000, 0.2, 30),
    _a("A9", "Litière de feuillus / aiguilles longues (Anderson 9)", 2.92, 0.41, 0.15, 0, 2500, 0.2, 25),
    _a("A10", "Forêt avec sous-bois et débris (Anderson 10)", 3.01, 2.0, 5.01, 2.0, 2000, 1.0, 25),
    _a("A11", "Rémanents légers (Anderson 11)", 1.5, 4.51, 5.51, 0, 1500, 1.0, 15),
    _a("A12", "Rémanents moyens (Anderson 12)", 4.01, 14.03, 16.53, 0, 1500, 2.3, 20),
    _a("A13", "Rémanents lourds (Anderson 13)", 7.01, 23.04, 28.05, 0, 1500, 3.0, 25),
    FuelModel("NB", "Non combustible", 0, 0, 0, 0, 0, 1, 1, 1, 1, 0.01, family="nb"),
    # Scott & Burgan (2005) – sélection, à vérifier avant usage opérationnel
    FuelModel("GR2", "Herbe basse sèche (Scott & Burgan GR2)", 0.10, 0, 0, 1.0, 0, 2000, 1800, 1500, 1.0, 0.15,
              family="scott_burgan", verified=False),
    FuelModel("SH5", "Broussaille haute, charge élevée (Scott & Burgan SH5)", 3.6, 2.1, 0, 0, 2.9, 750, 1800, 1600, 6.0, 0.15,
              family="scott_burgan", verified=False),
    FuelModel("TU5", "Sous-bois très chargé (Scott & Burgan TU5)", 4.0, 4.0, 3.0, 0, 3.0, 1500, 1800, 750, 1.0, 0.25,
              family="scott_burgan", verified=False),
]}

# Hypothèse de correspondance végétation → modèle (mots-clés en minuscules, premier trouvé)
VEGETATION_TO_FUEL: list[tuple[str, str, str]] = [
    ("maquis", "A4", "Maquis méditerranéen dense assimilé au chaparral"),
    ("chêne-liège", "A4", "Subéraie à sous-bois de maquis (bruyère, arbousier, ciste)"),
    ("liège", "A4", "Subéraie à sous-bois de maquis"),
    ("pin d'alep", "A7", "Pinède à sous-bois de romarin / garrigue"),
    ("pin", "A7", "Pinède à sous-bois inflammable"),
    ("cèdre", "A10", "Cédraie avec litière et débris"),
    ("sapin", "A10", "Sapinière avec litière et débris"),
    ("zéen", "A9", "Chênaie caducifoliée, litière de feuilles"),
    ("afarès", "A9", "Chênaie caducifoliée, litière de feuilles"),
    ("chêne vert", "A6", "Yeuseraie à garrigue"),
    ("garrigue", "A6", "Garrigue"),
    ("broussaille", "A5", "Broussailles basses"),
    ("céréale", "A3", "Céréales sur pied"),
    ("herbe", "A1", "Herbacées sèches"),
]
DEFAULT_OUTSIDE_FOREST = "A1"


def fuel_for_vegetation(text: str | None) -> tuple[str, str]:
    t = (text or "").lower()
    for key, code, why in VEGETATION_TO_FUEL:
        if key in t:
            return code, why
    return "A6", "Végétation non reconnue : garrigue (A6) par défaut"
