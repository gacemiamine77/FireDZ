# Applications Android « Feux Algérie »

Une seule base de code React Native (Expo SDK 58, TypeScript) produit **cinq applications distinctes**, selon la variable `APP_PROFILE` :

| Profil | Application | Paquet Android | Écrans |
|---|---|---|---|
| `citizen` | Feux Algérie | dz.forets.feux.citoyen | Signaler (fumée/flammes, GPS sur demande, photo), Mes signalements (suivi), Carte, Consignes, Réglages |
| `forest-agent` | … – Agents | dz.forets.feux.agent | Alertes du secteur, Observation géolocalisée + photo, Missions, Carte |
| `lookout` | … – Vigies | dz.forets.feux.vigie | Grands boutons fumée/flammes, visée par la boussole, distance, visibilité |
| `drone-operator` | … – Drones | dz.forets.feux.drone | Missions validées, démarrage, photos géolocalisées, relevé GPS du contour du feu, résultat |
| `management` | … – Responsables | dz.forets.feux.responsable | Synthèse, alertes prioritaires, incendies actifs, cartes de danger et de risque |

Le code commun (types, règles de validation identiques au serveur, profils) vient de `../shared`.

## Icônes des applications (v0.23)

Chaque application a sa propre icône, dans la couleur de son profil (`shared/data/mobile_profiles.json`) :

| Application | Icône |
|---|---|
| Feux Algérie (citoyens) | flamme |
| Agents | agent forestier au chapeau, et un pin |
| Vigies | poste de guet sur sa colline |
| Drones | quadricoptère vu de dessus |
| Responsables | bouclier et flamme |

Les images sont dans `assets/profils/<profil>/` : icône classique, icône adaptative Android (avec sa version
monochrome pour les icônes à thème d'Android 13 et plus), petite icône de notification. L'écran de démarrage affiche
le pictogramme sur la couleur de l'application (plugin `plugins/withSplashProfil.js`). Pour modifier un pictogramme,
éditer puis relancer `python3 scripts/dessiner_icones.py` (dépendance : `pip install cairocffi`). `assets/profils/apercu.png`
montre les cinq icônes. `construire-apk.bat` les prend en compte automatiquement : `expo prebuild --clean` est relancé
pour chaque profil.

## Fonctionnement hors connexion
- Chaque signalement ou observation est d'abord écrit dans une **file SQLite locale**, avec un identifiant `client_uuid`. Les photos sont copiées dans le stockage permanent de l'application.
- La transmission est automatique dès le retour du réseau (NetInfo). L'état de chaque élément est affiché : en attente, transmis, rejeté, conflit.
- **Idempotence** : un élément renvoyé (coupure pendant l'envoi) ne crée jamais de doublon côté serveur.
- **Conflits** : le serveur fait foi. Par exemple, une mission déjà clôturée par un autre agent est signalée « conflit » avec l'état serveur.

## Notifications
- **Push** (Expo, qui utilise Firebase Cloud Messaging sur Android) si `EAS_PROJECT_ID` est défini et si le serveur a `EXPO_PUSH_ENABLED=true`.
- **Mécanisme alternatif** sans push : les consignes publiques sont interrogées toutes les 5 minutes, avec une notification locale à chaque nouveau message.
- Les consignes destinées à la population ne sont diffusées qu'après **double validation** dans la plateforme.

## Vie privée
- Localisation **au premier plan uniquement**, demandée lors d'une action explicite (signaler, observer). `ACCESS_BACKGROUND_LOCATION` est bloquée dans le manifeste.
- Le téléphone saisi par un citoyen est facultatif et n'est visible que des personnels habilités.

## Lancer en développement
```bash
cd mobile
npm install
APP_PROFILE=citizen API_URL=http://<IP-du-serveur>:4000 npx expo start      # puis Expo Go ou émulateur Android
npm run start:vigie     # etc. : start:agent, start:drone, start:responsable
npm run typecheck
```
Depuis l'émulateur Android, la machine hôte est joignable à l'adresse `http://10.0.2.2:4000` (valeur par défaut).

## Produire les APK / AAB

### Sous Windows, gratuitement, sur votre PC (recommandé)
Prérequis : Android Studio (il fournit Java et le SDK Android) et Node.js 20 ou plus. Garder la structure du projet : `shared` à côté de `mobile`.

1. **Fermer Android Studio** s'il a le dossier `mobile\android` ouvert, car le script régénère ce dossier.
2. Dans l'Explorateur, double-cliquer sur `mobile\construire-apk.bat`, ou dans cmd :
   ```
   cd /d D:\...\mobile
   construire-apk.bat              :: application citoyenne
   construire-apk.bat lookout      :: un autre profil
   construire-apk.bat tous         :: les 5 applications
   ```
3. Le script demande l'**adresse du serveur** vue par les téléphones (https pour la diffusion). On peut aussi l'écrire une fois pour toutes en haut du fichier, ligne `set "API_URL="`.
4. **Premier lancement :** le script crée la clé de signature `feux-algerie.jks` et le fichier `signature.properties`. Ce fichier contient le mot de passe : il ne faut pas le partager. Le mot de passe ne doit pas contenir de `!`. **Sauvegardez la clé et le mot de passe** : toutes les mises à jour doivent être signées avec la même clé.
5. Les APK arrivent dans `mobile\apk\` (`FeuxAlgerie-citizen-0.8.0.apk`, …). La première compilation prend 10 à 20 minutes.

Le script :

- installe les dépendances (`npm install`) si besoin ;
- génère le projet Android natif (`npx expo prebuild`, dossier `android`) ;
- compile avec Gradle (`gradlew.bat assembleRelease`) ;
- signe avec votre clé, via le plugin `plugins/withReleaseSigning.js` ;
- copie l'APK.

**Ouvrir dans Android Studio.** Le dossier `mobile` est un projet Expo, sans Gradle. Le projet Android est le sous-dossier **`mobile\android`**, créé par le script ou par `npx expo prebuild -p android`. Ouvrez ce sous-dossier : *File > Open > mobile\android*. Un build lancé depuis Android Studio reprend le profil et l'adresse du dernier passage du script (fichier `compilation.json`). Pour une autre application, relancez le script.

**Adresses en `http://`.** Android interdit le trafic non chiffré dans une application « release ». Le script l'autorise automatiquement si l'adresse commence par `http://`, pour les essais sur le Wi-Fi local seulement.

### Adresse du serveur
- **À la compilation** : `API_URL` (en haut de `construire-apk.bat`, ou variable d'environnement), mémorisée dans `compilation.json`. C'est l'**adresse d'origine**.
- **Dans l'application** (*Réglages → Serveur de la plateforme*, et sur l'écran de connexion des applications professionnelles) :
  1. Saisir la nouvelle adresse.
  2. **Tester la connexion** : le serveur doit répondre comme la plateforme (`/api/health`).
  3. **Enregistrer**. La session est fermée et les données en cache sont effacées. Les signalements en attente sont conservés et transmis au nouveau serveur.
  4. Si besoin, **revenir à l'adresse d'origine**.
- **Application citoyenne** : le changement n'est possible qu'avec le code `CONFIG_PIN` fixé à la compilation. S'il est vide, ce qui est le réglage recommandé, l'adresse ne peut pas être changée par le public : c'est une protection contre le détournement des signalements vers un faux serveur. Le code est contenu dans l'APK : c'est un frein, pas une protection forte.
- Les adresses `http://` ne sont acceptées que si l'APK a été compilé avec une adresse `http://` (essais). Sinon, `https://` est obligatoire.

### Avec EAS (service Expo, 15 builds Android gratuits par mois)
Il faut un compte Expo, puis `npx eas init`, ce qui renseigne `EAS_PROJECT_ID`.
```bash
npm run build:citoyen:apk     # APK d'installation directe (tests)
npm run build:citoyen:aab     # Android App Bundle (Google Play)
```
Adapter `API_URL` dans `eas.json` (profil `base`) à l'adresse HTTPS du serveur de production.

## État de vérification (honnête)
- ✅ Vérification des types (`tsc`) et **assemblage du bundle Android par Metro** (762 modules, bytecode Hermes) pour les profils citoyen et vigie.
- ✅ API mobile côté serveur couverte par des tests d'intégration : synchronisation idempotente, conflits, médias, trajectoires GPX, jetons push.
- ✅ `expo prebuild` (génération du projet Android, plugin de signature inclus) vérifié ; le script `construire-apk.bat` n'a pas pu être exécuté ici (pas de Windows ni de SDK Android).
- ❌ **Aucun APK/AAB n'a été produit** et **aucun test sur appareil Android réel** n'a été fait : l'environnement de développement ne dispose ni du SDK Android ni de l'accès aux serveurs de compilation EAS. Ces essais sont indispensables avant diffusion.
- Intégration aux SDK des constructeurs de drones (DJI, etc.) : non réalisée. L'application gère les missions, photos et relevés GPS, et la plateforme importe les trajectoires GPX/CSV exportées par les logiciels de pilotage.


## Application citoyenne – onglets (v0.5)

Signaler · Sécurité (consignes en vigueur, « Suis-je concerné ? », itinéraire désigné, point de rassemblement) · Danger (niveau du jour des wilayas suivies) · Carte · Suivi · Réglages (wilayas suivies).
La position n'est jamais envoyée pour savoir si l'on est dans une zone : le calcul est fait sur le téléphone. Détails : `docs/information-population.md`.
