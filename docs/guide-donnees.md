# Guide : où ajouter et brancher les données (v0.7)

## 1. Couches de référence : quel onglet ?

Toutes ces couches s'importent dans **Administration → Référentiels et relief → « Importer des données réelles »**.
Formats acceptés : GeoJSON, KML, Shapefile zippé (.shp, .dbf, **.prj**), CSV avec colonnes latitude/longitude.

| Couche | Choix « Couche » | Champs reconnus automatiquement | Mode conseillé |
|---|---|---|---|
| Points d'eau | Points d'eau | nom, type, capacité (m³) | « Remplacer les données de démonstration » la 1ʳᵉ fois, puis « Ajouter » |
| Infrastructures et enjeux | Infrastructures et enjeux exposés | nom, catégorie (type, nature…) ; points, lignes ou polygones | idem |
| Espace aérien réglementé | Espace aérien réglementé | nom, motif, plafond (m), plancher (m), référence (AIP) | idem |
| Stations météo (catalogue) | Stations météo – catalogue | code, nom, organisme, type (synop/ONM, locale, mobile), altitude | « Mettre à jour par code » |
| Massifs / peuplements IFN | Massifs forestiers | voir § 2 | « Mettre à jour par code » |
| Communes, wilayas (officielles) | Limites communales / des wilayas | nom, code (1 à 58 pour les wilayas) | « Ajouter » |
| Relief (MNT) | formulaire « Relief (MNT) » | GeoTIFF | puis « Calculer les champs de vision » |

Mode d'emploi :

1. Choisir la couche et le mode, puis le fichier.
2. Lancer le **Contrôle à blanc** : il signale, entité par entité, les erreurs (géométrie absente, mauvais type, coordonnées non WGS84, code manquant…).
3. Cliquer **Importer**.

Si les noms de champs du fichier diffèrent, indiquez-les dans « Champ du nom », « Champ catégorie / essence » et « Champ du code ».

Les **mesures** des stations ne s'ajoutent pas ici :

- import CSV dans **Moyens de surveillance → Stations météo** ;
- ou envoi automatique par clé d'API (§ 3).

## 2. Mise à jour de l'Inventaire forestier national (IFN)

Champs lus dans le fichier IFN (noms usuels reconnus, sinon à indiquer) :

| Donnée | Champs reconnus | Utilisation |
|---|---|---|
| Code du peuplement | `CODE_IFN` ou autre (« Champ du code ») | clé de mise à jour |
| Nom | nom, foret, massif… | affichage, recherche |
| Essence | essence, essence_dominante, espece | déduction du modèle de combustible si non fourni |
| Formation | formation, type_peuplement, structure | complète l'essence |
| Recouvrement | recouvrement, taux_recouvrement, couvert (%) | conservé (0 à 100 contrôlé) |
| Hauteur | hauteur, h_moy (m) | conservé |
| Modèle de combustible | modele_combustible, combustible, fuel (A1 à A13, ou 1 à 13) | **utilisé tel quel par les simulations de propagation** |
| Année d'inventaire | annee, annee_inventaire | traçabilité |
| Autres champs | — | conservés intégralement (`attributs`) |

**Première fois :** mode « Remplacer les données de démonstration », qui supprime les 14 massifs fictifs.

**Nouvel inventaire :** mode **« Mettre à jour par code »**.

- Les peuplements dont le code existe déjà sont mis à jour : géométrie, surface recalculée, attributs fournis. Un attribut absent du nouveau fichier conserve sa valeur précédente.
- Les autres peuplements sont ajoutés.
- Rien n'est supprimé.

**Simulations :** dans les hypothèses, chaque massif indique « modèle fourni par l'inventaire » ou « correspondance végétation → modèle ».

## 3. Configurer les API

| Service | Où configurer | Remarque |
|---|---|---|
| EUMETSAT (MTG), LSA SAF, NASA FIRMS | fichier `.env` (recommandé) ou **Satellites → Clés d'accès aux fournisseurs** (nécessite `CREDENTIALS_KEY`) | bouton « Tester » ; voir surveillance-satellitaire.md |
| Notifications push (application citoyenne) | `.env` : `EXPO_PUSH_ENABLED=true` + projet EAS / FCM | sinon les téléphones interrogent la plateforme toutes les 3 min |
| Stations météo automatiques, passerelles de drones | **Administration → Clés d'API** | clé affichée une seule fois, portée et liste de codes limitées, révocable |
| ONM | aucune API publique connue | import CSV ou saisie, en attendant une convention |

## 4. Position et trajectoire des drones

La plateforme **ne pilote jamais** un drone : elle reçoit seulement ses positions.

**En temps réel, pendant le vol :**

1. **Déclarer le drone.** Dans *Moyens de surveillance → Drones*, le drone doit avoir un code, par exemple `DR-TO-01`.
2. **Créer une clé.** Dans *Administration → Clés d'API*, choisir la portée « Positions / trajectoires de drones », limitée au code du drone.
3. **Lancer la passerelle** sur le PC de la station sol :
   ```
   pip install pymavlink requests
   python scripts/passerelles/drone_mavlink.py --api http://SERVEUR:4000 --code DR-TO-01 --key fdz_… --source udpin:0.0.0.0:14550
   ```
4. **Retransmettre le flux MAVLink.** Dans QGroundControl ou Mission Planner, activer la retransmission MAVLink (UDP) vers ce PC, port 14550. Une liaison radio série fonctionne aussi : `--source COM5 --baud 57600`.

Pour les drones DJI, qui n'utilisent pas MAVLink, il n'y a pas de passerelle en direct fournie : une application développée avec le SDK DJI devrait appeler l'API ci-dessous.

API (pour tout autre logiciel) :

```
POST /api/telemetry/drones/{CODE}/positions
X-API-Key: fdz_…
{ "points": [ { "ts": "2026-12-10T09:30:05Z", "lat": 36.7012, "lon": 4.4023, "alt": 812, "battery": 76, "speed": 11.5, "heading": 245 } ] }
```

**Après le vol :** dans *Moyens de surveillance → Drones*, cliquer « Importer un journal de vol ». Formats acceptés : GPX, KML (gx:Track), CSV générique (heure, lat, lon, alt, batterie) ou journal DJI exporté en CSV (AirData, PhantomHelp).

**Affichage :**

- la colonne « Position / trajectoire » de l'onglet Drones indique « en direct », la dernière position, l'altitude et le nombre de points ;
- la couche **« Trajectoires de drones »** de la carte est en bleu pour la télémétrie et en gris pour un journal importé.

Les points sont rattachés à la mission de vérification en cours du drone, sinon à sa trace libre.

## 5. Photos à la demande, flux vidéo et simulateur de drones

**Dans la plateforme**, le bouton **📷 Caméra** se trouve dans *Moyens de surveillance → Drones*. Il ouvre :

- le **flux vidéo** : images successives envoyées par la passerelle, environ 1 à 2 par seconde ;
- les boutons **Demander une photo** et **Photo thermique** ;
- la **galerie**.

Une demande de photo est une demande de **prise de vue** adressée à la passerelle du drone, qui la récupère à sa prochaine interrogation : aucune commande de vol n'est émise. Les photos sont horodatées et géolocalisées, et rattachées à la mission en cours.

API machine (clé de portée `drone_telemetry`) :

| Requête | Rôle |
|---|---|
| GET `/api/telemetry/drones/{CODE}/requests` | demandes de photo en attente |
| POST `/api/telemetry/drones/{CODE}/media` | photo, en multipart : file, ts, lat, lon, alt, heading, thermal, simulated, request_id |
| POST `/api/telemetry/drones/{CODE}/frame` | image du flux vidéo : corps `image/jpeg`, en-têtes X-Timestamp et X-Simulated |

**Simulateur de drones** (dossier `simulateur-drones/`, voir son LISEZMOI) : `node server.mjs`, puis http://localhost:4100.

- Il fait voler des drones fictifs et envoie leurs positions.
- Il répond aux demandes de photo par des images de synthèse, visibles ou thermiques, avec feux et fumées simulés.
- Il diffuse un flux vidéo de synthèse.

Tout ce qu'il envoie est marqué « SIMULÉ » :

- badge dans l'onglet Drones et sur les photos ;
- filigrane « IMAGE SIMULÉE – NON RÉELLE » ;
- trajectoire violette en pointillé sur la carte.

## 6. Ce qui a été vérifié

- **Tests automatisés (12)** : clés d'API (création, refus, portée, codes autorisés, révocation), télémétrie (trace libre, mission, idempotence, horloge déréglée), journaux GPX et DJI CSV, stations (contrôle qualité, doublons), IFN (attributs, combustible invalide refusé, mise à jour par code), espace aérien, catalogue des stations, utilisation du combustible IFN par les simulations.
- **Photos, flux vidéo et données simulées (3 tests)** : demande de photo transmise, photo reçue et rattachée, format refusé, flux vidéo servi avec son horodatage, marquage « simulé », drone non autorisé refusé.
- **Simulateur** : testé de bout en bout dans un navigateur automatisé. Connexion, 14 positions envoyées, demande de photo thermique faite depuis la plateforme et remplie en 3 s, flux vidéo (16 images) affiché dans la fenêtre Caméra.
- **Passerelle MAVLink** : testée de bout en bout avec un **flux MAVLink simulé** (pymavlink) et l'API locale, 40 positions reçues. Elle n'a **pas** été testée avec un vrai drone ni avec QGroundControl.
