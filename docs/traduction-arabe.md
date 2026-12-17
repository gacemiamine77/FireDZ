# Interface en arabe (v0.22)

## Principe

L'interface est écrite en français. La version arabe est produite **à l'affichage** :
chaque texte rendu par React est cherché dans un dictionnaire arabe, puis remplacé
s'il y est. Sans traduction, le texte français reste affiché (rien n'est masqué).

- `frontend/src/i18n/runtime.ts` : fonction `tr()` et dictionnaire.
- `frontend/src/i18n/jsx-runtime.ts` : environnement JSX de l'application (branché par
  `vite.config.ts`, `jsxImportSource: 'fdz-i18n'`). Il traduit le texte des éléments
  et les attributs `title`, `placeholder`, `label`, `hint`, `alt`, `aria-label`.
  Pour les graphiques Recharts, il traduit aussi le nom des séries, l'unité, les
  graduations des axes et le titre des infobulles.
- `frontend/src/i18n/ar/*.json` : le dictionnaire (clé = texte français exact).

Les boîtes de dialogue du navigateur (`confirm`, `prompt`, `alert`) passent aussi
par `tr()`. Les dates (`fmtDate`) et durées (`ago`) suivent la langue choisie, en
chiffres latins et sur 24 h. Les infobulles de la carte (zoom, rotation,
attributions) sont traduites.

## Ce que `tr()` reconnaît

1. Le texte exact.
2. Les gabarits : « {0} station(s) » reconnaît « 12 station(s) ». Chaque morceau
   variable est lui-même traduit s'il est connu (statut, wilaya, type…).
3. Les libellés composés par un séparateur ` – `, ` · `, ` › `, ` ; `, ` → ` :
   chaque partie est traduite (exemple : « 15 – Tizi Ouzou » → « 15 – تيزي وزو »).
4. Plusieurs phrases réunies : chaque phrase est traduite.
5. « (libellé) » et les listes « a, b, c » dont toutes les entrées sont connues.
6. Une valeur suivie d'une unité (« 9 980,5 ha » → « 9 980,5 هكتار »). Le nombre est
   isolé pour garder l'ordre de ses chiffres dans un texte de droite à gauche.

## Ce qui est couvert

- Tous les textes de l'interface (2 878 textes extraits au moment de la v0.22).
- Les messages du serveur et du moteur scientifique affichés à l'écran : erreurs,
  hypothèses, avertissements, méthodes, titres de cartes.
- Les codes affichés tels quels : statuts, types de moyens, sources, rôles,
  facteurs d'éclosion, étapes du cycle.
- Les 58 wilayas, avec leurs noms arabes officiels de la table `wilayas.nom_ar`
  (fichier `ar/11-wilayas.json`).
- Le vocabulaire courant des données : essences forestières, causes d'incendie.

## Ce qui reste volontairement en caractères latins

- **Les données saisies par les utilisateurs** : noms de stations, de massifs, de
  communes, d'enjeux, commentaires. La plateforme ne traduit pas ce qui est saisi.
  La table des communes n'a pas de nom arabe.
- **Les mentions de licence et d'attribution des fournisseurs** (NASA FIRMS,
  EUMETSAT, LSA SAF, OpenStreetMap, Esri) : elles doivent être reproduites telles
  que le fournisseur les écrit.
- Les sigles et noms propres : FWI, FFMC, SYNOP, OMM, MNT, MTG, VIIRS, FlamMap,
  ConvLSTM…
- Les identifiants techniques et les codes : codes de stations, chemins de
  fichiers, URL, noms de variables, résultats JSON du journal des cycles.
- Les applications mobiles (non concernées par cette version).

## Ajouter ou modifier un texte

Après toute modification de l'interface ou d'un message du serveur :

```
npm run i18n:check
```

La commande liste les textes sans traduction et échoue (code 1) s'il en reste.
Ajouter la traduction dans un fichier de `frontend/src/i18n/ar/`, avec le texte
français exact comme clé. Garder les `{0}`, `{1}` à leur place dans la traduction.

`npm run i18n:extract` régénère `frontend/src/i18n/textes-fr.json` (liste complète
des textes, avec le fichier et la ligne d'origine).

L'extraction lit :
- l'interface (`frontend/src`) ;
- le serveur (`backend/src`, hors données de démonstration et tests) et `shared/src` ;
- le moteur scientifique (`scientific`, via `scripts/i18n/textes_py.py`), hors
  docstrings, journaux et tests.

Les phrases coupées par une mise en forme (`<b>`, `<code>`) sont traduites morceau
par morceau. Pour un texte qui doit rester lisible en arabe, éviter de couper une
phrase au milieu par un élément en gras : préférer « <b>Terme</b> : définition. ».

## Limites

- **Traduction à faire relire.** Les traductions sont celles de l'outil de
  développement. La terminologie forestière, météorologique et de protection civile
  doit être relue par des agents arabophones de la DGF, de l'ONM et de la Protection
  civile avant un usage opérationnel.
- Un texte nouveau sans traduction s'affiche en français jusqu'à ce qu'il soit
  ajouté au dictionnaire (`npm run i18n:check` le signale).
- Les champs de date natifs du navigateur (`jj/mm/aaaa`) suivent la langue du
  navigateur, pas celle de la plateforme.
