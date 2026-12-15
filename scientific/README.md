# Moteur scientifique (Python)

Service FastAPI **sans état**, appelé uniquement par le backend (`SCIENCE_URL`, port 8001 par défaut).

- `fire_model_engine/` : propagation – `contract.py` (contrat commun), `fuels.py` (Anderson 13 + sélection Scott & Burgan),
  `rothermel.py`, `engines.py` (rothermel_mtt, huygens_ellipse, hybride_calibre, ia_emulateur_rf), `metrics.py`, `geo.py`.
- `risk/susceptibility.py` : susceptibilité ML (LR, RF, XGBoost, LightGBM ; validations spatiale/temporelle ; SHAP ; export).
- `service/app.py` : API HTTP. `tests/` : 25 tests (pytest).
- `models/` : modèles exportés (`*.joblib`, non versionnés).

```bash
npm run science:setup     # depuis la racine : .venv + requirements.txt
npm run science           # démarre le service
python -m pytest -q tests # depuis scientific/
```
Méthodes, vérifications et limites : [../docs/modeles-scientifiques.md](../docs/modeles-scientifiques.md).
