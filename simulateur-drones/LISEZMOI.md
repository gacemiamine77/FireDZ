# Simulateur de drones – plateforme « Surveillance des feux de forêt »

Le simulateur fait voler des drones **fictifs** sur une carte et envoie à la plateforme, par son API machine :

- les **positions** : toutes les 2 s par défaut, avec altitude, batterie, vitesse et cap ;
- des **photos** de synthèse, visibles ou thermiques, prises à la demande de la plateforme ou spontanément ;
- un **flux vidéo** à faible cadence : des images successives, environ 1 par seconde.

Tout est marqué **« SIMULÉ »** dans la plateforme : badge, trajectoire violette en pointillé, et filigrane « IMAGE SIMULÉE – NON RÉELLE » sur chaque image. Le simulateur ne pilote aucun drone réel.

## Prérequis

- Node.js 18 ou plus récent. C'est le même que pour la plateforme ; aucune installation `npm` n'est nécessaire.
- La plateforme v0.7 ou plus récente, démarrée (`npm run dev`).

## Démarrage

```
cd C:\forestal\fireAL\simulateur-drones
node server.mjs
```

Ouvrir ensuite **http://localhost:4100** dans le navigateur.

## Première utilisation

1. **Créer une clé dans la plateforme.** Aller dans *Administration → Clés d'API → Créer une clé*.
   - Portée : « Positions / trajectoires de drones ».
   - Codes autorisés : par exemple `DEMO-DRN-01`. Laisser vide pour tous les drones.
   - Copier la clé : elle n'est affichée qu'une fois.
2. **Connecter le simulateur.** Saisir l'adresse de la plateforme (`http://localhost:4000`) et la clé, puis **Enregistrer** et **Tester**. Le message attendu est « Connexion réussie ».
3. **Déclarer le drone.** Saisir son code, qui doit exister dans *Moyens de surveillance → Drones* de la plateforme, puis **Ajouter**.
4. **Faire voler le drone.**
   - Choisir **📍 Placer** puis cliquer sur la carte pour définir la base.
   - Cliquer **▶ Envoyer**.
   - Choisir **➜ Aller ici** ou **⟳ Orbiter ici**, puis cliquer sur la carte.
5. **Allumer un feu.** Choisir **🔥 Feu simulé** et cliquer sur la carte. Le feu grandit avec le temps et sa fumée part sous le vent. La caméra le voit quand le drone le survole ; augmenter l'altitude élargit le champ.
6. **Lancer la vidéo.** Cliquer **🎥 Vidéo**.

## Flotte du territoire et ordres de mission (v0.10)

Le simulateur peut jouer le rôle du **poste de pilotage d'une wilaya**.

1. **Créer une clé territoriale.** Dans *Administration → Clés d'API*, choisir la portée « Positions / trajectoires de drones » et, dans **Territoire (wilayas)**, la ou les wilayas concernées (ex. 23 Annaba).
2. **Charger la flotte.** Au démarrage, ou avec **⟳ Charger la flotte du territoire**, le simulateur affiche :
   - tous les drones de ces wilayas, à leur position connue (ou à leur base) ;
   - le contour du territoire (tirets bleus) ;
   - les incendies actifs et leur dernier périmètre (orange) ;
   - les alertes ouvertes (losanges jaunes).

   Les drones hors du territoire de la clé sont retirés : la plateforme les refuserait.
3. **Recevoir les ordres.** Toutes les 5 s, le simulateur interroge `GET /api/telemetry/commands`. N'y figurent **que les missions validées** dans la plateforme :
   - vérification d'une alerte (*Alertes → mission de vérification*) → « reconnaissance et photographie » ;
   - suivi d'un incendie en cours (*Incendies en cours → Demander un suivi par drone*) → « orbite et photographie ».

   Une mission proposée mais pas encore validée n'arrive jamais ici.
4. **Exécution simulée.** Si « Exécuter automatiquement » est coché, sinon avec le bouton **▶ Exécuter (simulé)**, le drone :
   - décolle et se rend sur la cible ;
   - orbite à la distance demandée (portée au-delà du périmètre connu si nécessaire) pendant la durée demandée ;
   - envoie ses positions et une photo thermique **SIMULÉE** à l'intervalle demandé (rattachée à la mission) ;
   - rentre à la base.

   À chaque étape, il déclare son avancement à la plateforme : `recue`, `en_route`, `sur_zone`, `retour`, `terminee_drone`. Ces étapes s'affichent dans la fiche de l'incendie ou de l'alerte (« drone : sur zone… »).
   - **Refuser** déclare `refusee`.
   - **⌂ Abréger et rentrer** déclare un retour anticipé.
5. **Interruption.** Si la mission est close ou annulée dans la plateforme, l'ordre devient « interrompre et rentrer » et le drone rentre aussitôt.
6. **Accélération.** Les options × 5 et × 20 accélèrent le vol, la batterie et la durée d'orbite, pour une démonstration.

Ce qui reste **humain** :
- le résultat d'une vérification (feu confirmé ou non) est saisi par un opérateur dans la plateforme ;
- la clôture d'un suivi est décidée dans la plateforme.

Pour un drone réel, un ordre validé n'est qu'une **demande au télépilote** : il ne déclenche aucun décollage.

## Dans la plateforme

- **Moyens de surveillance → Drones.** Le drone apparaît « ● en direct » avec le badge **SIMULÉ**. Le bouton **📷 Caméra** ouvre :
  - le flux vidéo ;
  - les boutons « Demander une photo » et « Photo thermique ». La demande est prise par le simulateur dans les 3 s ;
  - la galerie des photos.
- **Carte nationale.** La couche « Trajectoires de drones » affiche le tracé en violet pointillé, marqué « (SIMULÉ) ».

## Fonctions du simulateur

| Fonction | Détail |
|---|---|
| Vol | aller à un point, orbite de 300 m, trajet à plusieurs points, stationnaire, retour base |
| Ordres de mission | flotte du territoire de la clé, ordres validés (vérification, suivi d'incendie), exécution simulée, compte rendu d'avancement |
| Batterie | se vide selon l'autonomie réglée ; retour automatique à 20 % |
| Plusieurs drones | un par code ; chacun a son envoi et sa vidéo |
| Caméra | paysage de synthèse calculé à partir des coordonnées (forêt, maquis, sol nu, pistes), feux et fumées ; mode thermique |
| Hors connexion | les positions sont gardées en tampon puis renvoyées |
| Mémoire | drones et feux sont conservés dans le navigateur ; la clé est conservée dans `config.json` sur ce PC |

## Limites

- Le « flux vidéo » est une suite d'images JPEG, environ 1 par seconde. Une vraie vidéo (RTSP, WebRTC) demanderait un serveur vidéo dédié.
- Les images ne sont pas réalistes : elles servent à tester la chaîne de transmission, l'affichage et les demandes de photo.
