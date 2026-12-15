"""Vérification de l'installation du moteur scientifique (npm run science:check).
Exécute réellement chaque moteur de propagation sur un cas test et charge les modèles de risque présents."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def main() -> int:
    try:
        from service.app import diagnostic
    except Exception as e:  # noqa: BLE001
        print(f"✖ Impossible de charger le service : {e}\n  → npm run science:setup")
        return 1
    models_dir = Path(__file__).resolve().parents[1] / "models"
    latest = {}
    for a in sorted(models_dir.glob("susceptibilite_*.joblib")):
        latest[a.name.rsplit("_", 1)[0]] = a          # dernier modèle de chaque algorithme
    arts = list(latest.values())
    d = diagnostic({"artifacts": [f"models/{a.name}" for a in arts]})
    bad = 0
    print(f"Python {d['python']}\n\nBibliothèques :")
    for l in d["bibliotheques"]:
        bad += not l["ok"]
        print(f"  {'✔' if l['ok'] else '✖'} {l['module']:<10} {l.get('version') or l.get('erreur')}  ({l['role']})")
    print("\nMoteurs de propagation (cas test : éclosion en Kabylie, vent 20 km/h, combustible A1) :")
    for e in d["moteurs_propagation"]:
        bad += not e["ok"]
        print(f"  {'✔' if e['ok'] else '✖'} {e['id']:<18} {('surface au dernier horizon : %.1f ha' % e['surface_test_ha']) if e['ok'] else e.get('erreur') or e.get('message')}  [{e['duree_s']} s]")
    print(f"  · non intégrés (déclarés comme tels) : {', '.join(d['non_integres'])}")
    print("\nModèles de risque exportés :")
    if not d["modeles_risque"]:
        print("  · aucun modèle entraîné pour l'instant (page Risque & IA → Entraîner)")
    for m in d["modeles_risque"]:
        bad += not m["ok"]
        print(f"  {'✔' if m['ok'] else '✖'} {m['artifact']} {('(%d variables)' % m['variables']) if m['ok'] else m.get('erreur')}")
    print(f"  {'✔' if d['emulateur_ia'] else '·'} émulateur IA {'présent' if d['emulateur_ia'] else 'absent (entraîné au premier démarrage du service)'}")
    print("\n" + ("✔ Installation complète et fonctionnelle." if not bad else f"✖ {bad} problème(s) détecté(s)."))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
