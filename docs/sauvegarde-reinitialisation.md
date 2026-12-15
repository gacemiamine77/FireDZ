# Sauvegarde, réinitialisation et restauration des données (v0.14)

Ces opérations se trouvent dans *Administration → Sauvegarde et réinitialisation*. Elles sont réservées à l'**administrateur national** (permission `data.reset`).

## Sauvegarde

- **Contenu.** C'est une copie cohérente de **toutes** les tables, prise à un instant unique, dans un fichier `fdz-sauvegarde-AAAAMMJJ-HHMMSS-xxxxxx.json.gz` (JSON compressé, géométries avec leur système de coordonnées).
- **Téléchargement.** Le fichier est enregistré sur le serveur (`BACKUP_DIR`, par défaut `./backups`) et **téléchargé** aussitôt. Sur Render, le disque du serveur est effacé à chaque redéploiement : seule la copie téléchargée compte.
- **Fichier sensible.** Il contient les comptes (mots de passe chiffrés) et les identifiants des fournisseurs. Conservez-le en lieu sûr.

## Réinitialisation

Il y a deux modes.

| Mode | Supprime | Conserve |
|---|---|---|
| **Retirer les données de démonstration** | Tout ce qui est marqué « démo », et ce qui en dépend | Toutes les données réelles |
| **Repartir de zéro** | Alertes, incendies (y compris la base historique), observations et prévisions météo, FWI, cartes, simulations, missions, consignes, signalements, notifications, détections satellitaires. En option : stations, vigies, caméras, drones, moyens de lutte, massifs, enjeux, points d'eau, espace aérien, points de rassemblement, MNT, modèles d'apprentissage | Comptes, paramètres, règles d'alerte, clés d'API, identifiants des fournisseurs, wilayas, communes, frontière, voisinages, journal d'audit |

**Option : comptes de démonstration.** Ils peuvent être supprimés seulement si vous êtes connecté avec un **compte administrateur réel**, et s'il reste au moins un administrateur national réel actif. Sinon, personne ne pourrait plus se connecter.

**Parcours obligatoire :**
1. **Aperçu.** La réinitialisation est exécutée puis **annulée**. On voit ainsi, table par table, ce qui serait supprimé. Si des lignes **réelles** sont liées à des données de démonstration, elles sont signalées en rouge.
2. **Sauvegarde préalable.** Elle est créée et téléchargée, puis l'administrateur coche « fichier enregistré ».
3. **Confirmation.** Il faut taper `RÉINITIALISER` et son mot de passe. Le serveur vérifie aussi trois points :
   - la sauvegarde préalable a été faite par la même personne il y a moins d'une heure ;
   - son fichier est présent ;
   - son empreinte est intacte.

**Effets annexes.**
- **Liens retirés, lignes gardées.** Une ligne conservée qui pointait vers une donnée supprimée garde la ligne, mais perd le lien (par exemple une entrée du journal d'audit d'un compte de démonstration supprimé).
- **Moyens remis disponibles.** En mode « zéro » sans les moyens, les moyens engagés ou prépositionnés reviennent « disponibles » à leur base, et les drones en mission redeviennent « disponibles ».
- **Exécution.** Tout se fait dans une seule transaction : en cas d'erreur, rien n'est modifié. L'opération est inscrite au journal d'audit.

## Restauration

- **Source.** On choisit une sauvegarde du serveur ou on envoie un fichier téléchargé, puis on tape `RESTAURER` et son mot de passe.
- **Sécurité.** Une sauvegarde de l'état actuel est faite automatiquement avant.
- **Même version obligatoire.** Seule une sauvegarde faite sur la **même version** de la base (mêmes migrations) est acceptée. Une sauvegarde plus ancienne ne peut pas être restaurée après une mise à jour : il faut la restaurer sur la version correspondante.
- **Déroulement.**
  - Toutes les données sont remplacées dans une transaction, et les liens entre tables sont vérifiés à la fin.
  - Si la vérification échoue, rien n'est modifié.
  - Les compteurs d'identifiants sont recalés.

## Ce qui a été testé

- Sauvegarde réservée à l'administrateur national, fichier téléchargeable et complet.
- Aperçu sans effet.
- Refus de la réinitialisation :
  - sans la phrase exacte ;
  - avec un mauvais mot de passe ;
  - sans sauvegarde préalable du bon type ;
  - avec un compte de démonstration pour supprimer les comptes de démonstration.
- « Démo seulement » puis restauration : la base revient **à l'identique** (comptages, surfaces des périmètres, connexions).
- « Zéro » puis restauration : la plateforme fonctionne à vide, les moyens conservés sont remis disponibles, puis tout revient à l'identique.
- Refus d'un fichier étranger ou d'une autre version du schéma, sans rien changer.
