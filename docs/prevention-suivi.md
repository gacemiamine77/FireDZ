# Prévention, alerte et suivi des incendies en cours (v0.9)

La plateforme est organisée en trois volets opérationnels. Le menu latéral les regroupe ainsi :

| Volet | Pages | Rôle |
|---|---|---|
| **Prévention** | *Prévention et aide à la décision*, *Risque & modèles* | Avant le feu : où le risque est fort, ce qui y est exposé, ce qui y est surveillé, en combien de temps les moyens peuvent y arriver, et où les prépositionner |
| **Alerte** | *Alertes*, *Satellites* | Détection et vérification (inchangé) |
| **Suivi des incendies** | *Incendies en cours*, *Registre des incendies* | Pendant le feu : aléa, risque de propagation, enjeux menacés, eau, moyens engagés |

Les **moyens de lutte** sont gérés dans *Moyens de surveillance et de lutte → Moyens de lutte*, et aussi dans *Prévention → Registre des moyens de lutte*.

## 1. Prévention et aide à la décision

### Carte de référence

- **Choix automatique.** La carte de **risque** (danger × susceptibilité) est retenue si elle date de moins de 2 jours. Sinon, c'est la carte de **danger météorologique** (FWI) qui sert de référence.
- **Affichage.** Le bandeau indique toujours la carte retenue, sa date et la raison du choix.
- **Classes.** Ce sont des classes, pas des probabilités calibrées.

### Zones prioritaires

Les cellules de la grille nationale (environ 5 km) dont la classe atteint le seuil choisi (par défaut « Élevé ») sont enrichies par une seule requête PostGIS :

| Indicateur | Calcul |
|---|---|
| Enjeux exposés | Enjeux recensés à moins de `rayon_enjeux_km` (3 km) du centre de la cellule |
| Massif | Massif forestier référencé touchant la cellule |
| Surveillance | Champ de vision d'une vigie opérationnelle (calculé sur MNT s'il existe, sinon rayon théorique) ou secteur théorique d'une caméra opérationnelle |
| Point d'eau | Le plus proche, et sa distance |
| Délai d'intervention | Moyen de lutte disponible (ou prépositionné) le plus rapide. Délai = mobilisation + distance à vol d'oiseau × facteur de détour / vitesse moyenne. Pour les moyens aériens, pas de facteur de détour |
| Commune, wilaya | Limites communales chargées. Les cellules hors communes (mer, pays voisins) sont écartées |

**Indice de priorisation (explicable, non calibré)**

```
indice = poids_classe × (1 + poids_enjeu × nb_enjeux) × facteur_forêt × facteur_surveillance × facteur_délai
```

Les pondérations se trouvent dans `app_settings.prevention` et sont modifiables. Valeurs par défaut :

| Paramètre | Valeur par défaut |
|---|---|
| `poids_classe` | Élevé 1, Très élevé 2 |
| `poids_enjeu` | 0,5 |
| Facteur hors massif référencé | 0,3 |
| Facteur cellule non surveillée | 1,3 |
| Facteur délai supérieur à la cible (20 min) | 1,2 |

**Filtre « Massifs forestiers uniquement »** (coché par défaut). Il ne retient que les cellules qui touchent un contour de massif référencé. Tant que l'IFN complet n'est pas importé, il ne couvre que les massifs chargés.

**À l'écran**
- Indicateurs : cellules, surface, part surveillée, part atteinte dans le délai cible, point d'eau à moins de 5 km, enjeux.
- Carte : risque, cellules colorées selon l'indice, cellules non surveillées en pointillés, moyens, champs de vision, points d'eau, enjeux.
- Classement des communes ; cliquer une commune zoome sur la carte.
- Onglet **Synthèse par wilaya** : statistiques de la carte de référence pour chaque wilaya.

### Prépositionnement des moyens

1. **Proposition** (permission `deployment.propose` : opérateur, responsable de wilaya, analyste SIG, administrateur). Le calcul est une **couverture maximale gloutonne** :
   - **Moyens terrestres** : chaque moyen disponible peut être déplacé, au plus de `deplacement_max_km` (60 km) depuis sa base, vers le centre d'une cellule prioritaire. À chaque étape, on retient le couple (moyen, position) qui couvre le plus d'indice non encore couvert dans le délai cible. Un déplacement n'est proposé que s'il couvre au moins 10 % de plus que de rester à la base.
   - **Moyens aériens** : ils restent à leur base, et leur couverture est comptée d'emblée.
   - **Vérification** (option) : des zones de patrouille sont proposées pour les drones disponibles et les patrouilles au sol, sur les cellules prioritaires **non surveillées**. **Aucun vol n'est déclenché** : tout vol suit la procédure d'autorisation habituelle.
   - **Exclusions** : les moyens engagés sur un incendie ou indisponibles ne sont jamais proposés.
   - **Résultat** :
     - couverture « avant / après » (part de l'indice atteignable dans le délai cible) ;
     - trajets, zones couvertes, communes et enjeux concernés ;
     - avertissements (carte utilisée, limites, données de démonstration).
2. **Validation** (permission `deployment.validate` : responsable de wilaya, administrateur).
   - Les moyens à déplacer passent au statut **prépositionné**, à la position proposée.
   - Un plan déjà en vigueur sur le même périmètre (national ou wilaya) est clos, et ses moyens remis à leur base.
   - Un moyen devenu indisponible ou engagé entre-temps n'est pas déplacé, et le message le signale.
3. **Rejet** : motif obligatoire.
4. **Clôture** : les moyens prépositionnés par le plan retournent « disponible » à leur base.

**Carte nationale.** Le plan en vigueur s'affiche dans la couche *Plan de prépositionnement en vigueur*, et les moyens dans la couche *Moyens de lutte*.

### Registre des moyens de lutte

Types de moyens : CCF, colonne mobile, équipe de première intervention, patrouille, hélicoptère bombardier d'eau, avion bombardier d'eau, engin de terrassement.

| Information | Détail |
|---|---|
| Base | Position de rattachement |
| Position actuelle | Position où se trouve le moyen |
| Statut | `disponible`, `prepositionne` (fixé par un plan), `engage` (fixé depuis le suivi), `indisponible` |
| Caractéristiques | Effectif, capacité en eau, vitesse moyenne (sinon valeur par défaut du type) |

La création et la modification exigent la permission `units.manage` (responsable de wilaya, administrateur). Un moyen engagé ne peut pas être supprimé.

Le jeu de démonstration contient 35 moyens **fictifs**, marqués « démo » : CCF, équipes et patrouilles près des massifs, 4 colonnes mobiles, 2 hélicoptères et 1 avion.

## 2. Suivi des incendies en cours

**Liste (incendies actifs ou maîtrisés).** Pour chaque incendie : dernière surface observée, enjeux menacés, moyens engagés, âge de la dernière prévision.

**Tableau de situation d'un incendie**

| Bloc | Contenu |
|---|---|
| **Aléa** | Dernière observation météo de moins de 6 h à moins de 40 km : température, humidité, vent et sens, rafales, station, distance, âge. FWI, ISI et FFMC du jour. Classe de danger et de risque au point d'éclosion. Végétation déclarée, massif, essence et modèle de combustible. Dernier périmètre observé avec sa vitesse et sa direction de progression |
| **Risque de propagation** | Dernière simulation terminée : modèle, date, nombre d'hypothèses explicites. Pour chaque horizon : surface prévue, enveloppe d'ensemble maximale, portée maximale depuis l'éclosion. Mention permanente : **PRÉVISIONS du modèle, ne représentent pas des surfaces brûlées**. Avertissement si la simulation a plus de 2 h |
| **Enjeux** (moins de 10 km) | Classés en 5 niveaux : dans le périmètre observé ; atteint par le périmètre **prévu**, avec l'horizon ; atteinte possible (enveloppe) ; exposé (moins de 2 km) ; à surveiller. Forêt dans le périmètre prévu à l'horizon maximal. Points de rassemblement à moins de 500 m d'un périmètre simulé, avec un avertissement invitant à vérifier les consignes. Communes concernées |
| **Points d'eau** | À moins de 15 km |
| **Moyens** | Moyens engagés, que l'on peut désengager. Moyens disponibles les plus proches, avec délai estimé, que l'on peut engager (permission `fires.manage`). La position d'un moyen engagé n'est jamais supposée : elle reste la dernière déclarée |
| **Population et vérification** | Consignes en attente ou publiées pour cet incendie (double validation inchangée), missions de vérification |

**Carte de situation**
- Périmètre **observé** : aplat rouge.
- Périmètres **simulés** : pointillés violets, avec leur horizon.
- Enveloppes d'ensemble.
- Enjeux colorés selon leur niveau de menace.
- Points d'eau, moyens, zones et itinéraires de consigne.

## 3. Ce qui a été vérifié

- **Tests automatisés : 11 nouveaux** (`backend/tests/prevention.test.ts`). Ils couvrent :
  - le repli sur la carte de danger ;
  - le filtre forêt ;
  - les cellules en GeoJSON ;
  - les droits sur le registre ;
  - la proposition, dont il est vérifié qu'elle ne déplace rien et ne propose jamais un moyen engagé, et que le déplacement maximal est respecté ;
  - la validation, qui place les moyens à la position proposée ;
  - un second plan qui clôt le premier ;
  - la clôture, qui renvoie les moyens à leur base ;
  - la situation d'un incendie ;
  - un enjeu atteint par le périmètre prévu, avec son horizon ;
  - l'engagement et le désengagement, avec refus du double engagement et de la suppression d'un moyen engagé.
- **Écrans contrôlés par capture** : Prévention (carte, plan, registre) et Incendies en cours.

**Non vérifié ou à faire**
- Pas de réseau routier : les délais sont des estimations à vol d'oiseau.
- Pondérations non calibrées : elles sont à ajuster avec la DGF et la Protection civile.
- Les moyens réels restent à importer : pas de connexion aux systèmes de la Protection civile.
- Position des moyens engagés : saisie manuelle, ou télémétrie à brancher.
