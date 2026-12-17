# Rôles, ajout et modification des moyens (stations, postes de vigie, caméras, drones, moyens de lutte) – v0.20 / v0.21

## Qui peut faire quoi

| Rôle | Ajouter / modifier stations, postes de vigie, caméras | Drones | Saisir une observation | Importer des messages SYNOP | Importer la liste officielle des stations |
|---|---|---|---|---|---|
| Administrateur national | partout | oui | oui | oui | oui |
| Responsable de wilaya | **dans sa wilaya** (voisines : consultation seulement) | oui | oui | oui (stations de sa wilaya) | oui (stations de sa wilaya) |
| Opérateur de centre | non | non | oui | oui | non |
| Agent forestier | non | non | oui (bouton « Saisie ») | non | non |
| Responsable drones | non | **oui** | oui | non | non |
| Observateur de vigie | non | non | oui (signalement depuis un poste) | non | non |
| Analyste SIG | non | non | non | oui | oui |
| Expert scientifique | non | non | non | non | non |

« Saisie » sert à enregistrer une **observation météo** (température, humidité, vent, pluie) pour une station qui existe déjà. Ce n'est pas l'ajout d'une station. Seuls l'administrateur national et le responsable de wilaya peuvent ajouter une station.

**Changements de la v0.20 :**
- **Menu** : chacun ne voit plus que les rubriques autorisées. Avant, le menu affichait toutes les rubriques, même si les pages et le serveur refusaient ensuite l'accès.
- **Responsable drones** : sa permission de gérer les moyens a été remplacée par `drones.manage`. Il gère la flotte de drones, mais ne crée plus de stations, de postes de vigie ni de caméras.
- **Territoire** : la wilaya d'un nouveau moyen est déduite de ses coordonnées. Un compte de wilaya ne peut ajouter, modifier ou déplacer que les moyens de **sa** wilaya.
- **Points hors territoire** : quand les limites des wilayas sont chargées, un point à plus de 2 km de toute wilaya est refusé (en mer, à l'étranger, ou longitude saisie positive au lieu de négative).
- **Import de messages SYNOP** : il n'est plus ouvert aux agents. Il est réservé aux rôles qui gèrent les données, et limité au territoire pour les comptes de wilaya.

## Ajouter un poste de vigie ou une caméra

Menu **Moyens de surveillance et de lutte**, onglet **Postes de vigie** ou **Caméras**, bouton « + Nouveau… ».

- **Poste de vigie** : code, nom, organisme, coordonnées, altitude, rayon de visibilité, commune, personnel, moyen de liaison. Son champ de vision réel se calcule ensuite à partir du MNT (Administration → Référentiels et relief).
- **Caméra** : code, nom, organisme, type (visible, thermique, bispectrale), coordonnées, orientation, champ de vision, portée, résolution, protocole et adresse du flux. L'adresse du flux est **confidentielle** : elle est conservée, mais n'apparaît jamais dans les listes ni dans le journal d'audit. Les flux vidéo ne sont pas encore raccordés. Une détection de caméra crée une alerte à vérifier, jamais un incendie confirmé.

L'état de chaque poste ou caméra (opérationnel, maintenance, hors service) se change dans la liste.

## Modifier les attributs d'un moyen (v0.21)

Chaque ligne des onglets Stations météo, Postes de vigie, Caméras, Drones et Moyens de lutte a un bouton **Modifier**, qui ouvre la fiche pré-remplie. Seuls les champs changés sont enregistrés.

| Moyen | Attributs modifiables |
|---|---|
| Station météo | code, nom, organisme, type, numéro OMM, altitude, commune, mode d'acquisition, coordonnées |
| Poste de vigie | code, nom, organisme, altitude, rayon de visibilité, commune, personnel, moyen de liaison, coordonnées |
| Caméra | code, nom, organisme, type, orientation, champ de vision, portée, résolution, protocole et adresse du flux (remplacer ou effacer), coordonnées |
| Drone | organisme, type, modèle, télépilote, autonomie, portée, vitesse, caméras visible et thermique, base |
| Moyen de lutte | code, nom, type, organisme, base et ses coordonnées, effectif, capacité en eau, vitesse, téléphone |

Le code d'un drone ne se modifie pas : il relie le drone à sa passerelle de télémétrie.

Règles :
- Mêmes droits que pour l'ajout. Un compte de wilaya ne modifie que les moyens de **sa** wilaya : le bouton n'apparaît pas pour ceux des voisines, et le serveur refuse de toute façon.
- Un changement de coordonnées recalcule la wilaya. Un point hors du territoire, ou hors de sa wilaya pour un compte de wilaya, est refusé. Pour une station, la correction est inscrite dans l'historique des positions.
- Un code ou un numéro OMM déjà utilisé est refusé.
- Chaque modification est inscrite au journal d'audit, avec les valeurs avant et après. L'adresse du flux d'une caméra n'y figure jamais, et n'est jamais affichée : le champ « Nouvelle adresse » vide la laisse inchangée.

## La wilaya d'un moyen est déduite de ses coordonnées (v0.21.1)

On ne saisit pas la wilaya : la plateforme la déduit des coordonnées. Pendant la saisie, chaque formulaire (station, poste de vigie, caméra, drone, moyen de lutte, et leurs fiches de modification) affiche la wilaya où tombe le point. Il signale aussi les erreurs fréquentes :
- **longitude sans signe moins** : les wilayas à l'ouest du méridien de Greenwich (Tlemcen, Aïn Témouchent, Oran, Sidi Bel Abbès, Mascara, Saïda, Naâma, El Bayadh, Béchar, Tindouf, Adrar…) ont une longitude **négative**. Par exemple, Sidi Bel Abbès 60520 est à 35,2 N, −0,61667 ; avec +0,61667, le point tombe dans la wilaya de Tiaret. Le formulaire le signale quand le nom du moyen évoque une autre wilaya que celle trouvée ;
- **latitude et longitude inversées**, et **point hors d'Algérie**.

Pour corriger un moyen mal placé : bouton **Modifier**, puis corriger la longitude. La wilaya est recalculée, et pour une station, la correction est inscrite dans l'historique des positions.

## Ajouter toutes les stations synoptiques de l'ONM

Carte **Observations SYNOP** de l'onglet Stations météo, encadré « Ajouter les stations synoptiques depuis une liste officielle ».

1. Télécharger soi-même l'un de ces fichiers :
   - la liste des stations de la NOAA, `isd-history.csv` (ncei.noaa.gov, domaine public) ;
   - ou l'export CSV de WMO OSCAR/Surface (oscar.wmo.int), le registre des stations de l'OMM.
2. Choisir le fichier, puis cliquer sur **Aperçu**. La plateforme retient :
   - les stations **algériennes** ;
   - qui ont un **numéro OMM** ;
   - et qui sont **actives au cours des deux dernières années**.

   Pour chacune, elle affiche le numéro OMM, le nom, les coordonnées, l'altitude, la wilaya et l'action prévue (création, déjà présente, autre wilaya…). Rien n'est encore écrit.
3. Cliquer sur **Ajouter N station(s)**. Chaque station est créée avec :
   - son numéro OMM, qui lui sert aussi de code ;
   - ses coordonnées et son altitude ;
   - le type « Fixe (ONM) » et l'organisme ONM.

   Les observations SYNOP s'y relient ensuite automatiquement. Un réimport ne crée pas de doublon. L'option « mettre à jour les stations déjà présentes » remplace leurs coordonnées par celles du fichier.

**Limites :**
- Les coordonnées publiées par ces registres peuvent s'écarter de quelques centaines de mètres de la position réelle : elles sont à faire valider par l'ONM. L'aperçu indique l'écart avec une station déjà présente.
- Ces listes ne contiennent que les stations du réseau OMM. Les stations climatologiques ou automatiques propres à l'ONM, hors réseau international, n'y figurent pas : elles s'ajoutent par l'import habituel du référentiel « stations » (CSV avec code, nom, organisme, latitude, longitude, altitude, numéro OMM).

## Ce qui a été vérifié

Tests automatisés :
- menu de chaque rôle ;
- refus de création pour l'agent, l'observateur, l'opérateur et l'expert ;
- drones séparés des autres moyens ;
- création limitée à sa wilaya, et refus d'un point en mer ;
- modification d'un moyen d'une wilaya voisine refusée ;
- adresse de flux jamais renvoyée ;
- import de messages SYNOP refusé à un agent ;
- import d'une liste au format NOAA : pays, stations inactives, doublons de périodes, sans numéro OMM ; limité à sa wilaya ; sans doublon au réimport ;
- format OSCAR/Surface.

Le fichier NOAA du test est **construit** : le format est réel, mais deux stations sont fictives. Le menu de chaque compte de démonstration a aussi été vérifié dans le navigateur.

Non vérifié : un vrai fichier `isd-history.csv` ou une vraie export OSCAR/Surface, que l'environnement de développement ne peut pas télécharger. À contrôler à la première importation, grâce à l'aperçu.
