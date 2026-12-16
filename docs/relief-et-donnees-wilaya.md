# Relief (MNT, pente, exposition) et données fournies par les wilayas – v0.16 à v0.18

## Principe : chaque wilaya est responsable des données de son territoire

Le responsable de wilaya (permission `referentiels.wilaya`) importe et entretient les données de SA wilaya.
Les traitements sont faits wilaya par wilaya, ce qui évite de manipuler des fichiers nationaux volumineux.

| Donnée | Responsable de wilaya | Administrateur national (`referentiels.manage`) |
|---|---|---|
| MNT, raster de pente, raster d'exposition | sa wilaya uniquement ; le raster doit recouvrir son territoire | toute wilaya, ou raster « national » |
| Massifs forestiers, enjeux, points d'eau, stations (catalogue) | objets situés dans sa wilaya ; « remplacer » ne supprime que ceux de sa wilaya ; codes d'une autre wilaya refusés | tout |
| Limites communales et de wilayas, espace aérien | refusé (couches nationales) | tout |
| Couches des facteurs d'éclosion (routes, lignes électriques, décharges…) | sa wilaya ; objets hors wilaya écartés et comptés | toute wilaya ou couche nationale (`risk.manage`) |
| Suppression d'un raster ou d'une couche | seulement ceux de sa wilaya | tout |

Aucun MNT n'est téléchargé par la plateforme : seuls les rasters importés sont utilisés.

## Rasters de relief

`POST /api/referentiels/mnt` (multipart) : `file` (GeoTIFF), `kind` = `mnt` | `pente` | `exposition`,
`unite` = `degres` | `pourcent` (obligatoire pour la pente), `wilaya_code` (imposé pour un compte de wilaya), `source`, `licence`.

- La projection est lue dans le fichier (toute projection gérée par PROJ ; reprojection à la lecture).
- L'emprise doit toucher le territoire de la wilaya. La réponse donne la part de la wilaya couverte (`couverture_wilaya`, %).
- Exposition : degrés depuis le nord, dans le sens horaire (0–360). Une valeur négative signifie « plat » (convention GDAL/ArcGIS : −1).
- Si une wilaya fournit pente et exposition, elles sont utilisées telles quelles. Sinon elles sont calculées à partir de son MNT.
- Ordre de préférence quand plusieurs rasters couvrent un point : ceux de la wilaya concernée, puis les plus fins, puis les plus récents ; les rasters nationaux complètent les zones non couvertes.
- Le champ de vision des vigies n'utilise que les rasters `mnt`.

## Où sont rangés les rasters (v0.18) : dans la base, en tuiles

Sur Render, le disque du serveur est effacé à chaque redémarrage, et le moteur scientifique tourne sur une autre machine. Il ne pourrait donc pas lire un fichier déposé sur le disque de la plateforme. Les rasters sont donc rangés **dans la base PostgreSQL** (Neon), grâce à l'extension `postgis_raster`, que Neon propose.

- **À l'import**, le moteur lit le GeoTIFF (dans n'importe quelle projection) et le reprojette en WGS84 à la même résolution (30 m pour un MNT à 30 m). Il le découpe ensuite en tuiles de 256 × 256 pixels, stockées en entiers 16 bits :
  - altitude en décimètres : la précision de 0,1 m évite un bruit de pente ;
  - pente en centièmes de degré ;
  - exposition en dixièmes de degré.

  Aucun fichier n'est conservé sur le serveur.
- **Import par morceaux (v0.18.2)** : le fichier est transmis en flux au moteur, qui l'écrit sur son disque temporaire. Le moteur calcule la grille cible à partir des seules métadonnées. Les tuiles sont ensuite produites par lots de 32, chacune lue à travers une reprojection virtuelle (WarpedVRT), puis insérées dans UNE transaction. En cas de refus (valeurs aberrantes, quota atteint en cours de route, moteur interrompu), rien n'est enregistré.
  - La mémoire ne dépend plus de la taille du MNT. Exemple : 16 Mo compressés, 65 millions de pixels. En v0.18, l'import dépassait 2 Go de mémoire, ce qui faisait planter le moteur sur l'offre gratuite de Render (512 Mo) : erreur 502 sans message. En v0.18.2, il ajoute environ 75 Mo au moteur (334 Mo au maximum, dont 259 Mo au repos) et dure 13 s.
  - Le cache de blocs de GDAL est plafonné à 64 Mo (variable `FDZ_GDAL_CACHE_MB`). Par défaut, il prendrait 5 % de la mémoire de la machine hôte, pas celle du conteneur.
- **Au calcul**, la plateforme envoie au moteur seulement les tuiles utiles : 30 km autour d'un feu, les cellules d'une wilaya, ou le rayon d'un poste de vigie. Le moteur reconstitue un fichier temporaire, effacé après le calcul. Un cache de 64 Mo en mémoire évite de relire la base pour des calculs rapprochés.
- **Pente et exposition sont facultatives** : elles sont recalculées à partir du MNT. Importer le MNT seul divise la place occupée par trois.
- **Quota** : paramètre `stockage_rasters.quota_mo`, 300 Mo par défaut. Au-delà, l'import est refusé avec un message explicite. Raison : l'offre gratuite de Neon donne 1 Go pour toute la base, et au-delà les écritures échouent, alertes comprises. L'écran Référentiels affiche la place utilisée par les rasters et par la base entière.
- **Sauvegardes et restaurations** : elles incluent les tuiles (vérifié par un test).
- **Rasters importés avant la v0.18** : ils restent lus sur le disque s'il existe encore. Sur Render, ils sont à réimporter ; l'écran les signale.

Mesures sur la machine de développement, avec un MNT SYNTHÉTIQUE de la taille d'une wilaya (1 820 × 1 820 pixels à 30 m, UTM 31N, environ 3 000 km²) :

| Étape | Résultat |
|---|---|
| Import (reprojection, tuiles, écriture en base) | 1,2 s ; 64 tuiles ; 6,9 Mo dans la base |
| Facteur « Pente » sur les cellules de la wilaya | 0,9 s |
| Tuiles à 30 km autour d'un feu | 0,1 s (0,015 s depuis le cache) ; 9 Mo transmis au moteur |

Ordre de grandeur : de 5 à 20 Mo par wilaya selon sa surface, soit environ 0,7 Go pour l'ensemble des wilayas du Nord en MNT seul. Avec l'offre gratuite de Neon, cela convient pour les essais sur plusieurs wilayas. Pour un déploiement national, il faudra une offre payante de la base ou un stockage objet (S3, Cloudflare R2…).

Non vérifié :
- sur Neon et Render eux-mêmes (réseau inaccessible depuis l'environnement de développement) ;
- avec un vrai MNT de wilaya.

À surveiller sur Render : le temps de transfert des tuiles entre la plateforme et le moteur, et la mémoire du moteur en offre gratuite (512 Mo).

## Où le relief est utilisé

### 1. Propagation (pente et exposition par cellule)
`buildInputs` transmet au moteur les rasters actifs à moins de 30 km du feu (`terrain.rasters`).
Le moteur échantillonne pente et exposition pour chaque cellule du domaine de simulation.
La vitesse est calculée par cellule selon Rothermel : le facteur de pente s'ajoute au vent, dans la direction de la montée.
Une pente uniforme saisie par l'opérateur reste prioritaire.
Sans aucun raster, le terrain est supposé plat, et l'hypothèse est inscrite dans le résultat.
Le résumé de la simulation indique les rasters utilisés.

### 2. Facteurs d'éclosion
Les facteurs de relief sont calculés wilaya par wilaya : chaque wilaya calcule ses cellules avec ses propres rasters.
Chaque cellule de la grille de modélisation (0,02°) est la moyenne d'au plus 24 × 24 sous-échantillons, soit environ 90 m.
Variables : `altitude`, `pente`, `exposition_nord` = cos(exposition), `exposition_est` = sin(exposition).
L'exposition est décomposée en deux variables pour éviter la discontinuité 359° / 0°.
Les versants sud, plus secs, ont `exposition_nord` proche de −1.
Les facteurs de relief sont remis « à calculer » après chaque import de raster.

### 3. Indice de priorisation de la prévention
L'indice est multiplié par `1 + poids_pente × min(1, pente / 30°)`. Par défaut, `poids_pente` vaut 0,5 : ×1 en terrain plat, ×1,5 à partir de 30°.
La raison : le feu est plus rapide en montée et l'accès des moyens terrestres y est plus difficile.
La pente est lue dans le facteur « Pente » (cellule de la grille de modélisation la plus proche).
Sans ce facteur, l'indice n'est pas modifié, et l'écran l'indique (« pente non disponible »).
La pondération n'est PAS calibrée : elle se règle dans les paramètres (clé `prevention`).

## Couches des facteurs par thème

Les couches importées portent un thème (`routes`, `lignes_electriques`, `decharges`, ou un thème libre) et une wilaya.
Un facteur de source `{ "type": "theme", "theme": "routes" }` réunit les couches de ce thème de toutes les wilayas.
Chaque wilaya peut ainsi fournir ses propres routes, sans qu'un fichier national soit nécessaire.

`POST /api/eclosion/couches` accepte : `theme`, `wilaya_code`, `remplacer=true` (remplace la couche précédente du même thème pour la même wilaya).
La réponse indique `objets`, `hors_wilaya` et `remplacees`.

Facteurs ajoutés au catalogue : `exposition_nord`, `exposition_est`, `distance_routes_km`, `densite_routes_2km`, `distance_lignes_electriques_km`, `distance_decharges_km`.
Ils restent « à calculer » tant que les wilayas n'ont pas fourni les couches ou rasters correspondants.

## « Recalculer ma wilaya » (v0.17)

Qui produit les cartes :
- La plateforme les calcule automatiquement à chaque cycle, sur une grille nationale, avec une méthode et un modèle uniques. Cela garantit la continuité aux limites des wilayas et la comparabilité pour l'arbitrage des moyens.
- La wilaya fournit et vérifie les données, et valide le bulletin destiné à sa population.
- Le modèle d'éclosion, le catalogue des facteurs et les pondérations restent du ressort des profils nationaux.

Après un import, le responsable de wilaya peut relancer les calculs sans attendre le cycle (Administration → Référentiels et relief → « Recalculer ma wilaya »). Le recalcul enchaîne :
1. Facteurs d'éclosion alimentés par les données des wilayas (relief, thèmes, référentiels, couches de la wilaya) : seules les cellules de SA wilaya sont recalculées, puis fusionnées dans la grille nationale. Les autres wilayas restent inchangées. Les fenêtres de voisinage (densités) tiennent compte d'une marge autour de la wilaya.
2. FWI observé des deux derniers jours et carte de danger du jour.
3. FWI prévu et cartes de danger prévues ; une carte reste inchangée si ses données d'entrée n'ont pas bougé.
4. Cartes de probabilité d'éclosion J0 à J+3 (s'il y a un modèle actif et que le moteur scientifique tourne).

Règles :
- Un recalcul à la fois par wilaya, avec un délai minimal entre deux demandes (paramètre `recalcul_wilaya.intervalle_min`, 10 min par défaut).
- Chaque recalcul est journalisé, étape par étape, dans la table `wilaya_recalculs` et dans l'audit.
- Un facteur qui n'a jamais été calculé au niveau national n'est pas calculé par morceaux : son premier calcul revient à un profil national.

Changement de comportement par rapport à la v0.16 : une donnée importée par une wilaya ne remet plus le facteur entier « à calculer », ce qui bloquait la carte nationale d'éclosion. Le facteur reste utilisable, et la wilaya est notée « à mettre à jour » (colonne `wilayas_a_recalculer`, affichée dans la liste des facteurs). Un calcul national complet efface ces marques. Un import national (sans wilaya) remet toujours le facteur « à calculer ».

API :
- `GET /api/eclosion/recalcul-wilaya[?wilaya=]` : état, facteurs en attente, dernier recalcul.
- `POST /api/eclosion/recalcul-wilaya` `{ wilaya_code?, attendre? }` : 202 (en tâche de fond), 409 (déjà en cours), 429 (trop tôt). Un compte de wilaya est limité à sa propre wilaya ; un profil national doit préciser `wilaya_code`.

## Ce qui a été vérifié et ce qui ne l'a pas été

- Tests automatisés avec des rasters et couches SYNTHÉTIQUES :
  - import par la wilaya et refus hors territoire ;
  - « remplacer » limité à la wilaya ;
  - facteur par thème calculé ;
  - facteurs pente et exposition calculés wilaya par wilaya ;
  - pente dans l'indice de prévention ;
  - le moteur de propagation lit le raster de la wilaya et applique la pente par cellule ;
  - un feu se propage plus de 1,5 fois plus loin en montée qu'en descente (test Python) ;
  - « Recalculer ma wilaya » : seules les cellules de la wilaya changent (routes et pente), facteur toujours utilisable après un import, délai et droits respectés.
- Non vérifié : un vrai MNT de wilaya (taille, projection Nord Sahara / UTM, valeurs « nodata » particulières). À contrôler au premier import réel.
