# Compétence territoriale, rubriques par profil, ordres de mission drone (v0.10)

## 1. Territoire de chaque compte

Chaque utilisateur a un **territoire**, appliqué **par le serveur** à chaque requête. L'interface ne fait que refléter ce filtrage.

| Mode | Données visibles | Valeur par défaut pour |
|---|---|---|
| `national` | tout le pays | administrateur national, analyste SIG, expert scientifique ; tout compte sans wilaya de rattachement |
| `wilaya` | sa wilaya seulement | — (à choisir explicitement) |
| `wilaya_voisines` | sa wilaya + les wilayas limitrophes | responsable de wilaya, opérateur, agent forestier, responsable des drones et observateur de vigie **rattachés à une wilaya** |

Le réglage se fait dans *Administration → Utilisateurs*, avec deux champs :
- « Wilaya de rattachement » ;
- « Territoire visible », dont la valeur « Selon le rôle » applique le défaut ci-dessus.

Un changement s'applique sans reconnexion, en moins d'une minute.

**Voisinage.** Deux wilayas sont voisines si leurs limites se touchent, avec une tolérance de 0,002°, soit environ 200 m. Ces limites sont l'union de leurs communes, ou à défaut le contour de la wilaya.
- Le voisinage est calculé dans la table `wilaya_territories` par `refresh_wilaya_territories()`.
- Il est recalculé à chaque import de limites. Exemples obtenus : 15 → 6, 10, 35 ; 16 → 9, 35, 42 ; 23 → 21, 24, 36.
- Ce calcul s'appuie sur les limites OpenStreetMap / geoBoundaries, qui **ne sont pas officielles**. Il sera à refaire avec les limites INCT.

**Ce qui est filtré.**
- Filtrage par code wilaya :
  - alertes ;
  - incendies (liste, fiche, simulations, historique et statistiques) ;
  - tableau de bord ;
  - moyens de surveillance (stations, vigies, caméras, drones) ;
  - moyens de lutte ;
  - plans de prépositionnement ;
  - zones prioritaires ;
  - suivi des incendies ;
  - missions ;
  - consignes et zones de mise en sécurité ;
  - notifications du personnel (les notifications nationales restent visibles de tous) ;
  - journal d'audit (actions des agents du territoire).
- Filtrage spatial, par intersection avec le contour du territoire :
  - couches sans code wilaya (points d'eau, massifs, détections satellitaires) ;
  - recherche.
- Un élément hors territoire demandé directement (`/api/alerts/:id`…) renvoie **404**. Sa présence n'est donc pas révélée.

**Décisions.** Un compte territorial ne décide que **dans sa propre wilaya**, même s'il voit les wilayas voisines. Cela vaut pour valider une mission, proposer ou valider un plan, et publier une consigne. Les wilayas voisines sont visibles pour coordonner, pas pour décider.

## 2. Rubriques selon le profil

Le menu, les routes et les onglets d'administration n'apparaissent que si le profil a les droits correspondants (`frontend/src/services/access.ts`). Une rubrique saisie directement dans l'adresse affiche « Accès non autorisé ». L'en-tête affiche un badge du territoire, par exemple « 🗺 Tizi Ouzou et wilayas voisines (4) ». La carte s'ouvre sur ce territoire.

| Rubrique | Admin. national | Resp. wilaya | Opérateur | Agent forestier | Resp. drones | Vigie | Analyste SIG | Expert |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| Tableau de bord | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Carte | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Prévention | ✓ | ✓ | ✓ | — | — | — | ✓ | ✓ |
| Risque & modèles | ✓ | — | — | — | — | — | ✓ | ✓ |
| Alertes | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Satellites | ✓ | ✓ | ✓ | — | — | — | ✓ | — |
| Incendies en cours | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ | ✓ |
| Registre des incendies | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ | ✓ |
| Moyens | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Consignes | ✓ | ✓ | ✓ | — | — | — | — | — |
| Administration | ✓ | ✓ (journal d'audit) | ✓ (supervision) | — | — | — | ✓ (moteurs, référentiels) | ✓ (moteurs, score, règles) |

Ce tableau est tiré automatiquement des permissions de `shared/src/permissions.ts`. Pour changer la visibilité d'une rubrique, modifier ces permissions : le menu suit.

## 3. Drones : poste de pilotage / simulateur par territoire

1. **Clé territoriale.** Dans *Administration → Clés d'API*, le champ « Territoire (wilayas) » limite une clé à une ou plusieurs wilayas. Avec une telle clé :
   - seuls les drones et stations de ces wilayas sont acceptés (sinon 403) ;
   - seuls les ordres de ces wilayas sont transmis.
2. **Ordres de mission.**
   - Une mission de vérification d'alerte, ou de suivi d'un incendie en cours (*Incendies en cours → fiche → Demander un suivi par drone*), est d'abord **proposée**.
   - Elle est ensuite **validée**, avec trois confirmations : autorisations, météo, déconfliction avec les moyens aériens.
   - Seule une mission validée apparaît dans `GET /api/telemetry/commands`. Clore ou annuler la mission transforme l'ordre en « interrompre et rentrer ».
3. **Compte rendu.** Le poste ou le simulateur déclare son avancement, de `recue` à `terminee_drone` en passant par `en_route`, `sur_zone` et `retour`. La fiche de l'incendie ou de l'alerte l'affiche.
4. **Ce qui reste humain.**
   - Le résultat d'une vérification est saisi par un opérateur. Un drone, et a fortiori un simulateur, ne confirme jamais une alerte.
   - Pour un drone réel, l'ordre est une demande au télépilote : la plateforme ne commande aucun vol.

Le mode d'emploi du simulateur est dans `simulateur-drones/LISEZMOI.md`.

## 4. Limites connues

- Les **cartes raster** de risque et de danger (tuiles) restent nationales. En revanche, les statistiques, zones prioritaires et classements sont filtrés.
- La **liste des bulletins de danger** reste nationale ; elle est également publique.
- La **création** d'un moyen (station, drone, unité) dans une wilaya hors territoire n'est pas encore bloquée. La modification et la consultation le sont.
- L'**ordre des contrôles** a un effet visible : pour un élément hors territoire, le 404 de territoire peut précéder le 403 de permission.
- Les **applications mobiles** reçoivent les alertes et missions filtrées. Le badge de territoire n'y est pas encore affiché.
