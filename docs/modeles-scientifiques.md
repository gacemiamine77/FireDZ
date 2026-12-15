# Modèles scientifiques : méthodes, validations, limites

Ce document décrit ce qui est **réellement implémenté et testé**, avec les références, et ce qui ne l'est pas.

## 1. Indice forêt-météo (FWI canadien)

- Implémentation : `backend/src/risk/fwi.ts`, d'après Van Wagner (1987), *Forestry Technical Report 35*.
- Entrées : température, humidité relative et vent à 12 h locale, pluie cumulée sur 24 h. Les codes de la veille sont repris. Sans veille, on utilise les codes de démarrage 85 / 6 / 15, signalés `startup`.
- **Vérification** : l'exemple de référence est reproduit exactement (T = 17 °C, HR = 42 %, vent 25 km/h, avril → FFMC 87,69 ; DMC 8,55 ; DC 19,01 ; ISI 10,85 ; BUI 8,49 ; FWI 10,10). Test automatisé.
- Carte de danger : interpolation inverse de la distance (puissance 2, rayon 150 km) sur la grille nationale de 0,05° (~5 km).
- Classes : seuils EFFIS (5,2 / 11,2 / 21,3 / 38) — **européens, à recalibrer pour l'Algérie** avec l'historique des feux de la DGF.

## 2. Susceptibilité par apprentissage automatique

- Code : `scientific/risk/susceptibility.py`.
- Algorithmes comparés : régression logistique (référence), Random Forest, XGBoost, LightGBM.
- **Variables actuellement disponibles** : présence et distance aux massifs forestiers, distance aux enjeux, densité d'enjeux, distance aux points d'eau, distance à la côte, taux de feux des années antérieures (20 km), FWI récent.
- **Variables du cahier des charges non disponibles** : altitude, pente, exposition, NDVI, NDMI, NBR, espèces, charge de combustible, routes, population, etc. Elles sont listées dans les métadonnées de chaque modèle et dans l'interface. Leur intégration demande l'import du MNT, d'images Sentinel-2 ou Landsat et des réseaux routiers.
- **Anti-fuite** :
  - la variable « feux antérieurs » est calculée sur une période strictement antérieure aux étiquettes ;
  - validation spatiale par blocs de 1° (StratifiedGroupKFold) ;
  - validation temporelle : apprentissage sur les premières années d'étiquettes, test sur les dernières.
- Explicabilité : SHAP (TreeExplainer) pour les arbres, coefficients standardisés pour la régression logistique, avec le sens de l'effet.
- Export : `scientific/models/*.joblib`, rechargeable (`/risk/models/:id/activate`).
- Classes : quantiles 40 / 70 / 85 / 95 % (**classes relatives, scores non calibrés**).
- ⚠ **Sur les données de démonstration**, les AUC proches de 1 viennent de la construction du jeu fictif : les feux et les points d'eau sont générés dans les massifs. Ces chiffres n'ont **aucune valeur scientifique**.

## 3. Risque

Indice relatif = rang de susceptibilité × min(1, FWI / 50) × (1 + 0,5 × exposition normalisée).
- Exposition = nombre d'enjeux recensés à moins de 5 km.
- Seuils fixes 0,05 / 0,15 / 0,3 / 0,5.
- Formule provisoire et documentée : ce n'est ni une probabilité ni une estimation de dommages.

## 4. Propagation : moteurs intégrés

Contrat commun (`scientific/fire_model_engine/contract.py`) : `validate_inputs`, `configure`, `run_simulation`, `get_results`, `get_metadata`, `validate_model`.

| Moteur | Famille | Principe | État |
|---|---|---|---|
| `rothermel_mtt` | physique | Rothermel (1972) + Albini (1976), ellipse d'Anderson (1983), temps de parcours minimal sur grille à 16 voisins (principe FlamMap-MTT, Finney 2002), combustibles hétérogènes | intégré, testé |
| `huygens_ellipse` | semi-empirique | ondelettes elliptiques de Huygens sur le contour, combustible homogène | intégré, testé |
| `hybride_calibre` | hybride | `rothermel_mtt` dont les vitesses sont multipliées par un facteur *k* ajusté sur les périmètres **observés antérieurs** du même feu (maximisation de l'IoU) ; forme et directions inchangées (cohérence physique) | intégré, testé |
| `ia_emulateur_rf` | IA | forêt aléatoire émulant Rothermel (vitesse de tête, L/B, déviation) dans le même moteur spatial | intégré, **non validé** : entraîné sur des sorties de modèle, pas sur des feux réels |
| FARSITE, FlamMap, Level Set, WRF-SFIRE, U-Net, ConvLSTM, GNN | — | — | **non intégrés**, affichés comme indisponibles avec la raison |

### Vérification de Rothermel
Comparaison avec le tableau d'Anderson (1982) : humidité 8 % (morts) et 100 % (vivants), vent à mi-flamme de 5 mi/h, terrain plat.

| Modèle | Calculé (ch/h) | Référence | Modèle | Calculé | Référence |
|---|---|---|---|---|---|
| A1 | 81,1 | 78 | A8 | 1,7 | 1,6 |
| A2 | 32,5 | 35 | A9 | 7,6 | 7,5 |
| A3 | 102,1 | 104 | A10 | 7,9 | 7,9 |
| A4 | 71,3 | 75 | A11 | 5,5 | 6 |
| A6 | 29,4 | 32 | A12 | 11,8 | 13 |
| A13 | 14,0 | 13,5 | A5 / A7 | 13,6 / 26,0 | 18 / 20 (écarts non résolus, exclus du test) |

Les longueurs de flamme concordent également (A3 : 12,1 ft contre 12 ; A4 : 18,6 ft contre 19).

### Autres tests automatisés
- **Cohérence physique** : un terrain humide ralentit le feu, la pente l'accélère vers l'amont, et un combustible non combustible ne brûle pas.
- **Hétérogénéité** : une bande de litière compacte (A8) ralentit le feu.
- **Ensembles** : les enveloppes à 10, 50 et 90 % sont produites, ainsi que les percentiles P10 et P90 des surfaces.
- **Calibration** : le modèle hybride retrouve un facteur de vitesse connu (1,6) à 20 % près, à partir de périmètres synthétiques.
- **Validation rétrospective** : l'IoU dépasse 0,8 quand le modèle est comparé à ses propres sorties (contrôle du protocole).

### Hypothèses toujours explicitées
Toute valeur non mesurée est **listée** avec son origine dans chaque résultat. Cela concerne :
- les humidités des combustibles, estimées à partir du FFMC ou de l'équilibre de Simard (1968) ;
- le facteur vent à mi-flamme (0,4) ;
- la pente : terrain plat sans MNT, ce qui sous-estime la propagation en montée ;
- la correspondance végétation → combustible ;
- l'absence de coupures de combustible ;
- un vent constant en l'absence de prévision.

Un paramètre obligatoire absent (vent, position, humidité ou à défaut T et HR) **bloque** la simulation au lieu d'être inventé.

### Indicateurs de validation
- **Contre un périmètre observé** : IoU, Dice, précision, rappel, F1, erreur de surface (ha et %), distance moyenne entre fronts et distance de Hausdorff, erreur de vitesse d'expansion.
- **Si l'ensemble produit des probabilités** : score de Brier et courbe de fiabilité.
- **Entre modèles** : IoU deux à deux, zone de convergence (atteinte selon tous les modèles) et zone de divergence.

### Limites majeures
- Pas de feu de cimes, pas de sautes de feu, pas d'interaction feu-atmosphère.
- Correspondance végétation algérienne → modèles d'Anderson : **hypothèse à calibrer** (DGF, INRF). Les modèles Scott & Burgan saisis (GR2, SH5, TU5) sont marqués « à vérifier ».
- Le moteur IA n'apporte aucune connaissance nouvelle tant qu'il n'est pas entraîné sur des séries de périmètres observés algériens.
- Domaine limité à 30 km autour du feu ; résolution dégradée automatiquement au-delà de 360 × 360 cellules (signalé).
