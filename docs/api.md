# API REST

Base : `/api`. Format JSON. Authentification : `Authorization: Bearer <jeton>` (obtenu par `/auth/login`).
Erreurs : `{ "error": "message", "details": … }` avec codes 400 (validation), 401, 403 (permission), 404, 409 (conflit / transition interdite).
Pagination : `?page=1&pageSize=50` (max 500) → `{ items, total, page, pageSize }`.

## Public (sans authentification)

| Méthode | Route | Description |
|---|---|---|
| POST | `/public/reports` | Signalement citoyen (multipart ou JSON) : `lon, lat, location_method (gps\|carte), gps_accuracy_m?, smoke, flames, description?, observed_at?, contact_phone?, lang, photo?` (jpeg/png/webp ≤ 8 Mo) ; visée facultative : `bearing_deg` (0–359,9, 0 = nord), `bearing_method (boussole\|manuel)`, `compass_accuracy (bonne\|moyenne\|faible\|inconnue)`, `distance_class (moins_500m\|500m_2km\|2_5km\|5_10km\|plus_10km\|precise\|inconnue)`, `distance_m` (20–40 000, avec `precise`). Limité à 5 / 10 min / IP. Renvoie `{ reference, duplicate, position_estimee: {lon, lat, incertitude_m, methode: direction_distance\|triangulation, avec} \| null }` |
| GET | `/public/reports/:reference` | Statut public : `recu`, `verification`, `confirme`, `non_confirme`, `cloture` (libellés FR/AR) |
| GET | `/public/fires` | Incendies confirmés en cours, position arrondie à 0,01° |
| GET | `/public/wilayas` | Liste des 58 wilayas (chefs-lieux approximatifs) |
| GET | `/health` | État de l'API et de PostGIS |

## Authentification

| POST `/auth/login` | `{ email, password }` → `{ token, user, permissions }` (limité à 30 essais / 15 min) |
|---|---|
| GET `/auth/me` | Utilisateur courant et permissions |

## Alertes

| Méthode | Route | Permission | Description |
|---|---|---|---|
| GET | `/alerts` | alerts.read | Filtres : `status`, `open=true`, `wilaya`, `level`, `source`, `from`, `to`, `sort=priority\|recent` |
| GET | `/alerts/:id` | alerts.read | Dossier complet : observations (avec raison du rattachement), score détaillé, historique, missions, règles déclenchées, `allowedTransitions` |
| POST | `/alerts/:id/status` | alerts.update_status | `{ status, comment }` — machine à états ; commentaire obligatoire pour infirmer |
| POST | `/alerts/:id/assign` | alerts.assign | `{ userId }` |
| POST | `/alerts/:id/recompute` | alerts.update_status | Recalcul du score |
| GET | `/alerts/:id/verification-candidates` | missions.propose | Drones / vigies / caméras classés, avec faisabilité, raisons et avertissements |
| POST | `/alerts/:id/missions` | missions.propose | `{ resourceType, resourceId }` → mission « proposee » |
| POST | `/alerts/:id/fire` | fires.manage | Ouvre le dossier incendie (alerte « confirmee » uniquement) |

## Missions de vérification

| POST `/missions/:id/validate` | missions.validate | `{ decision: validee\|rejetee, comment?, confirmations: { authorisations, meteo, deconfliction } }` (confirmations obligatoires pour un drone) |
|---|---|---|
| POST `/missions/:id/start` | missions.record_result | Mission en cours ; drone « en_mission » ; alerte « en_verification » |
| POST `/missions/:id/result` | missions.record_result | `{ result: feu_confirme\|pas_de_feu\|indetermine, comment }` → met à jour l'alerte |
| POST `/missions/:id/cancel` | missions.propose | Annulation |
| GET `/missions` | alerts.read | Liste (filtre `status`) |

## Moyens de surveillance (`/resources`)

| Route | Description |
|---|---|
| GET `/stations` · POST `/stations` | Stations + dernière observation · création |
| PATCH `/stations/:id/status` | État de fonctionnement |
| POST `/stations/:id/move` · GET `/stations/:id/positions` | Déplacement d'une station mobile (historisé) |
| GET/POST `/stations/:id/observations` | Série (`?hours=48`) · saisie manuelle (contrôle qualité automatique) |
| POST `/stations/import-csv` | Import CSV météo (champ `file`), idempotent |
| GET/POST `/lookouts` | Postes de vigie |
| POST `/lookouts/:id/observations` | `{ smoke, flames, azimuth_deg, distance_km, visibility?, description?, observed_at? }` → observation corrélée |
| GET `/cameras` · POST `/cameras/:id/detections` | `{ detection_type, azimuth_deg, distance_km, confidence, method: operateur\|ia }` |
| GET `/drones` · PATCH `/drones/:id` | État, batterie, position, télépilote |
| POST `/observations` | Observation générique (agent forestier, drone, IA) |

## Satellite

| GET `/satellite?hours=48` | Détections récentes |
|---|---|
| POST `/satellite/import-firms-csv` | Fichier CSV au format FIRMS (champ `file`), idempotent ; rapport `{ recues, nouvelles, doublons, alertes, filtrees }` |

## Incendies

| GET `/fires` | Filtres `status`, `wilaya`, `year`, `historical`, `cause`, `vegetation` |
|---|---|
| GET `/fires/:id` | Dossier + `evolution` : surface totale, surface nouvellement brûlée (différence géométrique), vitesse d'expansion (ha/h), direction dominante, géométries |
| POST `/fires/:id/perimeters` | `{ observed_at, source, geometry (GeoJSON Polygon/MultiPolygon WGS84), is_final?, comment? }` — géométrie invalide corrigée (ST_MakeValid) et signalée |
| POST `/fires/:id/status` | `{ status: actif\|maitrise\|eteint }` (répercuté sur l'alerte) |

Import SHP / KML : convertir avec GDAL puis envoyer le GeoJSON :
```bash
ogr2ogr -f GeoJSON -t_srs EPSG:4326 perimetre.geojson perimetre.shp
ogr2ogr -f GeoJSON -t_srs EPSG:4326 perimetre.geojson perimetre.kml
```

## Couches cartographiques

`GET /layers/:name?bbox=minx,miny,maxx,maxy&from=&to=&wilaya=&all=true` → GeoJSON FeatureCollection.
Couches : `wilayas, communes, forests, stations, lookouts, lookout_coverage, cameras, drones, detections, reports, alerts, ignitions, perimeters, sensitive, restricted, water, missions`.

## Tableau de bord, administration, temps réel

| GET `/dashboard/summary?demo=false` | Indicateurs et séries (tous calculés depuis la base) |
|---|---|
| GET/POST/PATCH `/admin/users` | Comptes (users.manage) |
| GET `/admin/settings` · PUT `/admin/settings/:key` | Paramètres (settings.manage) ; somme des poids du score = 100 |
| GET/POST/PUT `/admin/rules` | Règles d'alerte |
| GET `/admin/audit?entity=&action=` | Journal (audit.read) |
| GET `/admin/jobs` | Cycles planifiés et état des connecteurs |
| GET `/admin/notifications` · POST `/admin/notifications/read` | Notifications de l'utilisateur |
| POST `/scheduler/run` | Exécution manuelle du cycle |
| POST `/demo/scenario` | Scénario multi-sources fictif (DEMO_MODE) |
| GET `/media/reports/:fichier` | Photo d'un signalement (personnel authentifié) |

**Socket.IO** (même origine, `auth: { token }`) — événements : `alert:upsert`, `fire:upsert`, `resource:update`, `notification`, `layers:refresh`.

## Base historique (`/history`)

| Méthode | Route | Description |
|---|---|---|
| POST | `/history/import` | Fichier `file` (.csv, .xlsx, .geojson, .kml, .zip Shapefile) + `dry_run` (true par défaut). Rapport : valides, doublons, erreurs, avertissements par ligne |
| GET | `/history/imports` | Historique des imports |
| GET | `/history/stats?group=annee\|mois\|wilaya\|cause\|vegetation\|classe_superficie` | Statistiques |
| PATCH | `/history/fires/:id` | Édition versionnée (history.edit) ; `comment` = motif |
| GET | `/history/fires/:id/history` | Versions avec valeurs avant/après |

## Danger, susceptibilité, risque (`/risk`)

| Méthode | Route | Description |
|---|---|---|
| GET | `/risk/fwi?day=` | FWI et composantes par station |
| POST | `/risk/fwi/compute` | `{ days }` – calcul chronologique (risk.manage) |
| POST | `/risk/danger/generate` | Carte de danger du dernier jour calculé |
| POST | `/risk/susceptibility/train` | `{ algorithms }` – entraînement, comparaison, carte du meilleur modèle (moteur Python) |
| GET | `/risk/models` · POST `/risk/models/:id/activate` | Modèles exportés ; activation (rechargement + nouvelle carte) |
| POST | `/risk/risk/generate` | Carte de risque (danger + susceptibilité active + enjeux) |
| GET | `/risk/maps?kind=` · `/risk/maps/latest` · `/risk/maps/:id` | Cartes (grille, valeurs, classes, métadonnées, limites) |
| GET | `/risk/maps/:id/zonal?level=wilaya\|massif\|commune` | Moyenne, maximum, classe, part ≥ élevé par zone |

## API machine (clé d'API, en-tête `X-API-Key`)

| Requête | Rôle |
|---|---|
| POST `/telemetry/drones/:code/positions` | Positions de drone (portée `drone_telemetry`) ; rattachées à la mission en cours ou à la trace libre |
| POST `/telemetry/stations/:code/observations` | Observations de station automatique (portée `station_observations`), contrôle qualité, idempotent |
| GET/POST/DELETE `/admin/api-keys` | Gestion des clés (`connectors.manage`) ; la clé n'est affichée qu'à la création |
| POST `/telemetry/drones/:code/upload` | Journal de vol (GPX, KML, CSV, DJI CSV) – utilisateur connecté |
| GET `/telemetry/drones/:code/track?hours=24` | Trajectoire récente |
| GET `/telemetry/fleet` | Poste de pilotage / simulateur : drones du territoire de la clé (`wilaya_codes`), contour, incendies actifs et périmètres, alertes ouvertes |
| GET `/telemetry/commands` | Ordres de mission **validés** du territoire : `action` = `reconnaissance_et_photographier` \| `orbiter_et_photographier` \| `interrompre_et_rentrer` ; `cible`, `zone`, `perimetre`, `parametres` |
| POST `/telemetry/missions/:id/execution` | Avancement : `{ statut: recue\|en_route\|sur_zone\|retour\|terminee_drone\|refusee, message?, simulated? }` ; `en_route` passe la mission « en cours » |

Une clé créée avec `wilaya_codes` n'accède qu'aux drones, stations et ordres de ces wilayas (403 ou 404 sinon). Voir [territoires-et-droits.md](territoires-et-droits.md).

## Prévisions météo et FWI prévu (`/previsions`, v0.11) – voir [previsions-meteo.md](previsions-meteo.md)

| Méthode | Chemin | Permission | Rôle |
|---|---|---|---|
| GET | `/previsions/etat` | resources.read | Réglages, sources, dernières réceptions, état d'Open-Meteo, cartes prévues en cours |
| GET | `/previsions/stations?wilaya=` | resources.read | Stations du territoire : prévision retenue à 12 h (ou ce qui manque) et FWI prévu par jour |
| GET | `/previsions/stations/:id` | resources.read | Toutes les prévisions reçues, FWI observé et chaîne du FWI prévu |
| PUT | `/previsions/stations/:id/jours` | forecasts.manage | Saisie : `{ jours: [{ jour, temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg?, gust_kmh?, precip_24h_mm }] }` (sa propre wilaya) |
| POST | `/previsions/import-csv` | forecasts.manage | Fichier CSV (champ `file`), sources `manuel` ou `onm` |
| POST | `/previsions/calculer` | forecasts.manage | Recalcule le FWI prévu et les cartes `danger_prevu` |
| PUT | `/previsions/reglages` | settings.manage | Priorité des sources, horizon, Open-Meteo, rayon pour la propagation |
| POST | `/previsions/open-meteo` | settings.manage | Récupération immédiate Open-Meteo |

API machine : `POST /telemetry/forecasts` (portée `station_forecasts`) – `{ source: "onm"|"api", issued_at, modele?, previsions: [{ station_code, valid_at, pas_h, temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg, gust_kmh, precip_mm }] }`.
`GET /risk/maps/latest` renvoie aussi les cartes `danger_prevu` du dernier calcul, une par échéance (`lead_days`).

## Information de la population (`/population`, `/public`)

| Requête | Rôle |
|---|---|
| GET `/population/bulletins` · POST `/population/bulletins/generate` | Bulletins de danger par wilaya (préparés depuis la carte FWI) |
| POST `/population/bulletins/:id/approve` · `/reject` | Validation (`notices.approve`) → messages et push aux wilayas de niveau ≥ seuil |
| GET/POST/PATCH `/population/assembly-points` | Points de rassemblement |
| POST `/population/orders/propose-zone` | Zone proposée depuis un feu, une alerte ou une simulation (+ tampon) |
| GET/POST `/population/orders` · PUT `/population/orders/:id` | Ordres (zone, itinéraires désignés, points) avec contrôles automatiques |
| POST `/population/orders/:id/submit` · `/approve` · `/reject` · `/lift` | Soumission, double validation, diffusion, levée (fin d'alerte) |
| GET `/public/danger?wilayas=15,6` | Niveaux du dernier bulletin VALIDÉ |
| GET `/public/safety?wilayas=15,6` | Ordres en vigueur (zones, itinéraires, points) et levés depuis moins de 24 h |
| GET `/public/guidance` | Conseils de sécurité FR/AR |
| POST `/public/locate` | `{lon, lat}` → commune et wilaya (ponctuel, non conservé) |

Couches : `safety_zones`, `safety_routes`, `assembly_points`. Événements Socket.IO : `safety:order`, `notice:public`.

## Satellites quasi temps réel (`/satellite-nrt`)

| Requête | Rôle |
|---|---|
| GET `/sources` | État de chaque source (opérationnelle, retard, erreur, identifiants manquants), cadence nominale, interrogation, dernier produit, latences sur 24 h, licence et attribution |
| GET `/latency?hours=24` | Médianes et p90 mesurés : acquisition → publication, réception, traitement, alerte, notification ; série horaire |
| GET `/products?source=&limit=` | Fichiers et granules reçus (statut, erreurs, délais, qualité) |
| GET `/detections?hours=&source=` | Détections, avec leurs décisions et leurs délais |
| GET `/credentials` · PUT/DELETE `/credentials/:provider` · POST `/credentials/:provider/test` | Gestion des identifiants (`connectors.manage`). Les secrets ne sont jamais renvoyés |
| PATCH `/sources/:name` | `{ enabled, poll_interval_s }` (FIRMS : 300 s au minimum) |
| POST `/sources/:name/poll` · `/sources/:name/availability` | Interrogation immédiate et contrôle de disponibilité |
| POST `/upload` | Import manuel d'un fichier MTG (`file`, `source`, `published_at` facultatif) |
| POST `/demo` | Scène FIR **synthétique** (mode démo), marquée « démo » |

Couches cartographiques : `detections` (source, décision, délais) et `detection_footprints` (emprises des pixels MTG).
Événements Socket.IO : `satellite:poll`, `satellite:detections`.

## Simulations (`/simulations`)

| Méthode | Route | Description |
|---|---|---|
| GET | `/simulations/models` | Moteurs intégrés (métadonnées, domaine de validité, limites) et non intégrés (raison), combustibles |
| GET | `/simulations/fires/:id/inputs` | Données qui seront utilisées (station, FFMC, massifs, périmètres) |
| POST | `/simulations/fires/:id/run` | `{ models[], horizons_min[], ensemble_members, start_from, perimeter_id?, backtest, weather{}, moisture{}, terrain?, fuel_override?, wind_adjustment_factor?, resolution_m }` |
| GET | `/simulations/fires/:id` · `/simulations/:id` | Liste ; détail avec périmètres SIMULÉS, résultats, hypothèses, métriques |
| GET | `/simulations/comparison/:cid` | IoU entre modèles, zones de convergence/divergence |
| POST | `/simulations/models/:id/validate` · GET `/simulations/validation` | Validation rétrospective sur tous les feux à ≥ 2 périmètres |

### Relances sur événement (v0.12) – voir [propagation-temps-reel.md](propagation-temps-reel.md)

| Méthode | Chemin | Permission | Rôle |
|---|---|---|---|
| GET | `/simulations/fires/:id/evenements` | fires.read | Journal des événements examinés (vent, périmètre) et réglages |
| PUT | `/simulations/reglages-auto` | settings.manage | `{ relance_evenement, ecart_direction_deg, ecart_vitesse_kmh, vent_calme_kmh, delai_min_minutes, rayon_station_km, recalage_automatique }` |

Le résumé d'entrée d'une simulation (`inputs_summary.vent`) conserve la série de vent utilisée (mesures, prévisions).

### Carte des combustibles (v0.13) – voir [carte-combustibles.md](carte-combustibles.md)

| Méthode | Chemin | Permission | Rôle |
|---|---|---|---|
| GET | `/combustibles` | fires.read | Réglages (source, correspondance classe → modèle, défaut), nomenclature, modèles disponibles |
| PUT | `/combustibles` | referentiels.manage | Modifie les réglages (la source doit contenir `{tuile}`) |
| POST | `/combustibles/apercu` | fires.read | `{ lon, lat, demi_cote_km, pas_m }` : lecture réelle de la source autour d'un point |

### Sauvegarde et réinitialisation (v0.14, permission `data.reset`) – voir [sauvegarde-reinitialisation.md](sauvegarde-reinitialisation.md)

| Méthode | Chemin | Rôle |
|---|---|---|
| GET | `/admin/donnees/sauvegardes` | Liste des sauvegardes (présence du fichier sur le serveur) |
| POST | `/admin/donnees/sauvegardes` | Sauvegarde manuelle |
| GET | `/admin/donnees/sauvegardes/:id/fichier` | Téléchargement (empreinte vérifiée) |
| POST | `/admin/donnees/reinitialisation/apercu` | `{ mode: "demo"\|"zero", moyens?, comptes_demo? }` – exécute puis annule, renvoie les comptages |
| POST | `/admin/donnees/reinitialisation/sauvegarde` | Sauvegarde préalable obligatoire |
| POST | `/admin/donnees/reinitialisation` | `{ …, sauvegarde_id, confirmation: "RÉINITIALISER", mot_de_passe }` |
| POST | `/admin/donnees/restauration` | Fichier (`file`) ou `sauvegarde_id`, `confirmation: "RESTAURER"`, `mot_de_passe` |

### Probabilité d'éclosion (v0.15, `/eclosion`) – voir [probabilite-eclosion.md](probabilite-eclosion.md)

| Méthode | Chemin | Permission | Rôle |
|---|---|---|---|
| GET | `/eclosion/facteurs` | alerts.read | Catalogue, grille, couches, réglages |
| POST / PUT / DELETE | `/eclosion/facteurs[/:id]` | risk.manage | Définir un facteur `{ code, nom, famille, source, calcul, params, derive_des_feux, … }` |
| POST | `/eclosion/facteurs/:id/calculer` (`?attendre=1`) · `/eclosion/facteurs/calculer-tout` | risk.manage | Calcul sur la grille |
| GET | `/eclosion/facteurs/:id/grille` | alerts.read | Valeurs calculées |
| POST / DELETE | `/eclosion/couches[/:id]` | risk.manage | Import d'une couche source (fichier) |
| GET · PUT | `/eclosion/calendrier` · `/eclosion/calendrier/agricole/:wilaya` | alerts.read · forecasts.manage (sa wilaya) | Calendrier agricole |
| POST / DELETE | `/eclosion/calendrier/feries[/:id]` | risk.manage | Jours fériés |
| PUT | `/eclosion/reglages` | settings.manage | Pas de grille, saison, témoins par départ, rayon de l'historique |
| POST | `/eclosion/modele/entrainer` | risk.manage | `{ facteurs?, comparer?, algorithms?, mois_saison?, temoins_par_feu?, annees? }` |
| GET · POST | `/eclosion/modeles` · `/eclosion/modeles/:id/activer` | alerts.read · risk.manage | Modèles ; activation (cartes J0–J+3) |
| GET · POST | `/eclosion/cartes` · `/eclosion/cartes/generer` | alerts.read · risk.manage | Cartes du jour ; carte pour une date choisie (rejeu) |

### Relief et données des wilayas (v0.16) – voir [relief-et-donnees-wilaya.md](relief-et-donnees-wilaya.md)

| Méthode | Chemin | Droits | Rôle |
|---|---|---|---|
| POST | `/referentiels/mnt` | `referentiels.manage` ou `referentiels.wilaya` | GeoTIFF : `kind` (mnt, pente, exposition), `unite` (pente), `wilaya_code` (imposé pour un compte de wilaya) ; l'emprise doit toucher la wilaya ; rangé en tuiles dans la base (v0.18) ; 413 si le quota `stockage_rasters` serait dépassé. `GET /referentiels` renvoie `stockage_rasters` (Mo utilisés, base entière, quota) |
| DELETE | `/referentiels/mnt/:id` | idem | rasters de sa wilaya seulement pour un compte de wilaya |
| POST | `/referentiels/import` | idem | compte de wilaya : massifs, enjeux, points d'eau, stations ; objets hors wilaya refusés ; « remplacer » limité à la wilaya |
| POST | `/eclosion/couches` | `risk.manage` ou `referentiels.wilaya` | `theme`, `wilaya_code`, `remplacer` ; réponse `objets`, `hors_wilaya`, `remplacees` |

| GET | `/eclosion/recalcul-wilaya` | `referentiels.wilaya` ou `risk.manage` | état du recalcul de la wilaya (v0.17) |
| POST | `/eclosion/recalcul-wilaya` | idem | `{ wilaya_code?, attendre? }` : facteurs (cellules de la wilaya), FWI, cartes ; 409 en cours, 429 trop tôt |

Source de facteur `{ "type": "theme", "theme": "routes" }` : toutes les couches de ce thème. Source relief : `variable` ∈ altitude, pente, exposition_nord, exposition_est.
`GET /prevention/overview` renvoie `pente` (disponibilité) et `ponderations.poids_pente`.

### Observations SYNOP (v0.19) – voir [observations-synop.md](observations-synop.md)

| Méthode | Chemin | Droits | Rôle |
|---|---|---|---|
| GET | `/synop/etat` | `resources.read` | réglages, connecteur, stations reliées (numéro OMM) et dernier message |
| PUT | `/synop/reglages` | `settings.manage` | `{ actif, url, intervalle_h, fenetre_h }` |
| POST | `/synop/recuperer` | `settings.manage` | récupération immédiate (Ogimet ou service compatible) |
| POST | `/synop/import` | `observations.create` ou `imports.run` | `{ texte, annee, mois }` : bulletin « AAXX … = » ou lignes Ogimet |
| PATCH | `/resources/stations/:id/omm` | `resources.manage` | `{ wmo_id }` (5 chiffres ou null) |
| POST | `/synop/stations/import` | `resources.manage` ou `referentiels.manage` | fichier NOAA `isd-history.csv` ou export WMO OSCAR/Surface ; `appliquer` (sinon aperçu), `mettre_a_jour`, `pays`, `actif_depuis` (AAAAMMJJ) |
| POST | `/resources/cameras` | `resources.manage` | création (v0.20) ; `stream_url` conservée, jamais renvoyée |
| PATCH | `/resources/lookouts/:id/status`, `/resources/cameras/:id/status` | `resources.manage` | `{ status }` ; compte de wilaya : sa wilaya seulement |

| GET | `/resources/localiser?lat=&lon=&nom=` | `resources.read` | wilaya du point et avertissements (signe de la longitude, inversion, nom évoquant une autre wilaya) (v0.21.1) |
| PUT | `/resources/{stations,lookouts,cameras,drones}/:id` | `resources.manage` (drones : `drones.manage`) | modification des attributs et des coordonnées (v0.21) ; audit avant / après |
| GET | `/satellite-nrt/detections` | `alerts.read` | `{ detections, hors_algerie: { nombre, distance_min_km, distance_mediane_km, a_moins_de_10_km, par_source } }` ; `hors_algerie=1` pour les inclure |

Création et modification des moyens (stations, postes de vigie, caméras) : un compte de wilaya ne travaille que dans sa wilaya ; un point hors du territoire national est refusé. Drones : permission `drones.manage`.

## Consignes et notifications (`/notices`)

| POST `/notices` | notices.create | `{ audience: public\|personnel, level, title, body, title_ar?, body_ar?, wilaya_code?, commune?, zone?, expires_at?, recommended_actions? }` – public ⇒ `attente_validation` |
|---|---|---|
| POST `/notices/:id/approve` · `/reject` · `/withdraw` | notices.approve / create | Validateur ≠ rédacteur |
| GET `/public/notices?wilaya=&lon=&lat=` | public | Consignes publiées en vigueur |
| GET `/public/vigilance` | public | Classes de danger par wilaya |

## Mobile (`/mobile`)

| POST `/mobile/push-tokens` | public (citoyen) ou authentifié | Enregistrement d'un jeton Expo/FCM |
|---|---|---|
| POST `/mobile/sync` | observations.create | `{ device_id, profile, items[{ client_uuid, type, created_at, payload }] }` → statut par élément : accepte / doublon / rejete / conflit |
| POST `/mobile/media` · GET `/mobile/media` · `/mobile/media/:id/file` | | Photos, vidéos, images thermiques géolocalisées |
| GET `/mobile/alerts?lon=&lat=&radius_km=` · `/mobile/missions` | | Alertes du secteur, missions de l'utilisateur |
| POST `/mobile/missions/:id/track` · GET | | Trajectoire GPX / CSV / JSON d'un drone |

Signalement citoyen hors connexion : `client_uuid` dans `POST /public/reports` → un renvoi renvoie la même référence.

Couches supplémentaires : `simulated` (dernière simulation par feu actif), `tracks` (trajectoires de drones).


## Prévention et suivi (v0.9) – voir [prevention-suivi.md](prevention-suivi.md)

| Méthode | Chemin | Permission | Description |
|---|---|---|---|
| GET | `/prevention/overview?kind=auto\|risque\|danger&min_class=3&wilaya=&foret=oui\|non` | alerts.read | Carte de référence, synthèse, classement des communes, méthode |
| GET | `/prevention/cells` (mêmes filtres) | alerts.read | Cellules prioritaires (GeoJSON) |
| GET | `/prevention/wilayas?kind=` | alerts.read | Statistiques par wilaya de la carte de référence |
| GET/POST | `/prevention/units` | resources.read / units.manage | Registre des moyens de lutte |
| PATCH/DELETE | `/prevention/units/:id` | units.manage | Modification (statut disponible / indisponible), suppression (refusée si engagé) |
| GET/POST | `/prevention/plans` | resources.read / deployment.propose | Plans ; POST calcule et enregistre une proposition (`kind, min_class, wilaya, foret, delai_cible_min, deplacement_max_km, verification`) |
| GET | `/prevention/plans/:id` | resources.read | Plan et éléments (trajets, zones, détails) |
| POST | `/prevention/plans/:id/validate` \| `/reject` (motif requis) \| `/close` | deployment.validate | Décision ; validation = prépositionnement des moyens ; clôture = retour aux bases |
| GET | `/suivi/fires` | fires.read | Incendies actifs ou maîtrisés (synthèse) |
| GET | `/suivi/fires/:id` | fires.read | Tableau de situation (aléa, propagation, enjeux, eau, moyens, consignes, missions) |
| GET | `/suivi/fires/:id/geo` | fires.read | Géométries de la situation (GeoJSON) |
| POST | `/suivi/fires/:id/engagements` | fires.manage | Engager un moyen (`unit_id, mission?`) |
| POST | `/suivi/engagements/:id/release` | fires.manage | Désengager (retour « disponible » à la base) |
| GET | `/suivi/fires/:id/drone-candidates?duree_min=` | fires.read | Drones du territoire aptes au suivi (portée, autonomie, caméra thermique, espace aérien) |
| POST | `/suivi/fires/:id/drone-mission` | missions.propose | Propose un suivi par drone (`drone_id, duree_min, rayon_m, altitude_m ≤ 120, intervalle_photo_s, note?`) ; à valider par `/missions/:id/validate` |
| POST | `/missions/:id/close` | missions.record_result | Clôt une mission de suivi ; l'ordre devient « interrompre et rentrer » |

Couches cartographiques ajoutées : `units`, `deployment_zones`.
