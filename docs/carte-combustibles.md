# Carte des combustibles à partir de l'occupation du sol (v0.13)

## Pourquoi

Le modèle de propagation (Rothermel) a besoin, pour chaque cellule, d'un **modèle de combustible** : la quantité de végétation fine et grossière, sa hauteur et l'humidité au-delà de laquelle elle ne brûle plus.

Avant la v0.13, seuls les massifs de l'inventaire forestier avaient un combustible connu. Partout ailleurs, la plateforme supposait une **herbe courte (A1)**, ce qui sous-estime fortement la propagation dans un maquis non inventorié ou dans des céréales sur pied.

## Fonctionnement

1. **Lecture de l'occupation du sol.** À chaque simulation, le moteur Python lit l'occupation du sol **sur la seule zone de calcul**.
   - Source par défaut : ESA WorldCover 10 m 2021 v200, en tuiles de 3° × 3° au format COG.
   - Seule la partie utile des tuiles est téléchargée, au pas de la grille de calcul.
   - Il n'y a donc rien à importer, et le pays entier est couvert.
2. **Traduction en combustibles.** Chaque classe d'occupation du sol est traduite en modèle de combustible par une **table de correspondance modifiable** (*Administration → Carte des combustibles*).
3. **Ordre de priorité :**
   1. modèle imposé par l'opérateur au lancement de la simulation ;
   2. **massifs de l'inventaire forestier** (code fourni, ou déduit de l'essence) ;
   3. carte d'occupation du sol ;
   4. modèle par défaut (A1), seulement pour les pixels sans donnée ou les classes non traduites.
4. **Traçabilité.** Les hypothèses de chaque simulation indiquent la part de chaque classe et le modèle retenu, ainsi que la mention de licence. Si la source est illisible (réseau coupé, adresse erronée), la simulation **le dit** dans ses avertissements et utilise le modèle par défaut. Après un échec, la lecture de la tuile n'est retentée qu'au bout de 10 min.

## Correspondance par défaut (hypothèse, à valider avec la DGF)

| Classe WorldCover | Modèle | Justification |
|---|---|---|
| 10 Couvert arboré | A7 | Pinède à sous-bois inflammable (pin d'Alep dominant dans le Tell). Les massifs inventoriés gardent leur propre code |
| 20 Arbustes | A6 | Garrigue, broussailles sèches. Un maquis dense inventorié reste en A4 |
| 30 Prairies, herbacées | A1 | Herbe sèche en saison des feux |
| 40 Cultures | A3 | Céréales sur pied (mai–juillet). Après la moisson, les chaumes brûlent moins vite |
| 50 Bâti | NB | Non combustible |
| 60 Sol nu, végétation clairsemée | NB | Considéré non combustible |
| 70, 80, 95, 100 | NB | Neige, eau (coupure), mangroves, mousses |
| 90 Zones humides herbacées | A3 | Roselières : herbe haute |

## Licence et source

- **Licence.** ESA WorldCover est diffusé **gratuitement, sans restriction d'usage, sous licence CC BY 4.0**. La mention « © ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium » est reprise dans les hypothèses de chaque simulation.
- **Accès.** Les tuiles sont publiées dans le dépôt public `esa-worldcover` d'AWS (région eu-central-1). Le moteur scientifique doit pouvoir accéder à Internet, ce qui est le cas sur Render et sur un PC connecté.
- **Fonctionnement hors ligne.** Il suffit de déposer les tuiles couvrant le nord de l'Algérie sur le serveur scientifique et de mettre leur chemin dans « Adresse des tuiles », par exemple `D:\donnees\worldcover\ESA_WorldCover_10m_2021_v200_{tuile}_Map.tif`.

## Vérifier

Le bouton **Aperçu** de la page lit réellement la source autour d'un point (chef-lieu, ou coordonnées) avec les réglages enregistrés. Il affiche la carte des combustibles obtenue et la part de chaque classe.

**À faire à la mise en service :**
1. Lancer un aperçu sur une zone connue, par exemple Annaba ou l'Edough.
2. Vérifier que la lecture réussit, ce qui confirme l'adresse des tuiles.
3. Comparer le résultat au terrain.

## Ce qui a été testé

- Lecture de tuiles au format WorldCover (**tuiles synthétiques**), nommage des tuiles, échantillonnage au centre des cellules.
- Priorité de l'inventaire sur l'occupation du sol, et disparition de l'hypothèse « herbe courte » là où la carte existe.
- Source illisible : avertissement et hypothèse explicite.
- Réglages : droits d'accès, refus d'une adresse sans `{tuile}`, désactivation respectée, transmission au moteur.
- **Non testé : la lecture des vraies tuiles ESA sur AWS**, dont l'hôte n'est pas accessible depuis l'environnement de développement. À vérifier avec l'aperçu.

## Limites

- La correspondance classe → modèle est une **hypothèse** : les modèles d'Anderson sont américains et n'ont pas été calibrés en Algérie.
- La carte date de 2021 : les zones brûlées ou défrichées depuis n'y figurent pas.
- Les cultures ne changent pas de modèle selon la saison (céréales sur pied ou chaumes).
- La classe « couvert arboré » ne distingue pas les essences : c'est l'inventaire forestier qui doit le faire.
