# Observations des stations synoptiques (SYNOP) – v0.19

Les stations synoptiques, comme celles de l'ONM (60520 Sidi Bel Abbès, par exemple), transmettent leurs **mesures** toutes les 3 heures dans le réseau de l'OMM, sous forme de messages SYNOP (code FM 12, « AAXX »). La plateforme les décode et les enregistre comme **observations**, la source qui sert au FWI observé.

Ce ne sont pas des données de modèle. Les prévisions Open-Meteo restent rangées à part, dans les prévisions.

## Mise en place

1. **Relier chaque station synoptique à son numéro OMM** (5 chiffres) :
   - à la création (Moyens → Stations → « Nouvelle station », champ « Numéro OMM ») ;
   - pour une station existante de type « Fixe (ONM) », avec le lien « + n° OMM » de la liste ;
   - par import du référentiel « stations », colonne `omm`, `wmo`, `wmo_id` ou `numero_omm`. Un code de station à 5 chiffres sert aussi de numéro OMM.
2. **Choisir la source des messages** (carte « Observations SYNOP » sous la liste des stations) :
   - **récupération automatique** auprès d'Ogimet, un service public qui republie les messages du réseau OMM. La plateforme fait une requête par bloc OMM (« 60 » pour l'Algérie) à chaque récupération, toutes les 3 h par défaut, avec une reprise des 30 dernières heures. Elle est désactivée par défaut : cocher « Récupérer automatiquement » et enregistrer, ou tester avec « Récupérer maintenant » ;
   - **import** d'un texte de messages : un bulletin transmis par l'ONM (« AAXX 16121 » suivi des messages terminés par « = »), ou des lignes au format Ogimet. Il faut indiquer l'année et le mois, car le message ne porte que le jour et l'heure. Les messages datés dans le futur sont refusés.

Usage d'Ogimet : il doit rester modéré, car le service bloque temporairement les demandes trop nombreuses. Pour un service officiel et garanti, la voie normale reste une convention avec l'ONM.

## Ce qui est décodé

| Groupe | Donnée |
|---|---|
| `YYGGiw` | Jour, heure, unité du vent (m/s ou nœuds) |
| `iRiXhVV` | Indicateur de précipitations (3 = aucune précipitation, 4 = non observée) |
| `Nddff` / `00fff` | Direction et vitesse du vent (00 = calme), converties en km/h |
| `1snTTT` | Température |
| `2snTdTdTd` / `29UUU` | Point de rosée, d'où l'humidité relative est calculée (formule de Magnus), ou humidité directement |
| `6RRRtR` (sections 1 et 3) | Cumul de précipitations et sa durée (1 à 24 h). 990 = traces, 991 à 999 = 0,1 à 0,9 mm |
| `7R24R24R24R24` (section 3) | Pluie des 24 h, en dixièmes de mm |
| `910ff` / `911ff` (section 3) | Rafale |

Les groupes de rayonnement qui suivent `55SSS` ne sont pas confondus avec la pluie. Chaque message brut est conservé (table `synop_reports`) : on peut toujours retrouver le message d'origine d'une observation.

Les observations passent par le contrôle qualité habituel, sont marquées `synop_ogimet` ou `synop_import`, et peuvent déclencher une relance de la propagation en cas de changement de vent.

## La pluie pour le FWI

Le FWI additionne la pluie des 24 h qui précèdent midi. Les messages SYNOP donnent des cumuls de durées différentes (6 h, 12 h, 24 h…) qui se recouvrent. Les additionner tels quels compterait la pluie plusieurs fois.

La plateforme range donc la pluie sur **une seule observation par jour, celle de 06 UTC**, avec le cumul de 06 UTC la veille à 06 UTC le jour même :
1. si le message de 06 UTC contient le groupe 24 h, c'est cette valeur ;
2. sinon, elle reconstitue une **chaîne de cumuls sans recouvrement** en remontant depuis 06 UTC. « Aucune précipitation » (iR = 3) vaut 0 depuis le message précédent, s'il date de 6 h au plus ;
3. s'il manque un maillon, la pluie reste **inconnue**, jamais remplacée par 0. Le compte rendu d'import ou de récupération indique les jours concernés.

Le FWI du jour utilise l'observation la plus proche de 11 UTC, c'est-à-dire midi en heure locale. Pour une station synoptique, c'est en général celle de 12 UTC (13 h locale), un écart d'une heure. La pluie retenue est celle de 06 UTC à 06 UTC, décalée de 5 h par rapport à la fenêtre théorique midi-midi. Ces deux approximations sont courantes en exploitation.

## « Pourquoi pas de FWI ? » (v0.19.1)

La page Danger, susceptibilité et risque montre, pour chaque station et pour un jour donné :
- l'observation retenue pour midi, ou ce qui lui manque ;
- la pluie des 24 h ;
- le FWI ;
- les prévisions reçues et le FWI prévu ;
- la raison en clair.

Une station qui ne reçoit que des prévisions (Open-Meteo) est signalée comme telle : le FWI demande des mesures.

Quand aucune mesure de pluie n'existe sur les 24 h, le FWI reste calculé avec une pluie de 0. Il est alors **signalé** dans le diagnostic, dans les données du FWI (`inputs.pluie`) et dans les limites de la carte de danger : « pluie inconnue, comptée 0 – FWI possiblement surestimé ». Avant la v0.19.1, ce remplacement par 0 n'était indiqué nulle part.

## API

- `GET /api/synop/etat` : réglages, état du connecteur, stations reliées et leur dernier message.
- `PUT /api/synop/reglages` (`settings.manage`) : `{ actif, url, intervalle_h, fenetre_h }`.
- `POST /api/synop/recuperer` (`settings.manage`) : récupération immédiate.
- `POST /api/synop/import` (`observations.create` ou `imports.run`) : `{ texte, annee, mois }`.
- `PATCH /api/resources/stations/:id/omm` (`resources.manage`) : `{ wmo_id }`.

## Ce qui a été vérifié

Tests automatisés :
- décodage de l'exemple de référence du format OMM ;
- cas particuliers : m/s, températures négatives, `29UUU`, vent ≥ 99, calme, traces, rafale, NIL, rayonnement ;
- bulletins à en-tête commun ;
- pluie 24 h par chaîne de cumuls de 6 h (6 mm), par groupe 24 h (8,5 mm), et inconnue quand un maillon manque ;
- un réimport ne crée pas de doublon ;
- FWI calculé avec le message de 12 UTC et cette pluie ;
- récupération auprès d'un serveur local qui imite le format des lignes Ogimet.

Les messages de la station 60520 utilisés dans les tests sont **construits** : le format est réel, les valeurs sont inventées.

Non vérifié :
- contre Ogimet lui-même, qui n'est pas joignable depuis l'environnement de développement ;
- sur de vrais messages algériens, dont les pratiques nationales de précipitations peuvent différer (heures des cumuls, groupe 24 h).

À contrôler à la mise en service : le premier « Récupérer maintenant » et la ligne « pluie 24 h établie » du compte rendu.
