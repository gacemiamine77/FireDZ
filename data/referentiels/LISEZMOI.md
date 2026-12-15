# Référentiels administratifs fournis

| Fichier | Contenu | Source | Licence |
|---|---|---|---|
| `communes_osm.geojson.gz` | 1 540 communes (géométries simplifiées à ~30 m, rattachement au découpage à 48 wilayas calculé spatialement) | geoBoundaries `DZA ADM3` (gbOpen), d'après OpenStreetMap, mise à jour source 2023-01-19 | CC BY-SA 2.0 d'après les métadonnées geoBoundaries ; données OSM sous ODbL 1.0 |
| `wilayas_48_osm.geojson.gz` | Limites des 48 wilayas (découpage antérieur à 2019) ; drapeau `redecoupee` pour les 8 wilayas dont sont issues les 10 nouvelles | geoBoundaries `DZA ADM1`, d'après OpenStreetMap | ODbL 1.0 |
| `algerie_frontiere_osm.geojson.gz` | Frontière nationale | geoBoundaries `DZA ADM0`, d'après OpenStreetMap | ODbL 1.0 |

Attribution à afficher : « © contributeurs OpenStreetMap, via geoBoundaries (wmgeolab) ».

Ces limites **ne sont pas officielles** (INCT). 31 communes n'ont pas de nom dans la source : elles apparaissent comme
« Commune sans nom (OSM) ». Les communes des wilayas créées en 2019/2021 sont rattachées au chef-lieu le plus proche
parmi la wilaya d'origine et les wilayas qui en sont issues (`wilaya_is_approx = true`).
Rechargement : `npm run db:referentiels -- --force`. Remplacement par des limites officielles : Administration → Référentiels et relief.
