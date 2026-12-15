#!/usr/bin/env python3
"""
Exemple : envoi des observations d'une station météorologique automatique à la plateforme.
    POST {API}/api/telemetry/stations/{CODE}/observations   (en-tête X-API-Key, portée « station_observations »)

À adapter à l'enregistreur de la station (Campbell, Davis, Vaisala…) : lire la dernière mesure, l'envoyer
toutes les 10 min (tâche planifiée Windows ou cron). Les valeurs absentes sont simplement omises.

    python station_push.py --api http://serveur:4000 --code ST-TO-03 --key fdz_xxx --temperature 31.5 --humidity 24 --wind 18 --dir 290
"""
import argparse
import sys
from datetime import datetime, timezone

import requests


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", required=True)
    ap.add_argument("--code", required=True)
    ap.add_argument("--key", required=True)
    ap.add_argument("--temperature", type=float, help="°C")
    ap.add_argument("--humidity", type=float, help="%")
    ap.add_argument("--wind", type=float, help="km/h (vent moyen 10 min)")
    ap.add_argument("--gust", type=float, help="km/h")
    ap.add_argument("--dir", type=float, help="degrés, direction d'où vient le vent")
    ap.add_argument("--rain", type=float, help="mm sur la période")
    ap.add_argument("--pressure", type=float, help="hPa")
    a = ap.parse_args(argv)
    obs = {"observed_at": datetime.now(timezone.utc).isoformat(), "temperature_c": a.temperature, "humidity_pct": a.humidity,
           "wind_speed_kmh": a.wind, "gust_kmh": a.gust, "wind_dir_deg": a.dir, "precip_mm": a.rain, "pressure_hpa": a.pressure}
    obs = {k: v for k, v in obs.items() if v is not None}
    r = requests.post(f"{a.api.rstrip('/')}/api/telemetry/stations/{a.code}/observations", json=obs, headers={"X-API-Key": a.key}, timeout=15)
    print(r.status_code, r.text)
    return 0 if r.status_code in (200, 201) else 1


if __name__ == "__main__":
    sys.exit(main())
