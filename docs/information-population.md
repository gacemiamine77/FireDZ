# Information de la population et application citoyenne (v0.5, signalement avec boussole v0.8)

L'application Android citoyenne (« Feux Algérie », profil `citizen`) remplit trois fonctions :

1. **signaler un feu** : photo, position GPS lue à la demande, envoi différé hors réseau, suivi du signalement (depuis la v0.2) ;
2. **connaître le danger d'incendie du jour** dans les wilayas suivies, avec les conseils adaptés au niveau ;
3. **recevoir et appliquer les consignes en cas de feu** : se préparer, évacuer, se mettre à l'abri sur place, fin d'alerte.
   Elle indique aussi si l'on est dans la zone concernée, quel itinéraire suivre et vers quel point de rassemblement.

## Principes (non négociables)

| Principe | Mise en œuvre |
|---|---|
| Aucune alerte publique sans validation | Bulletins : préparés automatiquement, publiés seulement après validation par une personne habilitée (`notices.approve`). Ordres de mise en sécurité : rédacteur ≠ validateur (double validation) |
| Pas de position collectée | Le téléphone n'envoie que la **liste des wilayas suivies** (choisies par l'utilisateur). « Suis-je concerné ? » compare la position à la zone **sur le téléphone**. « Proposer ma wilaya » envoie la position une seule fois, dans le corps d'une requête POST, sans conservation ni journalisation. Aucune localisation en arrière-plan (permission Android bloquée) |
| Pas d'itinéraire inventé | La plateforme ne calcule aucun itinéraire : elle n'a pas de réseau routier de référence et l'avancée du feu est incertaine. Seuls les itinéraires **désignés par les autorités** sont affichés. Le lien Google Maps suit ces itinéraires (points de passage) |
| Pas de niveau présenté comme une probabilité | Niveaux en classes (Très faible → Très élevé), avec la méthode et la mention « ce n'est pas une prévision » |
| Lisible hors réseau | Les dernières données reçues (danger, ordres, itinéraires, conseils) sont conservées sur le téléphone, avec leur date |

## 1. Bulletin de danger par wilaya

1. **Préparation automatique.** Chaque jour, le cycle prépare un bulletin à partir de la dernière carte de danger météorologique (FWI), à l'étape `bulletin_danger`.
2. **Niveau d'une wilaya.** C'est la classe atteinte par le **90ᵉ centile** du FWI de ses cellules d'environ 5 km, autrement dit par au moins 10 % de son territoire. Les cellules sont rattachées aux wilayas par les communes.
3. **Réglages.** La statistique et le seuil de notification se règlent dans `app_settings.risk_bulletins`.
4. **Validation.** Une autorité valide le bulletin dans **Consignes → Bulletins de danger**.
5. **Publication.** Seules les wilayas de niveau « Élevé » ou plus déclenchent un message et une notification aux téléphones qui les suivent. Le niveau de toutes les wilayas reste consultable dans l'application.
6. **Remplacement.** Un nouveau bulletin validé pour le même jour remplace le précédent, dont les messages sont retirés.
7. **Limites.** Le calcul utilise la météo **observée** : aucune prévision n'est intégrée, faute d'API ONM. Les seuils de classes sont européens (EFFIS) et non calibrés pour l'Algérie.

## 2. Ordres de mise en sécurité

Les ordres se gèrent dans **Consignes → Mise en sécurité**, à partir d'un éditeur cartographique :

1. **Zone.** La dessiner, ou la proposer à partir du feu : dernier périmètre simulé, sinon observé, sinon point d'éclosion, plus un tampon. Une zone proposée est toujours à vérifier.
2. **Itinéraires désignés.** Les tracer ; chacun est relié à un point de rassemblement.
3. **Points de rassemblement.** Choisir des points existants ou en créer de nouveaux (table `assembly_points`).
4. **Textes.** Le titre et le message sont pré-remplis avec les conseils types, en français et en arabe, et restent modifiables.
5. **Contrôles automatiques.** Ils sont relancés à chaque enregistrement, à la soumission et à la validation :

   | Contrôle | Gravité |
   |---|---|
   | Évacuation sans itinéraire ni point | bloquant |
   | Point de rassemblement dans la zone (évacuation) | bloquant |
   | Itinéraire qui se termine dans la zone | bloquant |
   | Itinéraire traversant le **périmètre observé** d'un feu en cours | bloquant |
   | Itinéraire coupant un **périmètre simulé** à moins de 3 h | avertissement |
   | Itinéraire à moins de 500 m d'une alerte active | avertissement |
   | Point à moins de 500 m de la zone, itinéraire qui s'arrête loin de son point | avertissement |
   | Zone très étendue, zone hors communes chargées | avertissement |
   | Nombre d'enjeux recensés et de communes dans la zone | information |

6. **Soumission puis validation** par une autre autorité. Un responsable de wilaya ne peut valider que si la zone reste dans sa wilaya.
7. **Diffusion.** L'ordre est publié dans l'application et une notification part vers les téléphones qui suivent les wilayas touchées par la zone.
8. **Levée.** Lever l'ordre retire le message et diffuse automatiquement une « fin d'alerte ». L'ordre reste affiché comme levé pendant 24 h.

## 3. Dans l'application

| Onglet | Contenu |
|---|---|
| Signaler | Fumée et/ou flammes, position, **boussole de visée** et distance estimée (voir ci-dessous), photo, bouton d'appel au 14 |
| Sécurité | Ordres en vigueur, couleur et icône par consigne. Le bouton **Suis-je concerné ?** indique « dans la zone » ou la distance à la zone, l'itinéraire désigné le plus pertinent, le point de rassemblement (distance et direction) et un lien Google Maps qui suit l'itinéraire. Viennent ensuite les consignes « Que faire ? », les messages des autorités et les conseils permanents |
| Danger | Niveau du jour par wilaya suivie (couleur et libellé), conseils du niveau, méthode |
| Carte | Feux confirmés, zones de consigne, itinéraires désignés, points de rassemblement, position (affichée localement) |
| Suivi | Mes signalements |
| Réglages | Wilayas suivies (sélection libre ou « proposer ma wilaya »), vérification automatique de la position à la réception d'un ordre (désactivée par défaut), langue |

Notifications :

- **Push Expo/FCM** si `EXPO_PUSH_ENABLED=true` et qu'un projet EAS est configuré.
- **Sinon**, l'application interroge le serveur toutes les 3 min tant qu'elle est ouverte et affiche une notification locale, sans doublon avec le push.
- Toucher une notification d'ordre ouvre l'onglet Sécurité.

## Signalement avec direction et distance

Le témoin est rarement sur le feu : sa position GPS est celle de l'**observateur**. Pour situer le feu, l'écran « Signaler » propose une visée facultative.

**Sur le téléphone**

1. **🧭 Viser le feu avec la boussole.** L'utilisateur tient le téléphone à plat, le haut de l'écran pointé vers la fumée. La rose tourne en direct ; le cap (ex. « 62° NE ») et sa précision s'affichent.
2. **🎯 Fixer cette direction.** Si la boussole est peu précise, un message demande de s'éloigner des objets métalliques et de faire un « 8 ». Sans capteur, la direction peut être saisie en degrés (méthode « manuel »).
3. **Distance.** Classes larges avec repères visuels : < 500 m, 500 m–2 km, 2–5 km, 5–10 km, > 10 km. On peut aussi saisir une valeur en mètres ou choisir « Je ne sais pas ».

La boussole n'est écoutée que pendant la visée. Aucune position n'est suivie en continu.

**Sur la plateforme**

- **Position estimée.** Elle est calculée à partir de la direction et de la distance : milieu géométrique de la classe. L'incertitude combine l'étendue de la classe, l'erreur de cap (10° si la boussole est bonne, 15° si elle est moyenne, 25° si elle est faible, 20° en saisie manuelle) et la précision GPS.
- **Alerte.** Elle est placée sur la position estimée, avec cette incertitude. Sans distance, elle reste sur l'observateur avec une incertitude d'au moins 2 km, comme avant.
- **Triangulation.** La ligne de visée d'un témoin est croisée avec celles des autres témoins (autre adresse) et des vigies, sur les 90 dernières minutes et à moins de 30 km. Un croisement n'est retenu que si toutes ces conditions sont réunies :
  - angle entre les visées de 25° à 155° ;
  - croisement à plus de 300 m des deux observateurs ;
  - croisement compatible avec les distances annoncées ;
  - incertitude d'au plus 3 km.
  
  La triangulation reste une **estimation à vérifier**. Elle ne confirme pas un feu.
- **Carte, couche « Signalements publics ».**
  - L'étoile jaune marque l'observateur.
  - La flèche magenta indique la direction visée. Elle est en pointillés si la distance est inconnue (ligne de 15 km).
  - Le losange rouge et son cercle marquent la position estimée ± incertitude.
  - La fiche affiche : déclaré (fumée, flammes), direction, précision, distance, méthode d'estimation.

**Vérifié :** tests automatisés sur le calcul, la validation, l'API, la couche carte et la triangulation, y compris le rejet d'un faux croisement. Capture de la carte avec deux témoins qui se recoupent.

**Non vérifié :** la boussole n'a **pas** été essayée sur un vrai téléphone ; seuls la compilation et l'assemblage du bundle Android l'ont été. La précision réelle dépend du capteur et de l'utilisateur. Les erreurs de cap retenues sont des hypothèses prudentes, à ajuster avec des essais de terrain.

## 4. Contenus à faire valider

Les conseils de sécurité sont des **textes génériques à faire valider par la Protection civile** (`app_settings.public_guidance`) :

- par niveau de danger ;
- par consigne ;
- conseils permanents.

L'arabe a été rédigé avec soin mais doit être relu par un traducteur.

## 5. Ce qui a été vérifié

- **Tests automatisés (12)** sur l'API et sur la logique exécutée sur le téléphone, dans la bibliothèque partagée : appartenance à une zone (trous compris), distance au bord, itinéraire et point le plus proches, direction, lien de navigation, niveau au 90ᵉ centile.
- **Bulletins :** préparation, invisibilité avant validation, validation et ciblage des abonnés.
- **Contrôles bloquants des ordres :** point de rassemblement dans la zone, itinéraire qui finit dans la zone, itinéraire traversant un feu.
- **Diffusion des ordres :** double validation, diffusion ciblée par wilaya, levée et fin d'alerte.
- **Application Android :** compilation TypeScript et assemblage du bundle Android (`expo export`) réussis. Elle n'a **pas** été exécutée sur un téléphone ou un émulateur ici.
- **Notifications push :** non testées de bout en bout (projet EAS et FCM à configurer).

## 6. Fichiers

| Fichier | Contenu |
|---|---|
| `database/migrations/005_population.sql` | `assembly_points`, `safety_orders`, `safety_routes`, `safety_order_points`, `risk_bulletins`, abonnement multi-wilayas |
| `database/seed/04_population.sql` | Réglages des bulletins, conseils FR/AR |
| `shared/src/safety.ts` | Calculs locaux (zone, distance, itinéraire, navigation, niveaux) |
| `backend/src/population/` | `bulletins.ts`, `safety.ts` (contrôles, proposition de zone, ciblage) |
| `backend/src/modules/population.routes.ts` | API du personnel `/api/population/*` |
| `backend/src/modules/public.routes.ts` | `/api/public/danger`, `/safety`, `/guidance`, `POST /locate` |
| `frontend/src/pages/population/` | Bulletins, ordres, éditeur cartographique |
| `mobile/src/population.ts`, `mobile/src/screens/safety.tsx` | Application citoyenne |
| `database/migrations/008_report_sighting.sql` | Direction, distance, ligne de visée, position estimée des signalements |
| `shared/src/mobile.ts` (`sightingEstimate`, `DISTANCE_CLASSES`) | Calcul de la position estimée, identique téléphone / serveur |
| `mobile/src/compass.tsx` | Boussole de visée et choix de la distance |
| `backend/tests/sighting.test.ts` | Tests (9) |
