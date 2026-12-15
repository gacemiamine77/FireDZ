# Architecture technique

## 1. Vue d'ensemble

```
                ┌──────────────────────────────── Sources ────────────────────────────────┐
                │ FIRMS (VIIRS/MODIS) · ONM · stations IoT · vigies · caméras · drones ·   │
                │ agents forestiers · citoyens (web, puis applications Android)            │
                └───────────────┬─────────────────────────────────────────────────────────┘
                                │ adaptateurs interchangeables (integrations/)
┌──────────────┐  REST + JWT   ┌▼───────────────────────────────────────────┐HTTP┌─────────────────────┐
│ Frontend     │◄─────────────►│ Backend Node.js / Express / TypeScript     │◄──►│ Moteur scientifique │
│ React + Vite │  Socket.IO    │  • alertes (corrélation, score, règles)    │    │ Python / FastAPI    │
│ OpenLayers   │◄──────────────│  • missions • incendies • base historique  │    │ • 4 moteurs de      │
│ Tailwind     │               │  • FWI, cartes de danger / risque          │    │   propagation       │
│ Recharts     │               │  • simulations • consignes (2 validations) │    │ • susceptibilité ML │
└──────────────┘               │  • API mobile (synchro hors connexion)     │    │   (RF/XGB/LGBM/LR,  │
┌──────────────┐  REST + JWT   │  • planificateur 15 min • audit            │    │   SHAP)             │
│ 5 applis     │◄─────────────►└──────────────────┬─────────────────────────┘    └─────────────────────┘
│ Android Expo │  push Expo/FCM                   │
       ▲                                          │ SQL (pg)
       │ /signaler (public, FR/AR)    ┌───────────▼───────────┐      ┌───────────────────────┐
       └──────────────────────────────│ PostgreSQL 16 + PostGIS│◄────►│ GeoServer (ultérieur) │
                                      │ géométries EPSG:4326   │      │ rasters, tuiles WMS   │
                                      └────────────────────────┘      └───────────────────────┘
```

Monorepo npm à **workspaces** : `shared/` (types, rôles, permissions, géodésie), `backend/`, `frontend/`.
Les futures applications Android (`mobile/`, React Native + Expo) consommeront le même paquet `shared/`
et la même API.

## 2. Choix structurants et conséquences

| Décision | Raison | Conséquence |
|---|---|---|
| **Express** plutôt que NestJS | Démarrage simple, peu de magie, modules explicites (`modules/*.routes.ts`) | Pas d'injection de dépendances automatique ; la discipline modulaire repose sur la structure des dossiers. Migration vers NestJS possible module par module. |
| **SQL explicite (pg) sans ORM** | Les traitements sont fortement géospatiaux (ST_DWithin, ST_Difference, geography) ; un ORM les masquerait | Requêtes lisibles et optimisables ; migrations en SQL pur (`database/migrations`). |
| **Toutes les géométries en EPSG:4326**, calculs métriques en `geography` | Couverture nationale (2,4 M km²) : une projection unique serait déformante | Distances et surfaces géodésiques exactes ; index GiST sur chaque géométrie. |
| **Alerte = événement consolidé ; observation = signal brut** | Exigence « ne pas créer quatre incendies pour un seul feu » | Chaque source produit une *observation* ; le moteur la rattache à une alerte existante ou en crée une. Traçabilité de la raison du rattachement (distance, écart temporel). |
| **Score explicable par composantes pondérées** | Exigence d'explicabilité et de paramétrage | 6 composantes 0..1 × poids (somme 100) + bonus de règles. Ce n'est **pas** une probabilité calibrée ; c'est affiché dans l'interface. |
| **Fiabilité historique bayésienne par source** | Apprendre des décisions humaines sans sur-réagir aux premiers cas | `(confirmées + a_priori × k) / (décidées + k)` ; les données de démonstration sont exclues. |
| **Verrou consultatif transactionnel pour la corrélation** | Deux observations simultanées ne doivent pas créer deux alertes jumelles | Sérialise l'ingestion (quelques ms par observation) : largement suffisant pour le volume national ; partitionnable par zone si nécessaire. |
| **Périmètres observés et simulés dans des tables séparées** | Ne jamais confondre réel et prévision | `fire_perimeters` ne contient que de l'observé ; la simulation (étape 6) aura sa propre table et sa propre couche. |
| **Idempotence par clés naturelles** | Reprise après interruption sans doublons | `UNIQUE(source, external_id)` (satellite), `UNIQUE(station_id, observed_at)` (météo), `idempotency_key` (observations), `UNIQUE(job_name, slot_key)` (cycles). |
| **Connecteurs désactivés sans identifiants** | Ne jamais simuler une connexion ONM/DGF/FIRMS inexistante | Le cycle marque le connecteur « non configuré » ; l'import manuel (CSV FIRMS, CSV météo) reste disponible. |
| **Validation humaine obligatoire des missions drone** | Sécurité aérienne, réglementation | Trois confirmations explicites (autorisations, météo, déconfliction) ; la plateforme n'émet **aucune** commande de vol. |
| **JWT en sessionStorage** | Simplicité, pas de cookie tiers | Session fermée avec l'onglet ; en production, prévoir HTTPS obligatoire et rotation du secret. |
| **Moteur scientifique Python séparé, sans état, appelé en HTTP** | Écosystème scientifique (NumPy, SciPy, scikit-learn, XGBoost, Shapely) ; isolation des calculs lourds | Le backend reste l'unique point d'accès à la base : il prépare les entrées, Python calcule, le backend enregistre et trace. Si Python est arrêté, la plateforme reste utilisable (alertes, FWI, cartes de danger) et l'indique. |
| **FWI calculé en TypeScript** | Indicateur opérationnel quotidien, indépendant du service Python | Les cartes de danger sont toujours produites, même en mode dégradé. |
| **Grille nationale commune (0,05°) en JSON partagé** | Combiner danger, susceptibilité et risque cellule à cellule, côté Node et côté Python | Rendu raster côté navigateur (pas de serveur de tuiles nécessaire). Masque côtier approximatif tant que les limites officielles ne sont pas importées. |
| **Périmètres simulés dans `simulated_perimeters`** | Ne jamais confondre prévision et observation | Couche, couleur et mention « SIMULÉ » distinctes partout ; test automatisé vérifiant qu'aucune simulation n'écrit dans `fire_perimeters`. |
| **Hypothèses explicites dans chaque simulation** | Exigence « ne pas remplacer silencieusement » | Toute valeur estimée est listée avec son origine ; un paramètre obligatoire absent bloque le calcul (HTTP 422). |
| **Consignes publiques : double validation** | Les alertes à la population relèvent des autorités habilitées | Rédacteur ≠ validateur, vérifié côté serveur ; responsable de wilaya limité à sa wilaya. |
| **Une base de code mobile, cinq applications** | Éviter la duplication (exigence 23.10) | `APP_PROFILE` choisit le nom, le paquet Android, la couleur et les écrans ; types et validation partagés avec le serveur. |

## 3. Moteur d'alertes

1. **Ingestion** (`alerts/engine.ts › ingestObservation`) — toute source fournit : type, position, incertitude (m), confiance (0..1), horodatage d'observation (le serveur ajoute la date de réception).
   - Vigie / caméra : position calculée par azimut + distance depuis le poste (`destinationPoint`), incertitude = erreur angulaire ±3° et ±25 % sur la distance.
   - Citoyen : la position GPS est celle de l'**observateur** → incertitude ≥ 2 km ; un point posé sur la carte → 800 m.
   - Satellite : incertitude ≈ 0,71 × taille du pixel (375 m VIIRS, 1 km MODIS, corrigée du scan/track).
2. **Corrélation** — recherche de l'alerte ouverte la plus proche dans un rayon `base_radius_m + incertitude` (plafonné) et une fenêtre temporelle `time_window_min`. Un incendie actif a un rayon d'accroche dédié et pas de limite temporelle.
3. **Consolidation** — position = moyenne pondérée par 1/σ², σ résultant = 1/√Σ(1/σ²).
4. **Score** — fiabilité combinée des sources (une contribution par type, pour que la répétition d'une même source ne gonfle pas le score), nombre de sources indépendantes, précision, persistance, proximité forestière, enjeux exposés.
5. **Règles** — conditions JSON (`source_groups`, `within_minutes`, `in_forest`, `min_distinct_sources`), actions (`priority_boost`, `notify_level`, `request_verification`). Chaque déclenchement est enregistré une fois par alerte (`alert_rule_hits`).
6. **Statut** — passage automatique `nouvelle → attente_verification` au-delà du seuil ; **toute** autre transition est humaine et contrôlée par la machine à états (`shared/src/domain.ts › ALERT_TRANSITIONS`). Une alerte ne devient incendie actif que via l'ouverture explicite d'un dossier après confirmation.

### Filtre satellitaire
Au sud de 34° N, les anomalies thermiques éloignées des massifs (torchères des champs gaziers et pétroliers) sont enregistrées mais ne génèrent pas d'alerte. Seuils dans `app_settings.satellite_filter`.

## 4. Cycle planifié (15 min)

`scheduler/cycle.ts` — vérifié chaque minute, exécuté une fois par créneau grâce à `job_runs(job_name, slot_key)` (sûr même avec plusieurs instances). Étapes isolées : météo démo (si DEMO_MODE), connecteur ONM, passage des stations hors ligne, recalcul des alertes ouvertes, simulations (étape 6, marquée « non intégrée »), diffusion temps réel. Au démarrage, les cycles restés « running » depuis plus de 30 min sont marqués en échec.

### Surveillance satellitaire quasi temps réel (v0.3)

`satellite/poller.ts` interroge en continu, hors du cycle de 15 min, le Data Store EUMETSAT (MTG FIR), le serveur LSA SAF
(MTG FRP-Pixel) et NASA FIRMS (VIIRS, MODIS). Les délais mesurés y sont distingués de la fréquence d'acquisition.
Voir [surveillance-satellitaire.md](surveillance-satellitaire.md).

## 5. Sécurité et données personnelles

- 8 rôles, 17 permissions (`shared/src/permissions.ts`), vérifiées côté serveur sur chaque route.
- Responsable de wilaya : alertes filtrées sur sa wilaya.
- Signalements publics : IP jamais stockée en clair (empreinte SHA-256 salée), téléphone visible uniquement par les rôles `reports.read_personal`, photos servies uniquement aux personnels authentifiés, position arrondie (~1 km) dans l'API publique des incendies.
- Anti-abus : limitation de débit (5 signalements / 10 min / IP), champ pot de miel, détection de doublons (< 30 min, < 1 km), score de confiance pénalisant la répétition.
- Journal d'audit (`audit_log`) de toutes les actions sensibles, avec valeurs avant/après pour les paramètres et règles.
- Les URL de flux caméra ne sont jamais renvoyées par les listes.

## 6. Évolutivité prévue

| Besoin | Préparation |
|---|---|
| Rasters nationaux (risque, combustibles, MNT) | GeoServer + stockage COG ; l'API couches est déjà séparée (`/api/layers/:name`) |
| Moteur scientifique Python | Service FastAPI sans état ; plusieurs instances possibles derrière un répartiteur ; file de tâches à prévoir pour les ensembles très lourds |
| Charge | Pool PostgreSQL, index GiST, pagination, filtres spatiaux (`bbox`) ; Socket.IO adaptable à Redis pour plusieurs instances |
| Mobile | Paquet `shared/` réutilisable tel quel, API REST + JWT déjà conforme |

## 7. État d'avancement (honnête)

| Étape | État |
|---|---|
| 1. Socle | **Livré et testé** |
| 2. Surveillance | **Livré** : stations (dont mobiles), vigies, caméras, drones, signalements, import CSV, contrôle qualité. Non fait : flux vidéo RTSP/ONVIF, vision artificielle, visibilité des vigies tenant compte du relief (MNT) |
| 3. Alertes | **Livré et testé** : corrélation, score explicable, règles, missions, notifications (courriel/SMS : adaptateurs non configurés) |
| 4. Historique | **Livré et testé** : import CSV / Excel / GeoJSON / KML / Shapefile, contrôle à blanc, doublons, cohérence, édition versionnée, statistiques. Non fait : connecteur DGF (format réel inconnu) |
| 5. IA risque | **Livré et testé** : FWI, danger, susceptibilité (4 algorithmes, validations spatiale et temporelle, SHAP, export/rechargement), risque, statistiques par wilaya/commune/massif. **Limite** : 30 variables du cahier des charges indisponibles (MNT, indices satellitaires, routes, population) |
| 6. Propagation | **Livré et testé** : 4 moteurs (physique, semi-empirique, hybride calibré, émulateur IA), ensembles, enveloppes, comparaison, validation rétrospective. Non intégrés : FARSITE, FlamMap, Level Set, WRF-SFIRE, U-Net, ConvLSTM, GNN |
| 7. Automatisation | **Livré** : cycle de 15 min (FWI, danger, risque, simulations automatiques des feux actifs, alerte si enjeux menacés), consignes publiques à double validation, push Expo (à configurer) avec repli par interrogation |
| Satellites temps quasi réel (v0.3) | **Livré, testé contre des serveurs simulés et des fichiers synthétiques** : EUMETSAT Data Store (MTG FIR), LSA SAF (MTG FRP-Pixel), FIRMS (VIIRS SNPP/NOAA-20/NOAA-21, MODIS) ; latences mesurées ; identifiants chiffrés. **Non testé contre les services réels** (réseau et identifiants indisponibles) ; chemin et variables du FRP-Pixel MTG non vérifiés sur un fichier réel |
| Référentiels et relief (v0.4) | **Livré et testé** : 1 540 communes, limites de 40 wilayas et frontière (OpenStreetMap via geoBoundaries, non officielles) ; recherche par nom (communes, wilayas, massifs, enjeux, vigies) ; import contrôlé des données réelles (massifs, enjeux, points d'eau, limites officielles) ; MNT GeoTIFF et champ de vision des vigies (lignes de visée, courbure et réfraction). **Non fourni** : contours forestiers réels, enjeux réels, MNT (sources non accessibles depuis l'environnement de développement) |
| Diagnostic des moteurs (v0.4) | `npm run science:check` et Administration → Moteurs scientifiques : exécution réelle des 4 moteurs de propagation et rechargement des modèles de risque |
| Information de la population (v0.5) | **Livré et testé (API)** : bulletins de danger par wilaya validés avant diffusion ; ordres se préparer / évacuer / se confiner / fin d'alerte avec zone, itinéraires désignés, points de rassemblement, contrôles automatiques et double validation ; application citoyenne (danger, consignes, « Suis-je concerné ? » calculé sur le téléphone, navigation sur l'itinéraire officiel, wilayas suivies). Application compilée (bundle Android) mais **non exécutée sur téléphone** ici ; push non testé de bout en bout. Voir [information-population.md](information-population.md) |
| Données et télémétrie (v0.6) | **Livré et testé** : imports espace aérien, catalogue des stations, mise à jour IFN par code (modèle de combustible utilisé par les simulations) ; clés d'API machine ; télémétrie des drones en temps réel et journaux de vol (GPX, KML, CSV, DJI) ; observations poussées par les stations. Passerelle MAVLink testée sur flux simulé, **pas sur un drone réel**. Voir [guide-donnees.md](guide-donnees.md) |
| Images drones et simulateur (v0.7) | **Livré et testé** : demandes de photo (visible/thermique), réception des photos, flux vidéo par images successives, marquage « SIMULÉ » ; simulateur de drones autonome (`simulateur-drones/`, Node sans dépendance). Pas de vraie vidéo RTSP/WebRTC |
| 8. Validation | 124 tests Node (unitaires et intégration PostGIS) et 37 tests Python. Non fait : tests de charge, revue de sécurité externe |
| Mobile | **Code livré** (5 profils, hors connexion, synchronisation, notifications) ; types vérifiés et bundle Android assemblé. **Pas d'APK produit ni de test sur appareil réel** (voir mobile/README.md) |

Détails scientifiques et limites : [modeles-scientifiques.md](modeles-scientifiques.md).
