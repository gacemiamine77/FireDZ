# Installation et exploitation

## Prérequis

| Logiciel | Version testée |
|---|---|
| Node.js | 20 ou plus (testé en 22) |
| PostgreSQL | 16 |
| PostGIS | 3.4 |
| Python | 3.11 ou plus (moteur scientifique ; facultatif mais nécessaire pour l'IA et les simulations) |

### PostgreSQL + PostGIS

**Ubuntu / Debian**
```bash
sudo apt install postgresql-16 postgresql-16-postgis-3
sudo -u postgres psql -c "ALTER USER postgres PASSWORD 'postgres';"
sudo -u postgres createdb fire_dz
```

**Windows** : installer PostgreSQL 16 (EDB), puis PostGIS via *Application Stack Builder* → *Spatial Extensions*.
Créer la base `fire_dz` avec pgAdmin.

**Docker** (alternative)
```bash
docker run -d --name fire-db -p 5432:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=fire_dz postgis/postgis:16-3.4
```

L'extension PostGIS est créée automatiquement par la première migration.

## Installation

```bash
cd fire-management-algeria
cp .env.example .env          # adapter DATABASE_URL si besoin
npm install
npm run db:setup              # migrations + référentiels + données de démonstration
npm run science:setup         # crée scientific/.venv et installe les dépendances Python (une fois)
npm run science:check         # VÉRIFIE l'installation : exécute chaque moteur de propagation, recharge les modèles de risque
npm run dev                   # API :4000, interface :5173, moteur scientifique :8001
```

> **Simulations ou cartes IA « indisponibles » ?** Le service Python n'est pas démarré ou une bibliothèque manque.
> `npm run science:check` indique précisément ce qui manque ; l'état réel est aussi visible dans
> **Administration → Moteurs scientifiques** (chaque moteur y est exécuté sur un cas test).
> Le service lit les MNT dans `UPLOAD_DIR/dem` : il doit tourner sur la même machine que l'API (ou partager ce dossier).

Ouvrir http://localhost:5173 (interface du centre) ou http://localhost:5173/signaler (page publique).

## Comptes de démonstration

Mot de passe commun : **`Demo!2026`** (à supprimer ou désactiver avant toute mise en service).

| Compte | Rôle |
|---|---|
| admin@demo.dz | Administrateur national |
| operateur@demo.dz | Opérateur du centre de surveillance |
| wilaya15@demo.dz | Responsable de wilaya (Tizi Ouzou) |
| drones@demo.dz | Responsable des drones (valide les missions) |
| vigie@demo.dz | Observateur de poste de vigie |
| agent@demo.dz | Agent forestier |
| sig@demo.dz | Analyste SIG |
| expert@demo.dz | Expert scientifique (modifie les paramètres) |

## Commandes

| Commande | Effet |
|---|---|
| `npm run dev` | Lance API + interface (rechargement à chaud) |
| `npm run db:migrate` | Applique les migrations non encore appliquées |
| `npm run db:seed` | Référentiels + paramètres + démo (sans effet si la démo existe déjà) |
| `npm run db:seed -w backend -- --no-demo` | Référentiels et paramètres uniquement |
| `npm run db:reset` | **Efface toute la base** puis migre et recharge (développement) |
| `npm test` | Tests Node (unitaires + intégration, base `fire_dz_test` réinitialisée) puis tests Python |
| `npm run science` | Démarre seul le moteur scientifique (FastAPI, port 8001) |
| `npm run science:setup` | Environnement virtuel Python + dépendances (`scientific/requirements.txt`) |
| `npm run science:check` | Diagnostic complet du moteur scientifique (bibliothèques, 4 moteurs de propagation exécutés, modèles de risque) |
| `npm run db:referentiels` | (Re)charge communes, frontière nationale et limites OSM fournies dans `data/referentiels` (`-- --force` pour écraser) |
| `npm run typecheck` | Vérification TypeScript backend + frontend |
| `npm run build` | Compilation (backend `backend/dist`, frontend `frontend/dist`) |
| `NODE_ENV=production npm start` | API compilée, qui sert aussi l'interface compilée sur le port 4000 |
| `npm run db:backup` | Sauvegarde `pg_dump` horodatée dans `backups/` |
| `npm run import:boundaries -w backend -- fichier.geojson wilayas` | Import des limites officielles (propriété `code` = n° de wilaya) |

## Mode démonstration et données réelles

- `DEMO_MODE=true` : génère chaque cycle une météo **synthétique** pour les stations de démonstration et autorise le scénario multi-sources (Administration → Supervision).
- Toutes les données fictives portent `is_demo = true`, sont étiquetées « démo » dans l'interface et peuvent être exclues du tableau de bord.
- Pour passer aux données réelles : `npm run db:seed -w backend -- --no-demo` sur une base neuve, `DEMO_MODE=false`, puis configurer les connecteurs.

### Référentiels géographiques (carte)

| Couche | Fournie avec la plateforme | Données réelles à importer (Administration → Référentiels et relief) |
|---|---|---|
| Communes | **1 540 communes** OpenStreetMap via geoBoundaries (non officielles, CC BY-SA / ODbL), recherche par nom | Limites officielles INCT (GeoJSON / Shapefile) |
| Wilayas | Limites OSM pour les 40 wilayas non concernées par le découpage de 2019/2021 ; point du chef-lieu pour les 18 autres | Limites officielles (champ code 1 à 58) |
| Frontière nationale | OSM via geoBoundaries (ODbL) | — |
| Massifs forestiers | 14 contours de **démonstration** | Contours DGF / inventaire forestier (mode « Remplacer les données de démonstration ») |
| Infrastructures et enjeux, points d'eau | Points de **démonstration** | Fichiers des services concernés (CSV latitude/longitude accepté) |
| Visibilité des vigies | Cercle théorique (rayon du poste) | MNT GeoTIFF (Copernicus DEM GLO-30, SRTM, MNT national) → champ de vision calculé |

Chaque import passe par un **contrôle à blanc** (erreurs par entité : géométrie absente, mauvais type, coordonnées non WGS84…).

### Connecteurs

| Source | Configuration | État |
|---|---|---|
| NASA FIRMS, EUMETSAT (MTG), LSA SAF | Voir [surveillance-satellitaire.md](surveillance-satellitaire.md) | Testés contre des serveurs simulés ; **non testés contre les services réels**. |
| ONM | `ONM_API_URL`, `ONM_API_TOKEN` | Aucune API publique documentée : adaptateur à écrire après convention. Import CSV disponible. |
| Courriel / SMS | `SMTP_URL`, `SMS_PROVIDER_*` | Canaux déclarés « non configurés » ; aucun envoi n'est simulé. |

## Premiers pas avec les cartes et les simulations (démonstration)
1. Page **Risque & IA** : « Calculer le FWI » → « Carte de danger » → « Entraîner la susceptibilité » → « Carte de risque ».
2. **Carte nationale** : cocher les couches *Danger*, *Susceptibilité* ou *Risque* ; cliquer sur la carte pour lire la valeur.
3. **Incendies › INC-DEMO-0001** : lancer une simulation (plusieurs modèles = comparaison). Choisir « Périmètre observé choisi… », sélectionner le 2e périmètre et cocher « Comparer aux périmètres observés ultérieurs » pour la validation rétrospective.
4. **Consignes** : rédiger un message à la population avec un compte, puis le valider avec un autre.

## Applications mobiles
Voir [mobile/README.md](../mobile/README.md) (dossier séparé, `npm install` propre à Expo).

## Sauvegarde et restauration

```bash
npm run db:backup                                  # backups/fire_dz_AAAAMMJJ-HHMMSS.dump
pg_restore -d fire_dz --clean backups/<fichier>.dump
```
Sauvegarder aussi le dossier `UPLOAD_DIR` (photos et médias) et `scientific/models/` (modèles exportés). En production : sauvegarde quotidienne planifiée (cron) + archivage WAL.

## Mise en production (points de vigilance)

1. `JWT_SECRET` aléatoire ≥ 32 caractères (vérifié au démarrage en production), `IP_HASH_SALT` aléatoire.
2. HTTPS obligatoire (reverse proxy Nginx), `CORS_ORIGIN` restreint.
3. Supprimer les comptes de démonstration.
4. Importer les limites officielles des wilayas et communes (sinon rattachement approximatif au chef-lieu le plus proche, signalé « approx. » dans l'interface).
5. Valider les numéros d'urgence affichés sur la page publique avec les autorités compétentes.
