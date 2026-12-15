# Déploiement sur Render (application) et Neon (base de données) depuis GitHub

| Élément | Hébergeur | Rôle |
|---|---|---|
| Base PostgreSQL + PostGIS | **Neon** (neon.tech) | Base de données |
| `fire-dz` | Render, Web Service Node | API, interface web et temps réel, servis à la **même adresse** |
| `fire-dz-science` | Render, Web Service Python | Moteur scientifique (facultatif), protégé par un jeton partagé |

Le fichier `render.yaml` (Blueprint) à la racine du dépôt décrit les deux services Render.

Au démarrage, `fire-dz` lance `db:deploy`, qui ne supprime jamais rien :
1. il applique les migrations ;
2. si la base est vide, il charge les référentiels (et le jeu de démonstration si `SEED_DEMO=true`) ;
3. il crée le premier administrateur à partir de `ADMIN_EMAIL` et `ADMIN_PASSWORD`.

## 1. Publier le code sur GitHub
1. Créez un dépôt **privé** sur github.com (par exemple `fire-dz`).
2. Dans le dossier du projet, exécutez :
   ```
   cd /d D:\forestal\fireAL
   git init
   git add .
   git commit -m "Plateforme feux de forêt v0.9"
   git branch -M main
   git remote add origin https://github.com/<votre-compte>/fire-dz.git
   git push -u origin main
   ```
3. **Vérifiez qu'aucun secret n'est parti.** Le `.gitignore` exclut `.env`, `*.jks`, `mobile/signature.properties`, `backups/` et `uploads/`. Si un de ces fichiers apparaît dans GitHub, supprimez-le du dépôt et changez le secret concerné.

## 2. Créer la base sur Neon
1. Sur neon.tech, créez un projet :
   - **Postgres 16 ou 17** ;
   - région **AWS Europe Central (Frankfurt)**, la même que les services Render, pour une faible latence.
2. Rien d'autre à installer. Les extensions nécessaires (`postgis`, `pgcrypto`, `unaccent`) sont disponibles sur Neon et sont créées automatiquement par la première migration.
3. Dans *Connect*, copiez la chaîne de connexion :
   - **désactivez « Connection pooling »**, pour obtenir l'adresse directe, sans `-pooler` dans le nom d'hôte ;
   - remplacez `sslmode=require` par `sslmode=verify-full`, ce qui évite un avertissement de la bibliothèque `pg` ;
   - vous pouvez retirer `&channel_binding=require`.

   Exemple :
   ```
   postgresql://neondb_owner:MOTDEPASSE@ep-xxxx-xxxx.eu-central-1.aws.neon.tech/neondb?sslmode=verify-full
   ```
4. Gardez cette chaîne secrète. Elle se colle uniquement dans Render (`DATABASE_URL`) ou dans votre `.env` local, **jamais dans GitHub**.

Le volume de données tient largement dans la formule gratuite. Une base complète avec les 1 540 communes et le jeu de démonstration occupe environ 30 Mo.

## 3. Créer les services sur Render
1. Sur render.com : *New → Blueprint*, puis connectez GitHub et choisissez le dépôt. Render lit `render.yaml`.
2. Renseignez les valeurs demandées :
   - `DATABASE_URL` : la chaîne Neon de l'étape 2 ;
   - `ADMIN_EMAIL` et `ADMIN_PASSWORD` (12 caractères minimum) pour le premier administrateur ;
   - `SCIENCE_URL` : `https://fire-dz-science.onrender.com`. Si Render a attribué une autre adresse au moteur, corrigez la valeur ensuite dans *fire-dz → Environment*.
3. Cliquez sur *Apply*. La première construction prend 5 à 10 minutes, et un peu plus pour le moteur Python.
4. Ouvrez `https://fire-dz.onrender.com` (ou l'adresse affichée) et connectez-vous avec l'administrateur.
5. Ensuite :
   - **supprimez `ADMIN_PASSWORD`** dans *Environment* ;
   - pour une utilisation réelle, mettez `DEMO_MODE=false` et `SEED_DEMO=false` **avant** le premier démarrage.

## 4. Applications Android
Compilez les APK avec l'adresse Render :
```
set "API_URL=https://fire-dz.onrender.com"
```
Mettez cette ligne en haut de `construire-apk.bat`. Les APK déjà installés peuvent aussi changer d'adresse : *Réglages → Serveur de la plateforme*.

## 5. Limites des formules gratuites (à connaître avant un usage réel)

| Limite | Conséquence | Solution |
|---|---|---|
| Neon gratuit : 1 Go de stockage par projet, sans limite de durée | Suffisant pour la plateforme ; au-delà, les écritures sont refusées | Plan Neon « Launch », facturé à l'usage |
| Neon gratuit : la base s'endort après 5 min sans requête (non désactivable) et se réveille en quelques centaines de millisecondes | Première requête légèrement plus lente | Plan payant pour désactiver la mise en veille |
| Neon gratuit : 100 heures de calcul (CU-heures) par mois et par projet | Le cycle automatique toutes les 15 min réveille la base, ce qui reste dans l'enveloppe à la taille minimale (0,25 CU). Si la limite est atteinte, la base est suspendue jusqu'au mois suivant | Régler l'autoscaling à 0,25–1 CU ; plan payant pour la production |
| Service gratuit **mis en veille après 15 min** sans visite, environ 1 min pour redémarrer | Le cycle automatique (FWI, cartes, bulletins) et la surveillance satellitaire s'arrêtent pendant la veille ; la première requête est lente | Plan payant « starter » pour `fire-dz` |
| Pas de disque persistant en gratuit | **Photos et fichiers téléversés perdus** à chaque redémarrage ou déploiement | Disque persistant (payant) monté sur `UPLOAD_DIR`, ou stockage objet |
| Moteur scientifique : 512 Mo de mémoire | Simulations d'ensemble et entraînement IA trop lourds possibles | Plan « starter » ou supérieur |
| Région la plus proche : Francfort | Latence correcte depuis l'Algérie | — |

Les formules gratuites conviennent pour une **démonstration**. Pour un service opérationnel, il faut au minimum le Web Service Render en « starter », Neon en « Launch » (sans mise en veille) et un disque, ou un stockage objet, pour les fichiers. L'hébergement de données d'une administration publique peut aussi être soumis à des règles nationales : à vérifier avant la mise en production.

## 6. Développer en local avec la base Neon (facultatif)
Dans `D:\forestal\fireAL\.env`, remplacez `DATABASE_URL` par la chaîne Neon. Les commandes habituelles (`npm run dev`, `npm run db:migrate`) l'utiliseront.

**Attention** : `npm run db:reset` **efface toute la base**. Ne le lancez jamais sur la base Neon utilisée en ligne. Pour des essais, créez une **branche Neon** et utilisez sa chaîne de connexion.

## 7. Mises à jour
Chaque `git push` sur `main` redéploie automatiquement. Les nouvelles migrations s'appliquent au démarrage.
