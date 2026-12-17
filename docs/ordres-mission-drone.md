# Ordres de mission drone (v0.23)

## Qui fait quoi

| Étape | Qui | Où | Ce qui se passe |
|---|---|---|---|
| 1. Demande | Responsable de wilaya (ou centre de surveillance, administrateur national) | Moyens › Drones › « Nouvel ordre de mission », ou Alerte › « Demander un drone » | Objectif, zone ou cible, priorité, créneau souhaité, consignes. **Le demandeur ne choisit pas l'appareil.** |
| 2. Affectation ou refus | Responsable des drones | Moyens › Drones › « Affecter… » / « Refuser… » | Choix du drone (parmi ceux qui peuvent atteindre la zone) et du télépilote. Trois confirmations obligatoires : autorisations, météo, déconfliction aérienne. Un refus doit être motivé. |
| 3. Vol | Télépilote | Application Android « Drones » (ou plateforme web) | Il décide du décollage, pilote, prend des photos et saisit le résultat. |
| 4. Résultat | Télépilote | idem | Le demandeur est prévenu. |

**La plateforme n'envoie aucune commande au drone.** Un ordre affecté est seulement transmis au télépilote
(application Drones, notification sur son téléphone) et, s'il en existe une, à la passerelle du poste de pilotage
(`GET /api/telemetry/commands`). Le décollage reste la décision du télépilote, selon ses autorisations et ses procédures.

## Trois types de mission

| Type | Cible | Résultats possibles |
|---|---|---|
| **Reconnaissance de zone** (surveillance de la forêt, sans alerte) | une zone dessinée sur la carte ou un massif forestier (son enveloppe) ; au plus 300 km² par ordre | « Rien à signaler » ; « Départ de feu repéré » (avec sa position) |
| **Vérification d'alerte** | une alerte ouverte | « Feu confirmé », « Pas de feu », « Indéterminé » : met à jour le statut de l'alerte, comme avant |
| **Suivi d'incendie** | un incendie actif (dernier périmètre observé) | clôture avec compte rendu |

« Départ de feu repéré » pendant une reconnaissance crée une **observation de source « drone »** transmise au moteur
d'alertes : il en résulte une **alerte à vérifier**, jamais un incendie confirmé. Dans l'application, la position est
celle du drone (télémétrie de moins de 5 minutes) ou, à défaut, celle du téléphone du télépilote. Sur la plateforme web,
le télépilote clique l'emplacement sur la carte.

## Le choix du drone

Pour chaque drone du territoire du responsable des drones, la plateforme calcule les mêmes contrôles que pour une
vérification d'alerte :
- distance au rayon d'action ;
- autonomie : aller-retour plus le temps passé sur la zone (20 min par défaut pour une reconnaissance, 10 pour une
  vérification, 30 pour un suivi), avec 20 % de réserve ;
- batterie ;
- zones aériennes réglementées traversées par le trajet direct ;
- vent mesuré à moins de 30 km.

Un drone non adapté est affiché avec la raison et ne peut pas être affecté. Le calcul est indicatif : il ne remplace
pas la préparation du vol par le télépilote.

## Le télépilote

Nouveau rôle **« Télépilote de drone »** (`telepilote`) : il voit les alertes, les incendies et les moyens, et seulement
les missions qui lui sont affectées. Il peut déclarer le décollage, ajouter des photos et saisir le résultat de ses
missions. Il ne peut ni demander, ni affecter, ni refuser un ordre.

Le responsable des drones peut aussi se désigner lui-même, ou saisir le nom d'un télépilote qui n'a pas de compte.
Dans ce cas, la mission n'apparaît dans aucune application Drones et son résultat est saisi sur la plateforme web.

Compte de démonstration : `telepilote@demo.dz` (wilaya de Tizi Ouzou), mot de passe `Demo!2026`. Un ordre de
démonstration « à affecter » est créé à 4 km de la base du drone DEMO-DRN-01.

## Application Android « Drones »

Pour chaque mission affectée, l'application affiche :
- l'objet, le type, la priorité, le créneau et les consignes ;
- le drone et le centre de la zone ;
- le nom du demandeur.

Elle propose :
- « Décollage (ma décision) », après un rappel de vérifier autorisations, météo et espace aérien ;
- les photos et le compte rendu ;
- les résultats propres au type de mission.

Tout fonctionne hors connexion : les actions sont envoyées au retour du réseau. Le responsable des drones voit aussi
les ordres « à affecter » ; l'affectation elle-même se fait sur la plateforme web.

## Qui confirme l'alerte après un vol de vérification (v0.24)

**Le télépilote rend un constat ; la wilaya décide.**

1. Pendant le vol, les photos du drone arrivent dans la mission :
   - photos prises par la passerelle du poste de pilotage, ou sur demande (« Demander une photo ») ;
   - photos prises avec l'application Drones.

   Le flux vidéo à faible cadence (1 à 2 images par seconde) s'affiche en direct.
2. Le demandeur est prévenu des nouvelles photos, sur la plateforme et sur le téléphone du responsable de wilaya.
   Ce n'est pas à chaque photo : au plus une notification toutes les 5 minutes par mission, car une photo toutes les
   30 s noierait les autres notifications.
3. À la fin du vol, le télépilote saisit son **constat** : feu vu, pas de feu ou indéterminé, avec un compte rendu.
   **L'alerte n'est pas confirmée pour autant** : elle reste « en cours de vérification ». Le responsable de wilaya et
   l'opérateur du centre reçoivent une notification prioritaire : « Constat du télépilote : FEU VU – alerte … à
   confirmer ou infirmer ».
4. Le responsable de wilaya, ou l'opérateur du centre, ouvre le **dossier de l'alerte**. Sous « Vérification », il
   trouve le constat, le flux en direct (si le drone vole encore), les photos de la mission, et trois boutons :
   - **Confirmer l'incendie** : l'alerte est confirmée et le bouton « Ouvrir un dossier incendie » apparaît ;
   - **Infirmer** (commentaire obligatoire) : l'alerte est non confirmée ;
   - **Nouvelle vérification** (commentaire obligatoire) : l'alerte attend une autre vérification.

   La décision peut différer du constat. Elle est nominative, horodatée, et inscrite dans l'historique de l'alerte et
   dans le journal d'audit.
5. Les mêmes photos et les mêmes boutons sont dans l'application **Responsables**, onglet « Drones ». La décision
   y demande une connexion au réseau.

Qui décide : les comptes qui ont le droit de changer le statut d'une alerte (`alerts.update_status`), c'est-à-dire le
responsable de wilaya, l'opérateur du centre et l'administrateur national. Le télépilote et le responsable des drones
ne décident pas. Si une personne qui a ce droit saisit elle-même le résultat (par exemple un responsable de wilaya qui
pilote), sa saisie vaut décision. Si quelqu'un change le statut de l'alerte directement, le constat en attente est
classé.

Ce circuit concerne les vérifications **par drone**. Pour un agent forestier envoyé à pied, son résultat met toujours
à jour l'alerte directement, comme avant.

### Conservation des photos

Le disque du serveur est effacé à chaque redémarrage sur Render, et l'offre gratuite redémarre après 15 minutes
d'inactivité. Chaque photo de mission est donc aussi **copiée dans la base** (table `media_blobs`). Paramètre
`stockage_medias` : 150 Mo au total et 3 Mo par photo par défaut. Au-delà, la photo reste seulement sur le disque :
elle s'affiche tant que le serveur ne redémarre pas, puis « Photo perdue ». La vidéo n'est pas conservée : seule la
dernière image du flux est gardée en mémoire.

## API

| Méthode | Chemin | Droit |
|---|---|---|
| `POST` | `/api/missions/ordres` | `missions.propose`, limité à sa wilaya |
| `GET` | `/api/missions?ordres=1&status=demandee,validee,en_cours` | `alerts.read` (le télépilote ne voit que ses missions) |
| `GET` | `/api/missions/:id/affectation` | `drones.manage` : drones possibles et télépilotes |
| `POST` | `/api/missions/:id/affecter` | `drones.manage` et `missions.validate` |
| `POST` | `/api/missions/:id/refuser` | idem, motif obligatoire |
| `POST` | `/api/missions/:id/start`, `/result`, `/close` | `missions.record_result` ; le télépilote seulement pour ses missions |
| `GET` | `/api/missions/massifs` | `missions.propose` : massifs du territoire et surface survolée |
| `GET` | `/api/missions/:id/images` | `alerts.read` : photos de la mission (drone et application) |
| `POST` | `/api/missions/:id/constat` | `alerts.update_status` : `{decision: confirmer \| infirmer \| reverifier, commentaire}` |

Pour la passerelle du poste de pilotage, l'ordre d'une reconnaissance a l'action `balayer_la_zone_et_photographier`. Il
porte la zone, le nom du télépilote, la priorité, les consignes et le créneau. Le simulateur de drones l'exécute par
une orbite qui couvre la zone.

## Limites

- Le choix du drone repose sur les caractéristiques déclarées (rayon, autonomie, batterie) et sur une distance à vol
  d'oiseau. Le relief, les obstacles et les autorisations réelles ne sont pas vérifiés par la plateforme : c'est
  l'objet des trois confirmations.
- La zone d'un massif est son enveloppe convexe. Elle peut couvrir des terrains hors forêt.
- Les notifications sur téléphone ne partent que si le service de notifications est configuré
  (`EXPO_PUSH_ENABLED`). Sinon, l'application Drones actualise la liste toutes les minutes.
