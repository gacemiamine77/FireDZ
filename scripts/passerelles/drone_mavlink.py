#!/usr/bin/env python3
"""
Passerelle MAVLink → plateforme (position et trajectoire d'un drone en temps réel).

Lit le flux MAVLink d'une station sol (QGroundControl / Mission Planner retransmettant en UDP, liaison radio
série, ou routeur mavlink-router) et envoie périodiquement la position à la plateforme :
    POST {API}/api/telemetry/drones/{CODE}/positions   (en-tête X-API-Key)

LECTURE SEULE : la passerelle n'envoie aucune commande au drone (aucun message MAVLink émis).

Installation :  pip install pymavlink requests
Exemples :
    python drone_mavlink.py --api http://serveur:4000 --code DR-TO-01 --key fdz_xxx --source udpin:0.0.0.0:14550
    python drone_mavlink.py --api https://... --code DR-BJ-02 --key fdz_xxx --source COM5 --baud 57600
Dans QGroundControl : Paramètres > MAVLink > « Retransmission MAVLink » vers l'adresse de cette passerelle (port 14550).

Messages utilisés : GLOBAL_POSITION_INT (position, altitude, vitesse, cap), SYS_STATUS (batterie),
SYSTEM_TIME (heure GPS, si disponible ; sinon heure de la passerelle en UTC).
Les points sont mis en tampon et renvoyés si la plateforme est momentanément injoignable.
"""
from __future__ import annotations

import argparse
import math
import sys
import time
from collections import deque
from datetime import datetime, timezone


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Passerelle MAVLink → plateforme incendies (lecture seule)")
    ap.add_argument("--api", required=True, help="URL de la plateforme, ex. http://localhost:4000")
    ap.add_argument("--code", required=True, help="Code du drone dans la plateforme (Ressources → Drones)")
    ap.add_argument("--key", required=True, help="Clé d'API de portée « drone_telemetry »")
    ap.add_argument("--source", default="udpin:0.0.0.0:14550", help="Connexion pymavlink (udpin:…, tcp:…, COM5, /dev/ttyUSB0)")
    ap.add_argument("--baud", type=int, default=57600)
    ap.add_argument("--interval", type=float, default=2.0, help="Envoi toutes les N secondes")
    ap.add_argument("--min-move-m", type=float, default=2.0, help="N'enregistrer un point que si le drone a bougé de N m")
    ap.add_argument("--duration", type=float, default=0, help="Arrêt après N secondes (0 = sans fin ; utile pour les tests)")
    a = ap.parse_args(argv)

    import requests
    from pymavlink import mavutil

    conn = mavutil.mavlink_connection(a.source, baud=a.baud, source_system=255, source_component=190)
    print(f"[passerelle] écoute {a.source} … (lecture seule)", flush=True)
    url = f"{a.api.rstrip('/')}/api/telemetry/drones/{a.code}/positions"
    buf: deque = deque(maxlen=20000)
    battery = None
    gps_offset = None  # écart entre l'heure GPS et l'horloge locale
    last_pt = None
    last_send = time.time()
    t0 = time.time()
    sent = 0
    while True:
        msg = conn.recv_match(type=["GLOBAL_POSITION_INT", "SYS_STATUS", "SYSTEM_TIME"], blocking=True, timeout=1)
        now = time.time()
        if msg is not None:
            t = msg.get_type()
            if t == "SYS_STATUS" and msg.battery_remaining >= 0:
                battery = int(msg.battery_remaining)
            elif t == "SYSTEM_TIME" and msg.time_unix_usec > 1e15:
                gps_offset = msg.time_unix_usec / 1e6 - now
            elif t == "GLOBAL_POSITION_INT" and (msg.lat or msg.lon):
                lat, lon = msg.lat / 1e7, msg.lon / 1e7
                if last_pt:
                    dy = (lat - last_pt[0]) * 110_574
                    dx = (lon - last_pt[1]) * 111_320 * math.cos(math.radians(lat))
                    if math.hypot(dx, dy) < a.min_move_m:
                        continue
                last_pt = (lat, lon)
                ts = datetime.fromtimestamp(now + (gps_offset or 0), tz=timezone.utc).isoformat()
                p = {"ts": ts, "lat": round(lat, 7), "lon": round(lon, 7), "alt": round(msg.alt / 1000, 1),
                     "speed": round(math.hypot(msg.vx, msg.vy) / 100, 2)}
                if msg.hdg != 65535:
                    p["heading"] = round(msg.hdg / 100, 1)
                if battery is not None:
                    p["battery"] = battery
                buf.append(p)
        if buf and now - last_send >= a.interval:
            batch = list(buf)[:2000]
            try:
                r = requests.post(url, json={"points": batch}, headers={"X-API-Key": a.key}, timeout=10)
                if r.status_code in (200, 201):
                    for _ in batch:
                        buf.popleft()
                    sent += len(batch)
                    print(f"[passerelle] {len(batch)} point(s) envoyés (total {sent})", flush=True)
                elif r.status_code in (401, 403, 404):
                    print(f"[passerelle] refus définitif HTTP {r.status_code} : {r.text[:200]}", file=sys.stderr)
                    return 2
                else:
                    print(f"[passerelle] HTTP {r.status_code}, nouvel essai : {r.text[:120]}", file=sys.stderr)
            except requests.RequestException as e:
                print(f"[passerelle] plateforme injoignable ({e.__class__.__name__}), {len(buf)} point(s) en attente", file=sys.stderr)
            last_send = now
        if a.duration and now - t0 > a.duration:
            return 0


if __name__ == "__main__":
    sys.exit(main())
