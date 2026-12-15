"""
Modèle de propagation d'un feu de surface de Rothermel (1972), formulation multi-classes d'Albini (1976),
avec forme elliptique d'Anderson (1983) pour la vitesse dans une direction quelconque.

Unités internes impériales (comme la publication), conversions en sortie :
ROS en m/min, intensité du front (Byram) en kW/m, longueur de flamme en m.

Hypothèses du modèle (à rappeler à l'utilisateur) : feu de surface en régime permanent, combustible
homogène et continu dans la cellule, vent et pente uniformes, pas de transition en cimes ni de sautes de feu.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

from .fuels import FuelModel, TONS_PER_ACRE_TO_LB_PER_FT2

RHO_P = 32.0     # masse volumique des particules (lb/ft³)
S_T = 0.0555     # teneur totale en minéraux
S_E = 0.010      # teneur en minéraux efficaces
FT_MIN_TO_M_MIN = 0.3048
MPH_TO_FT_MIN = 88.0


@dataclass
class Moisture:
    """Teneurs en eau des combustibles (fractions, ex. 0.06 = 6 %)."""
    d1: float
    d10: float
    d100: float
    herb: float
    woody: float


@dataclass
class SpreadResult:
    ros_no_wind_m_min: float
    ros_head_m_min: float
    ros_back_m_min: float
    heading_deg: float             # direction de propagation maximale (vers laquelle le feu avance)
    length_to_breadth: float
    eccentricity: float
    effective_wind_mph: float
    wind_limited: bool
    reaction_intensity_kw_m2: float
    fireline_intensity_kw_m: float
    flame_length_m: float
    phi_wind: float
    phi_slope: float


def _eta_m(m: float, mx: float) -> float:
    if mx <= 0:
        return 0.0
    r = min(1.0, m / mx)
    return max(0.0, 1 - 2.59 * r + 5.11 * r ** 2 - 3.52 * r ** 3)


def rothermel(fm: FuelModel, moist: Moisture, midflame_wind_kmh: float, wind_to_deg: float,
              slope_pct: float = 0.0, upslope_deg: float = 0.0) -> SpreadResult:
    """
    midflame_wind_kmh : vent à mi-hauteur de flamme (déjà corrigé par le facteur d'ajustement du vent).
    wind_to_deg : direction VERS laquelle souffle le vent (azimut, 0 = nord).
    slope_pct : pente en %, upslope_deg : azimut de la montée.
    """
    if not fm.burnable:
        return SpreadResult(0, 0, 0, wind_to_deg, 1, 0, 0, False, 0, 0, 0, 0, 0)

    k = TONS_PER_ACRE_TO_LB_PER_FT2
    dead = [(fm.load_1h * k, fm.sav_1h, moist.d1), (fm.load_10h * k, 109.0, moist.d10), (fm.load_100h * k, 30.0, moist.d100)]
    live = [(fm.load_herb * k, fm.sav_herb, moist.herb), (fm.load_woody * k, fm.sav_woody, moist.woody)]
    dead = [c for c in dead if c[0] > 0]
    live = [c for c in live if c[0] > 0]

    def cat(classes):
        a = [w * s / RHO_P for w, s, _ in classes]
        A = sum(a)
        f = [x / A for x in a] if A > 0 else []
        sigma = sum(fi * s for fi, (_, s, _) in zip(f, classes))
        wn = sum(fi * w * (1 - S_T) for fi, (w, _, _) in zip(f, classes))
        m = sum(fi * mm for fi, (_, _, mm) in zip(f, classes))
        return A, f, sigma, wn, m

    A_d, f_d, sig_d, wn_d, m_d = cat(dead)
    A_l, f_l, sig_l, wn_l, m_l = cat(live) if live else (0.0, [], 0.0, 0.0, 0.0)
    A_t = A_d + A_l
    F_d, F_l = A_d / A_t, A_l / A_t
    sigma = F_d * sig_d + F_l * sig_l

    w0_total = sum(w for w, _, _ in dead + live)
    rho_b = w0_total / fm.depth_ft
    beta = rho_b / RHO_P
    beta_op = 3.348 * sigma ** -0.8189
    ratio = beta / beta_op

    gamma_max = sigma ** 1.5 / (495 + 0.0594 * sigma ** 1.5)
    A_exp = 133 * sigma ** -0.7913
    gamma = gamma_max * ratio ** A_exp * math.exp(A_exp * (1 - ratio))

    # Humidité d'extinction des vivants (Albini 1976)
    mx_live = fm.mx_dead
    if live:
        num = sum(w * math.exp(-138 / s) for w, s, _ in dead)
        den = sum(w * math.exp(-500 / s) for w, s, _ in live)
        mf_dead = sum(w * math.exp(-138 / s) * m for w, s, m in dead) / num if num > 0 else 0
        W = num / den if den > 0 else 0
        mx_live = max(fm.mx_dead, 2.9 * W * (1 - mf_dead / fm.mx_dead) - 0.226)

    eta_s = min(1.0, 0.174 * S_E ** -0.19)
    I_R = gamma * fm.heat * eta_s * (wn_d * _eta_m(m_d, fm.mx_dead) + wn_l * _eta_m(m_l, mx_live))  # BTU/ft²/min

    xi = math.exp((0.792 + 0.681 * sigma ** 0.5) * (beta + 0.1)) / (192 + 0.2595 * sigma)

    # Puits de chaleur
    def sink(classes, f):
        return sum(fi * math.exp(-138 / s) * (250 + 1116 * m) for fi, (_, s, m) in zip(f, classes))
    heat_sink = rho_b * (F_d * sink(dead, f_d) + (F_l * sink(live, f_l) if live else 0))

    R0 = I_R * xi / heat_sink if heat_sink > 0 else 0.0  # ft/min, sans vent ni pente

    # Vent et pente
    C = 7.47 * math.exp(-0.133 * sigma ** 0.55)
    B = 0.02526 * sigma ** 0.54
    E = 0.715 * math.exp(-3.59e-4 * sigma)
    U = midflame_wind_kmh / 1.609344 * MPH_TO_FT_MIN   # ft/min
    wind_limited = False
    if U > 0.9 * I_R:                                   # limite du vent efficace (Rothermel 1972)
        U, wind_limited = 0.9 * I_R, True
    phi_w = C * U ** B * ratio ** -E if U > 0 else 0.0
    tan_slope = slope_pct / 100.0
    phi_s = 5.275 * beta ** -0.3 * tan_slope ** 2

    # Combinaison vectorielle vent + pente
    x = phi_w * math.sin(math.radians(wind_to_deg)) + phi_s * math.sin(math.radians(upslope_deg))
    y = phi_w * math.cos(math.radians(wind_to_deg)) + phi_s * math.cos(math.radians(upslope_deg))
    phi_e = math.hypot(x, y)
    heading = (math.degrees(math.atan2(x, y)) + 360) % 360 if phi_e > 0 else wind_to_deg
    R_head = R0 * (1 + phi_e)

    # Vent efficace équivalent → rapport longueur/largeur (Anderson 1983)
    u_eff = (phi_e * ratio ** E / C) ** (1 / B) if phi_e > 0 else 0.0
    u_mph = u_eff / MPH_TO_FT_MIN
    lb = min(8.0, max(1.0, 0.936 * math.exp(0.2566 * u_mph) + 0.461 * math.exp(-0.1548 * u_mph) - 0.397))
    ecc = math.sqrt(lb * lb - 1) / lb
    R_back = R_head * (1 - ecc) / (1 + ecc)

    # Intensité de Byram et longueur de flamme
    t_r = 384 / sigma                                # temps de résidence (min)
    H_A = I_R * t_r                                  # BTU/ft²
    I_B = H_A * R_head / 60                          # BTU/ft/s
    flame_ft = 0.45 * I_B ** 0.46 if I_B > 0 else 0.0

    return SpreadResult(
        ros_no_wind_m_min=R0 * FT_MIN_TO_M_MIN,
        ros_head_m_min=R_head * FT_MIN_TO_M_MIN,
        ros_back_m_min=R_back * FT_MIN_TO_M_MIN,
        heading_deg=heading,
        length_to_breadth=lb,
        eccentricity=ecc,
        effective_wind_mph=u_mph,
        wind_limited=wind_limited,
        reaction_intensity_kw_m2=I_R * 0.18936,          # BTU/ft²/min → kW/m²
        fireline_intensity_kw_m=I_B * 3.4613,
        flame_length_m=flame_ft * 0.3048,
        phi_wind=phi_w,
        phi_slope=phi_s,
    )


def directional_ros(res: SpreadResult, azimuth_deg):
    """Vitesse (m/min) dans la direction azimuth_deg depuis le point d'éclosion (ellipse, foyer arrière).
    Accepte un scalaire ou un tableau numpy."""
    import numpy as np
    theta = np.radians(np.asarray(azimuth_deg) - res.heading_deg)
    e = res.eccentricity
    return res.ros_head_m_min * (1 - e) / (1 - e * np.cos(theta))


def estimate_dead_moisture(temp_c: float, rh_pct: float) -> float:
    """Humidité d'équilibre des combustibles morts fins (Simard 1968, utilisée par le NFDRS), en fraction."""
    t_f = temp_c * 9 / 5 + 32
    h = rh_pct
    if h < 10:
        emc = 0.03229 + 0.281073 * h - 0.000578 * h * t_f
    elif h < 50:
        emc = 2.22749 + 0.160107 * h - 0.01478 * t_f
    else:
        emc = 21.0606 + 0.005565 * h * h - 0.00035 * h * t_f - 0.483199 * h
    return max(0.02, emc / 100.0)


def ffmc_to_moisture(ffmc: float) -> float:
    """Teneur en eau des combustibles fins à partir du FFMC (Van Wagner 1987), en fraction."""
    return max(0.02, 147.2 * (101 - ffmc) / (59.5 + ffmc) / 100.0)
