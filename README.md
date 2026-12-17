# Plateforme nationale de surveillance des incendies de forêt – Algérie

Application web de détection, de qualification des alertes, de vérification et de suivi des incendies de forêt.
Elle est conçue pour accueillir progressivement les cartes de risque par IA et les moteurs de propagation.

> **Hébergement Render depuis GitHub : voir [docs/deploiement-render.md](docs/deploiement-render.md) et `render.yaml`.**

> **Version 0.24 – après un vol de vérification, le télépilote rend un constat et c'est la wilaya (responsable de wilaya ou centre) qui confirme ou infirme l'alerte, en voyant le flux et les photos du drone dans le dossier de l'alerte ou dans l'application Responsables ; photos conservées dans la base malgré les redémarrages du serveur ([docs/ordres-mission-drone.md](docs/ordres-mission-drone.md)).** v0.23 – ordres de mission drone : la wilaya demande une reconnaissance de zone, une vérification d'alerte ou un suivi d'incendie au responsable des drones, qui affecte un drone et un télépilote (ou refuse avec un motif) ; nouveau rôle de télépilote, qui décide du décollage et saisit le résultat dans l'application Drones ; un départ de feu repéré crée une alerte à vérifier ; icône propre à chaque application Android ([docs/ordres-mission-drone.md](docs/ordres-mission-drone.md)).** v0.22 – interface entièrement en arabe : tous les textes de l'interface, les messages du serveur et du moteur scientifique, les statuts et codes, les noms arabes officiels des 58 wilayas, les graphiques, dates et boîtes de dialogue ; contrôle `npm run i18n:check` qui signale tout texte non traduit ; traduction à faire relire par des agents arabophones ([docs/traduction-arabe.md](docs/traduction-arabe.md)).** v0.21 – modification des attributs de tous les moyens (stations, postes de vigie, caméras, drones, moyens de lutte), dans les limites du territoire ; détections satellitaires hors d'Algérie masquées par défaut, avec leur distance à la frontière ([docs/roles-et-moyens.md](docs/roles-et-moyens.md)).** v0.20 – rôles revus (menu limité aux rubriques autorisées, drones séparés des autres moyens, ajout et modification des moyens limités à sa wilaya), ajout des postes de vigie et des caméras, import des stations synoptiques ONM depuis la liste officielle NOAA ou WMO OSCAR/Surface ([docs/roles-et-moyens.md](docs/roles-et-moyens.md)).** v0.19 – observations des stations synoptiques (messages SYNOP du réseau OMM, ex. ONM 60520 Sidi Bel Abbès) : décodage, récupération Ogimet ou import de bulletin, pluie 24 h sans double compte, FWI observé ([docs/observations-synop.md](docs/observations-synop.md)).** v0.18 – rasters de relief rangés DANS la base (PostGIS raster, tuiles compactes) : plus rien ne dépend du disque du serveur (Render) ni d'un fichier partagé avec le moteur ; quota et place occupée affichés ; pente et exposition facultatives (recalculées depuis le MNT) ([docs/relief-et-donnees-wilaya.md](docs/relief-et-donnees-wilaya.md)).** v0.17 – « Recalculer ma wilaya » : après un import, le responsable de wilaya relance les facteurs sur les cellules de sa wilaya (fusionnés dans la grille nationale), le FWI et les cartes de danger et d'éclosion ; une donnée de wilaya ne bloque plus la carte nationale ([docs/relief-et-donnees-wilaya.md](docs/relief-et-donnees-wilaya.md#recalculer-ma-wilaya-v017)).** v0.16 – relief fourni par les wilayas (MNT, pente, exposition importés, aucun téléchargement) : pente et exposition PAR CELLULE dans la propagation, facteurs altitude / pente / exposition d'éclosion calculés wilaya par wilaya, pente dans l'indice de priorisation de la prévention ; chaque responsable de wilaya fournit les données de son territoire (référentiels, rasters, couches de facteurs par thème) ([docs/relief-et-donnees-wilaya.md](docs/relief-et-donnees-wilaya.md)).** v0.15 – probabilité JOURNALIÈRE d'éclosion calibrée (cas-témoins, validation temporelle et spatiale), catalogue OUVERT de facteurs (couches importées, occupation du sol, relief, météo du jour, calendrier agricole et jours fériés, historique), diagnostics (permutation, avec/sans, redondances, fuites), cartes J0–J+3 ([docs/probabilite-eclosion.md](docs/probabilite-eclosion.md)).** v0.14 – sauvegarde complète téléchargeable, réinitialisation (retirer la démonstration ou repartir de zéro) avec aperçu, sauvegarde préalable et double confirmation, restauration ([docs/sauvegarde-reinitialisation.md](docs/sauvegarde-reinitialisation.md)).** v0.13 – carte des combustibles déduite de l'occupation du sol (ESA WorldCover 10 m, CC BY 4.0) avec correspondance modifiable ; les massifs de l'inventaire restent prioritaires ([docs/carte-combustibles.md](docs/carte-combustibles.md)).** v0.12 – propagation et temps réel : vent MESURÉ puis prévu dans les simulations, relance immédiate sur changement de vent ou nouveau périmètre, modèle calé automatiquement, journal des relances ([docs/propagation-temps-reel.md](docs/propagation-temps-reel.md)).** v0.11 – prévisions météo par station (saisie par wilaya, envoi ONM par clé d'API, Open-Meteo) : FWI PRÉVU J+1 à J+3 chaîné sur le FWI observé, cartes de danger prévues, vent prévu horaire dans le modèle de propagation ([docs/previsions-meteo.md](docs/previsions-meteo.md)).** v0.10 – compétence territoriale : chaque compte ne voit que sa wilaya et ses wilayas voisines (ou le pays pour les profils nationaux), filtrage par le serveur ; rubriques affichées selon le profil ; clés d'API territoriales ; le simulateur de drones affiche la flotte de la wilaya et exécute en simulation les ordres validés (vérification d'alerte, suivi d'incendie) ([docs/territoires-et-droits.md](docs/territoires-et-droits.md)).** v0.9 – trois volets opérationnels : Prévention (zones prioritaires, délais d'intervention, prépositionnement des moyens de lutte et de vérification, registre des moyens), Alerte, Suivi des incendies en cours (aléa, propagation, enjeux menacés, moyens engagés) ([docs/prevention-suivi.md](docs/prevention-suivi.md)).** v0.8 : signalement citoyen avec boussole : direction du feu, distance estimée, position estimée et triangulation entre témoins, flèche sur la carte ([docs/information-population.md](docs/information-population.md#signalement-avec-direction-et-distance)).** v0.7 : caméra des drones (photos à la demande, flux vidéo) et simulateur de drones (`simulateur-drones/`). v0.6 : imports IFN (mise à jour par code), espace aérien et stations ; clés d'API ; position et trajectoire des drones en temps réel (passerelle MAVLink) et journaux de vol ([docs/guide-donnees.md](docs/guide-donnees.md)).** v0.5 : application citoyenne : bulletin de danger par wilaya (validé), consignes d'évacuation / confinement avec itinéraires désignés et points de rassemblement, « Suis-je concerné ? » calculé sur le téléphone ([docs/information-population.md](docs/information-population.md)).** v0.4 : communes et limites réelles (OpenStreetMap), recherche par nom, import des référentiels (massifs, enjeux), champ de vision des vigies sur MNT, diagnostic des moteurs scientifiques.** v0.3 : surveillance satellitaire quasi temps réel MTG-FCI / VIIRS / MODIS ([docs/surveillance-satellitaire.md](docs/surveillance-satellitaire.md)). Les 8 étapes et les applications mobiles sont développées. Ce qui n'a pas pu être fait ou vérifié est listé honnêtement dans [docs/architecture.md](docs/architecture.md#7-état-davancement-honnête).
> Le tableau d'avancement détaillé et honnête se trouve dans [docs/architecture.md](docs/architecture.md#7-état-davancement-honnête).

## Démarrage rapide

```bash
cp .env.example .env
npm install
npm run db:setup      # PostgreSQL 16 + PostGIS requis (voir docs/installation.md)
npm run science:setup # Python 3.11+ : moteur scientifique (IA, simulations)
npm run dev           # API, interface web et moteur scientifique
```

- Centre de surveillance : http://localhost:5173 (comptes de démo, mot de passe `Demo!2026`, ex. `operateur@demo.dz`)
- Signalement public (FR/AR, mobile) : http://localhost:5173/signaler

## Ce qui fonctionne

- **Carte nationale OpenLayers** : 17 couches dynamiques issues de PostGIS, fonds OSM / relief / imagerie / aucun, filtres par wilaya et par période, recherche (wilaya ou « lat, lon »), identification des objets, mesure de distances et de surfaces géodésiques, légendes. Les couches non encore développées (risque, combustibles, périmètres simulés) sont affichées **désactivées**.
- **Moteur d'alertes** : toute source (satellite, vigie, caméra, drone, agent, citoyen, IA) produit une observation. Les observations proches dans l'espace et le temps sont fusionnées en **une seule alerte**. La position est consolidée selon la précision de chaque source. Le score de priorité est **explicable** et configurable, et les règles SI/ALORS sont paramétrables et tracées. Une anomalie isolée n'est jamais transformée automatiquement en incendie.
- **Vérification** : proposition automatique des drones, vigies et caméras pertinents (portée, autonomie, batterie, caméra thermique, vent mesuré, zones aériennes réglementées). La validation humaine est obligatoire, avec trois confirmations pour un drone. **Aucune commande de vol n'est émise.**
- **Surveillance** : stations météo fixes, locales et mobiles (déplacement historisé), saisie manuelle et import CSV avec contrôle qualité, vigies (position du feu calculée par azimut et distance), caméras (champ de vision), drones, détections FIRMS (import CSV, connecteur API prêt mais à activer avec une clé). Les torchères du Sahara sont filtrées.
- **Signalement public** FR/AR (RTL) : GPS ou point sur la carte, photo, suivi par référence. Protections : limitation de débit, pot de miel, doublons, score de confiance. Les données personnelles ne sont jamais exposées.
- **Incendies** : dossier ouvert à partir d'une alerte confirmée, périmètres observés en GeoJSON, surface totale, **surface nouvellement brûlée** (différence géométrique), vitesse d'expansion, direction dominante.
- **Tableau de bord** : indicateurs et graphiques calculés en direct depuis la base, mis à jour en temps réel (Socket.IO).
- **Notifications** dans l'application avec signal sonore ; journal d'audit de toutes les décisions ; 8 rôles et 17 permissions.
- **Cycle planifié de 15 min** idempotent, avec reprise après interruption et supervision des connecteurs.
- **Satellites en quasi temps réel** : MTG FCI FIR (Data Store EUMETSAT), MTG FRP-Pixel (LSA SAF), VIIRS/MODIS (FIRMS) ; filtrage forestier, alertes, délais réels mesurés (acquisition → publication → réception → alerte).
- **Base historique** : import CSV / Excel / GeoJSON / KML / Shapefile avec contrôle à blanc, doublons, cohérence ; édition versionnée ; statistiques.
- **Danger, susceptibilité, risque** : FWI canadien (vérifié sur l'exemple de référence), cartes nationales ; susceptibilité par Random Forest / XGBoost / LightGBM / régression logistique, validations spatiale et temporelle sans fuite, SHAP, export et rechargement ; statistiques par wilaya, commune et massif.
- **Propagation multimodèle** : Rothermel + temps de parcours minimal (vérifié contre Anderson 1982), ellipse de Huygens, hybride calibré sur les observations, émulateur IA ; ensembles, enveloppes, incertitude, comparaison (IoU, Dice, Brier…), validation rétrospective ; toutes les hypothèses explicitées.
- **Consignes à la population** avec double validation ; notifications push (Expo/FCM) et repli par interrogation.
- **5 applications Android** (Expo) à partir d'une base de code : citoyen, agents, vigies, drones, responsables ; hors connexion avec synchronisation idempotente.
- **76 tests automatisés** : 51 Node (unitaires + intégration PostGIS) et 25 Python.

## Documentation

| Document | Contenu |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Choix techniques et conséquences, moteur d'alertes, sécurité, état d'avancement |
| [docs/installation.md](docs/installation.md) | PostgreSQL/PostGIS, commandes, comptes, connecteurs, sauvegarde, production |
| [docs/api.md](docs/api.md) | Référence de l'API REST et des événements temps réel |
| [docs/database.md](docs/database.md) | Schéma, traçabilité, données de démonstration |
| [docs/modeles-scientifiques.md](docs/modeles-scientifiques.md) | FWI, ML, propagation : méthodes, vérifications, limites |
| [mobile/README.md](mobile/README.md) | Applications Android : profils, hors connexion, compilation APK/AAB |

## Structure

```
fire-management-algeria/
├── shared/         types, rôles/permissions, géodésie (partagés web + futures apps mobiles)
├── backend/        API Express + Socket.IO, moteur d'alertes, planificateur, tests
├── frontend/       React + Vite + OpenLayers + Tailwind + Recharts
├── database/       migrations SQL et référentiels (58 wilayas, paramètres, règles)
├── data/           fichiers d'exemple (CSV météo, CSV FIRMS, GeoJSON)
├── scientific/     moteur Python : propagation (4 modèles), susceptibilité ML, service FastAPI
├── mobile/         applications Android Expo (5 profils)
├── scripts/        sauvegarde
└── docs/
```

## Données

Les données de démonstration sont **fictives**, marquées `is_demo` et étiquetées « démo » dans l'interface. Cela concerne les massifs, les stations, les incendies historiques et la météo synthétique.
Aucune connexion à l'ONM, à la DGF ou à FIRMS n'est simulée : ces connecteurs s'activent avec de vrais identifiants.
