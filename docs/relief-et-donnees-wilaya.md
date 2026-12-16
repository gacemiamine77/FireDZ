# Relief (MNT, pente, exposition) et données fournies par les wilayas – v0.16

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

## Ce qui a été vérifié et ce qui ne l'a pas été

- Tests automatisés avec des rasters et couches SYNTHÉTIQUES :
  - import par la wilaya et refus hors territoire ;
  - « remplacer » limité à la wilaya ;
  - facteur par thème calculé ;
  - facteurs pente et exposition calculés wilaya par wilaya ;
  - pente dans l'indice de prévention ;
  - le moteur de propagation lit le raster de la wilaya et applique la pente par cellule ;
  - un feu se propage plus de 1,5 fois plus loin en montée qu'en descente (test Python).
- Non vérifié : un vrai MNT de wilaya (taille, projection Nord Sahara / UTM, valeurs « nodata » particulières). À contrôler au premier import réel.
