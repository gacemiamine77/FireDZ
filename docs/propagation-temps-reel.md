# Propagation : prise en compte du temps réel (v0.12)

## 1. Vent utilisé par une simulation

Sauf si l'opérateur saisit lui-même une série de vent, chaque simulation reçoit une **série de vent** construite ainsi :

1. **Mesures.** Ce sont les mesures de la **station de référence** du feu : la station la plus proche, à moins de 50 km, ayant une mesure de moins de 6 h avant le départ. Elles sont prises du départ jusqu'à maintenant. Quand le départ est un périmètre observé il y a quelque temps, les heures écoulées utilisent donc le vent **réellement mesuré**, et non la prévision.
2. **Prévisions horaires.** Au-delà de la dernière mesure, ce sont les prévisions de la station la plus proche qui en dispose (voir [previsions-meteo.md](previsions-meteo.md)).
3. **Mesures antérieures au départ.** Elles servent au **calage** : pour chaque intervalle entre deux périmètres observés, le modèle calé utilise le vent mesuré à ce moment-là.

Le vent change à chaque valeur de la série et reste constant entre deux valeurs. Les hypothèses de la simulation indiquent l'origine : nombre de mesures, station, source et date d'émission de la prévision.

La fiche de l'incendie montre, dans le volet **« Vent pris en compte par la prochaine simulation »**, la série qui serait utilisée. Chaque valeur y est marquée « mesuré » ou « prévu ».

## 2. Relance sur événement

Deux événements relancent une simulation **aussitôt**, sans attendre le cycle horaire.

| Événement | Condition | Précautions |
|---|---|---|
| **Changement de vent mesuré** | Une mesure de la **station de référence** du feu s'écarte du vent que la dernière simulation supposait à la même heure (état initial, mesure ou prévision) : ≥ 45° en direction ou ≥ 15 km/h en vitesse | La direction n'est pas comparée par vent calme (moins de 5 km/h). Au plus une relance toutes les 10 min. Une mesure de plus de 2 h (import d'historique) ou rejetée par le contrôle qualité ne déclenche rien |
| **Nouveau périmètre observé** | Saisie sur la plateforme, application mobile (terrain, drone), import | Au plus une relance toutes les 2 min (plusieurs relevés d'affilée) |

**Déroulement d'une relance.**
- Elle part du dernier périmètre observé, avec trois horizons : +1 h, +2 h et +6 h.
- Elle comporte 5 membres d'ensemble.
- Avec au moins 2 périmètres observés, le **modèle calé sur les observations** (hybride Rothermel) tourne en plus du modèle physique.
- Une notification signale la relance et sa raison. Elle signale aussi les enjeux dans la zone potentiellement atteinte à +2 h.

**Journal.** Chaque événement examiné est enregistré dans la table `propagation_events` et affiché dans la fiche de l'incendie (« Relances automatiques sur événement »). On y trouve :
- la raison ;
- le vent supposé et le vent mesuré ;
- la décision : relancée, simulation trop récente, moteur arrêté ou échec.

**Réglages.** Tous les seuils se règlent depuis la fiche : bouton « Réglages… », réservé aux comptes autorisés à modifier les paramètres. La relance sur événement peut aussi y être désactivée.

Le cycle planifié reste en place : il relance une simulation par heure pour chaque feu actif qui n'en a pas eu dans l'heure.

## 3. Ce qui n'est pas modélisé

- **Champ de vent local.** Le vent est celui d'une seule station pour toute la zone : le relief, les vallées et la brise de mer ne le modifient pas.
- **Correction pendant le calcul.** Une simulation en cours n'est pas modifiée par les mesures qui arrivent ensuite. C'est la relance qui les prend en compte.
- **Rétroaction du feu.** Les vents créés par le feu lui-même, les feux de cimes et les sautes de feu ne sont pas modélisés.
- **Humidité des combustibles.** Elle est fixée à l'état initial : seul le vent varie sur l'horizon.

## 4. Ce qui a été testé

- **Règles de décision.** Écart angulaire autour de 0° et 360°, vent calme, seuils, vent supposé à un instant donné.
- **Série de vent.** Les mesures après le départ sont prises, puis les prévisions seulement au-delà de la dernière mesure.
- **Relance sur changement de vent.** Elle est journalisée avec la raison. Sont ignorés :
  - un écart sous les seuils ;
  - une simulation trop récente ;
  - une station qui n'est pas la référence du feu ;
  - tout événement quand la relance est désactivée.
- **Relance sur nouveau périmètre.**
- **Vérification avec le moteur Python en marche.** Une relance réelle a abouti, modèle physique et modèle calé, avec la série de vent mesuré puis prévu.
- **Correction apportée au modèle calé.** Deux périmètres relevés presque en même temps (moins de 5 min d'écart) faisaient échouer le calage. Cet intervalle est désormais ignoré.
