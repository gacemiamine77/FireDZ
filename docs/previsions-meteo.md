# Prévisions météo, FWI prévu (J+1 à J+3) et propagation (v0.11)

Les prévisions sont stockées **à part des observations**, dans la table `weather_forecasts`, et toujours étiquetées « prévision ».
Le FWI observé du jour et sa carte restent la référence. Le FWI prévu sert à anticiper : bulletin, prépositionnement des moyens, vigilance.

## 1. D'où viennent les prévisions

Pour chaque station, trois sources peuvent alimenter les prévisions. Une quatrième, « API » (autre fournisseur par clé d'API), fonctionne comme l'ONM.

| Source | Comment | Pas de temps | Sert au FWI | Sert à la propagation |
|---|---|---|---|---|
| **Saisie manuelle** | Page *Prévisions météo et FWI prévu* → « Saisir… », par station, **réservée à la wilaya de la station**. Pour chaque jour : température, humidité et vent prévus à 12 h, plus la pluie prévue sur 24 h. Import CSV possible | 24 h (valeurs de 12 h) | oui | non (pas horaire) |
| **ONM** | Envoi automatique sur `POST /api/telemetry/forecasts` avec une clé d'API de portée « Prévisions météo par station ». En attendant une convention, l'import CSV avec `source=onm` est possible | 1, 3, 6 ou 24 h | oui | oui si le pas est de 1 à 6 h |
| **Open-Meteo** | Source ouverte : prévisions de modèles numériques au point de chaque station, récupérées toutes les *n* heures (réglable). **Désactivée par défaut** | 1 h | oui | oui |

**Priorité.** Par défaut, l'ordre est : saisie, ONM, Open-Meteo, autre API. Il se règle dans *Réglages*.
- Pour chaque station et chaque jour, la première source qui fournit **tout** est retenue : température, humidité, vent à 12 h (± 1 h), et pluie couvrant exactement les 24 h précédentes.
- Si la prévision d'une source est incomplète, la source suivante est essayée.

**Émissions successives.** Pour une même échéance, une émission plus récente (`issued_at`) remplace la précédente. Une émission plus ancienne est ignorée. Un contrôle qualité (bornes physiques) est appliqué, comme pour les observations.

**Open-Meteo : points d'attention.**
- **Licence.** L'accès est gratuit pour un usage non commercial, avec attribution. Un usage commercial demande une clé payante (`OPEN_METEO_API_KEY`) et l'adresse `customer-…`. L'auto-hébergement est possible : l'adresse est réglable.
- **Nature des données.** Ce sont des prévisions de modèle au point de la station, sans correction locale.
- **Date d'émission.** Open-Meteo ne la fournit pas : c'est la date de récupération qui est enregistrée.
- **Veille.** La veille est demandée (`past_days=1`) pour disposer de la pluie des 24 h précédant 12 h aujourd'hui.

**ONM.** **Aucune connexion à l'ONM n'existe tant qu'une convention n'a pas été signée.** Le point d'entrée et le format sont prêts, mais rien n'est simulé au nom de l'ONM.

## 2. Calcul du FWI prévu

1. **Point de départ.** Le calcul part des codes FFMC, DMC et DC du **dernier FWI observé** de la station : aujourd'hui après 12 h, sinon hier.
   - Si aucun FWI n'a été observé hier ou aujourd'hui, la station n'a pas de FWI prévu.
   - Le calcul ne part jamais de valeurs de démarrage présentées comme une prévision.
2. **Jours suivants.** Chaque jour suivant, jusqu'à J+3 (horizon réglable de 1 à 5 jours), est calculé avec les formules de Van Wagner. Les entrées sont la météo **prévue** à 12 h et la pluie prévue sur 24 h. Aujourd'hui avant 12 h, la journée est elle-même calculée à partir de la prévision : c'est l'échéance « J0 ».
3. **Donnée manquante.** S'il manque une donnée pour un jour, la chaîne de la station s'arrête là. Le jour et les suivants restent sans FWI prévu, et la page indique ce qui manque.
4. **Cartes prévues.** Elles sont produites pour J+1, J+2 et J+3 (`risk_maps.kind = 'danger_prevu'`, avec `lead_days`).
   - Méthode : même interpolation que la carte observée (inverse de la distance, rayon de 150 km, au moins 3 stations).
   - Une carte n'est refaite que si les valeurs ont changé.
   - Sur la carte nationale, trois couches s'affichent : « Danger PRÉVU demain (FWI J+1) », « … à J+2 » et « … à J+3 ».
5. **Recalcul automatique.** Il a lieu à chaque cycle planifié, à chaque saisie ou import, et à chaque envoi de l'ONM.

## 3. Prévisions et modèle de propagation

Quand une simulation est lancée, manuellement ou automatiquement, et que l'opérateur n'a pas saisi lui-même de prévision de vent :
- le système cherche la station la plus proche, dans un rayon réglable de 40 km par défaut, qui a des prévisions de vent à pas **horaire** (1 à 6 h) ;
- ces prévisions deviennent les échéances de vent du moteur : le vent varie d'une échéance à l'autre, et reste constant entre deux échéances ;
- les hypothèses de la simulation indiquent la source, la station, la distance et la date d'émission ;
- sans observation récente (moins de 6 h), la première échéance prévue (moins d'une heure après le départ) sert d'état initial, et c'est écrit dans les hypothèses ;
- une prévision saisie par l'opérateur dans le formulaire de simulation reste prioritaire.

**Limite.** Le moteur fait varier le **vent** selon la prévision. La température et l'humidité de l'état initial restent utilisées pour l'humidité des combustibles sur tout l'horizon.

## 4. Démonstration

Le jeu de démonstration crée des prévisions horaires **synthétiques** :
- source « API », modèle « prévision SYNTHÉTIQUE (démonstration) », `is_demo = true` ;
- dans le tableau, elles sont marquées « API · synthétique ».

Elles ne sont jamais présentées comme venant de l'ONM ou d'Open-Meteo.

## 5. Ce qui a été testé

- **Chaîne J+1 → J+3.** Elle est recalculée indépendamment dans les tests, à l'identique des formules.
- **Données manquantes.** La chaîne s'arrête : pas de J+2 ni de J+3.
- **Contrôles de saisie.** Sont refusées : les valeurs hors bornes, les dates hors horizon, et la saisie hors de sa wilaya. Une wilaya voisine est consultable mais pas modifiable.
- **Priorité des sources.** La saisie passe avant l'ONM. La pluie est sommée sur 24 pas horaires. Une émission plus ancienne est ignorée.
- **Open-Meteo.** Il a été testé contre un **serveur simulé** reproduisant le format documenté, pas contre le service réel, qui n'est pas joignable depuis l'environnement de développement. À vérifier à la mise en service.
- **Propagation.** Les entrées du moteur reçoivent bien le vent prévu et sa source. La prévision de l'opérateur reste prioritaire.

## 6. Limites

- La qualité du FWI prévu est celle des prévisions : elle baisse avec l'échéance.
- Les seuils EFFIS des classes ne sont pas calibrés pour l'Algérie.
- Les prévisions ne sont pas corrigées par les observations.
- La justesse des prévisions passées n'est pas encore mesurée : il faudrait archiver chaque émission et la comparer au FWI observé.
