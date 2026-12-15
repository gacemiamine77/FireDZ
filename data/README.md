# Données

- `samples/` : fichiers d'exemple **fictifs** pour tester les imports.
  - `meteo_exemple.csv` : import météo (la 3e ligne contient une température aberrante → rejetée par le contrôle qualité ; la 4e a une humidité manquante → suspecte).
  - `firms_exemple.csv` : format CSV NASA FIRMS ; la 3e détection (31,68° N) est filtrée (zone de torchères).
  - `perimetre_exemple.geojson` : périmètre à coller dans « Ajouter un périmètre observé ».
- `historical/` : emplacement prévu pour les données historiques DGF (non fournies).
- `demonstration/` : le jeu de démonstration est généré par `npm run db:seed` (voir `backend/src/database/demoSeed.ts`).
