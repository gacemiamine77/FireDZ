# Probabilité journalière d'éclosion et catalogue ouvert de facteurs (v0.15)

Page *Prévention → Probabilité d'éclosion*. Ce module **complète** la carte de susceptibilité (v0.3), qui ne disait que « où ». Il répond à la question : **quelle est la probabilité qu'un feu parte dans cette cellule CE JOUR-LÀ ?**

## 1. Catalogue ouvert de facteurs

Chaque facteur se définit par une **source**, un **calcul** et une **fiche** (source des données, date, licence). On peut en ajouter, en modifier, en désactiver ou en supprimer sans développement.

| Source | Calculs possibles | Exemples |
|---|---|---|
| **Couche importée** (GeoJSON, KML, Shapefile, CSV) | distance (km) ; densité dans un rayon (objets/km², ou km de lignes/km²) ; part de surface ; valeur d'un champ | routes et pistes, lignes électriques, décharges, campings, voies ferrées |
| **Référentiel** de la plateforme | idem | massifs, enjeux, points d'eau, points de rassemblement |
| **Trait de côte** | distance | |
| **Occupation du sol** (ESA WorldCover) | part des classes choisies dans un rayon | cultures, bâti, forêt et arbustes |
| **Relief** (MNT importé) | valeur | altitude, pente |
| **Météo du jour** | valeur du jour (moyenne pondérée par la distance aux stations) | FWI, ISI, DC, jours consécutifs sans pluie |
| **Calendrier** | valeur du jour | mois, vendredi ou samedi, jour férié, **période de moisson** et **d'écobuage** par wilaya |
| **Historique** | départs dans un rayon, **avant** l'année de l'échantillon | |

- **Facteurs fixes.** Ils sont calculés une fois sur la **grille de modélisation**, au pas de 0,05°, 0,02° (par défaut, ≈ 2 km) ou 0,01° (≈ 1 km). Le calcul se fait par la base (PostGIS) ou par le moteur scientifique (occupation du sol, relief). Le résultat est visible sous forme de carte.
- **Facteurs du jour.** Ils sont calculés pour chaque couple (cellule, jour) : avec le FWI **observé** pour le passé, **prévu** pour les jours à venir.
- **Calendrier agricole et jours fériés.** Ils se saisissent dans l'onglet dédié ; chaque wilaya saisit son propre calendrier. Les fêtes religieuses suivent le calendrier lunaire : il faut saisir leur date pour **chaque année**, y compris les années passées utilisées pour l'apprentissage. Un facteur non renseigné est **écarté** de l'apprentissage, jamais rempli d'office.

## 2. Modèle

- **Unité.** C'est le couple (cellule, jour) de la saison choisie (mai à octobre par défaut).
- **Données d'apprentissage.**
  - « Cas » : tous les départs de feu connus et datés.
  - « Témoins » : des couples (cellule, jour) tirés au hasard sans départ connu, 20 par départ par défaut.
- **Algorithmes.** Régression logistique, Random Forest, XGBoost et LightGBM sont comparés.
- **Calibration.** Isotonique avec au moins 200 départs, sigmoïde en dessous. La probabilité est ensuite ramenée à l'échelle réelle par **correction de prévalence** : elle tient compte de la proportion connue de témoins tirés.
- **Choix du modèle.** Le modèle retenu combine la discrimination (AUC temporelle et spatiale) et la calibration (départs attendus ≈ observés).
- **Validations.**
  - **Temporelle** : apprentissage sur les années antérieures, test sur la plus récente. On y mesure l'AUC, l'AUC-PR, le **rapport départs attendus / observés** et un diagramme de fiabilité.
  - **Spatiale** : par blocs de 1°.
- **Diagnostics.**
  - **Importance par permutation** : de combien l'AUC baisse si l'on brouille le facteur.
  - **Comparaison avec / sans** pour les facteurs cochés, avec un verdict : utile, neutre ou nuisible.
  - **Redondances** : facteurs corrélés à |ρ| ≥ 0,85.
  - **Suspicion de fuite** : un facteur qui, à lui seul, sépare presque parfaitement feux et témoins, ou un facteur marqué « construit à partir des incendies ».
- **Historique sans fuite.** Seuls les départs des années **antérieures** à l'échantillon sont comptés. La première année sert seulement d'historique.

## 3. Cartes

Une fois un modèle activé, le cycle planifié produit les cartes **du jour, J+1, J+2 et J+3** (risk_maps.kind = 'eclosion').
- **Valeurs.** Chaque cellule porte une probabilité par jour.
- **Classes.** Elles expriment le **rapport à la probabilité moyenne d'un jour de saison** : × 0,5, × 1, × 2, × 5.
- **Départs attendus par wilaya.** C'est la somme des probabilités sur la wilaya. Exemple : « 0,04 départ attendu ».
- **Météo.** Le facteur météo utilise le FWI observé, sinon le FWI **prévu**, et la carte l'indique.
- **Hors saison.** Aucune carte n'est produite hors de la saison d'apprentissage : le modèle n'a rien appris pour cette période.
- **Données du jour insuffisantes.** Si le FWI manque pour plus de la moitié des cellules, il n'y a pas de carte. La raison est donnée.
- **Rejeu.** Un jour passé peut être « rejoué » pour comparer l'annonce du modèle aux départs réellement survenus.

## 4. Ce qui a été testé

- **Monde synthétique dont la vraie probabilité est connue.**
  - AUC > 0,7.
  - Départs attendus / observés entre 0,6 et 1,6 sur l'année de test.
  - Probabilité moyenne cohérente avec la fréquence réelle.
  - Facteur utile jugé « utile », facteur de bruit « neutre ».
  - Doublon signalé comme redondant, couche construite à partir des feux signalée comme fuite.
  - Refus de produire une carte sans FWI.
- **Calcul sur grille.**
  - Distance, densité de lignes et part de surface (PostGIS).
  - Part d'occupation du sol et altitude / pente (sur des rasters synthétiques).
  - Erreur explicite sans MNT.
- **Catalogue.** Import de couche, refus des définitions incohérentes, calendrier par wilaya (sa wilaya seulement), droits.
- **Chaîne complète sur les données de démonstration**, du calcul des facteurs à l'activation et au rejeu d'un jour. Les avertissements de **fuite** y apparaissent, et c'est attendu : les feux fictifs ont été générés dans les massifs.
- **Non testé :**
  - la lecture des vraies tuiles ESA (hôte inaccessible depuis l'environnement de développement) ;
  - un apprentissage sur de vrais départs de feu.

## 5. Conditions pour un résultat utilisable

- **Le registre des départs de feu de la DGF**, avec date et position du départ, sur plusieurs années. Les détections satellitaires seules manquent les petits feux et confondent les brûlages agricoles avec des feux de forêt.
- **Un historique de FWI** sur les mêmes années. Sans lui, les facteurs météo sont écartés. Si les stations n'en ont pas, une réanalyse météorologique peut être importée par station.
- **Les couches humaines** : routes, lignes électriques, décharges, etc.
- **Les calendriers agricoles et les jours fériés** des années d'apprentissage.
