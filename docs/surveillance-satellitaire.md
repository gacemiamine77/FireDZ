# Surveillance satellitaire des feux en quasi temps réel (v0.3)

Ce module ingère en continu les anomalies thermiques de **MTG-FCI** (satellite géostationnaire Meteosat Troisième Génération)
et de **VIIRS / MODIS** (satellites polaires, via NASA FIRMS). Il les géolocalise, les filtre sur les zones forestières,
les historise dans PostGIS, les affiche sur la carte et les transmet au moteur d'alertes. Pour chaque détection, il mesure
le délai réel entre l'acquisition et la réception.

> **Ce qui a été vérifié, et ce qui ne l'a pas été.**
> Les trois connecteurs ont été testés contre des **serveurs simulés** qui reproduisent les formats documentés
> par les fournisseurs. Les fichiers de test sont **synthétiques**. Aucun appel aux services réels n'a été possible
> depuis l'environnement de développement, faute d'accès réseau et d'identifiants.
> La première mise en service doit donc inclure une vérification sur des produits réels (voir la section « Mise en service »).

## 1. Fréquence d'acquisition ≠ délai de détection

| Notion | MTG-FCI | VIIRS / MODIS |
|---|---|---|
| Fréquence d'acquisition (revisite) | 10 min (balayage du disque complet) | ≈ 2 passages par jour et par satellite |
| Délai annoncé par le fournisseur | FIR : non publié dans la fiche produit ; FRP-Pixel LSA SAF : jusqu'à ≈ 45 min (produit de démonstration) | FIRMS NRT : ≤ 3 h (souvent beaucoup moins) |
| Fréquence d'interrogation par la plateforme | 2 min (réglable, au minimum 60 s) | 10 min (au minimum 300 s, à cause du quota de la MAP_KEY) |

Une scène acquise toutes les 10 minutes n'est **pas** connue 10 minutes plus tard. Le délai réel cumule plusieurs étapes :
la fin du balayage, le traitement au sol et la publication par le fournisseur, l'attente de la prochaine interrogation,
le téléchargement, le décodage, l'enregistrement, puis la création de l'alerte et sa notification.
Chaque étape est horodatée :

| Horodatage | Origine |
|---|---|
| `observed_at` | Acquisition. Pour MTG : **fin du balayage** de la scène (borne prudente : le pixel a pu être vu jusqu'à 10 min plus tôt). Pour FIRMS : `acq_date` + `acq_time` du granule |
| `published_at` | Publication par le fournisseur : `updated` du Data Store, « Last modified » de l'index LSA SAF. **Inconnue pour FIRMS** : elle reste nulle et n'est jamais estimée |
| `received_at` | Fin du téléchargement par la plateforme |
| `processed_at` | Fin du décodage, du filtrage et de la décision d'alerte |
| alerte, notification | `alerts.created_at` et `notifications.created_at` |

Délais stockés : `delay_publication_s`, `delay_reception_s`, `delay_processing_s`. La page **Satellites** et
`GET /api/satellite-nrt/latency` en donnent les médianes et les 90ᵉ centiles par source, ainsi que les délais
acquisition → alerte et acquisition → première notification. Sur le graphique, la ligne de 10 min est affichée
comme *cadence*, jamais comme objectif de délai.

## 2. Sources et produits

| Source (`satellite_sources.name`) | Fournisseur / accès | Produit | Contenu utilisé |
|---|---|---|---|
| `EUMETSAT_MTG_FIR` | **Data Store EUMETSAT**, API officielle (jeton OAuth2, recherche OpenSearch, téléchargement) | MTG FCI L2 Active Fire Monitoring, collection `EO:EUM:DAT:0682`, netCDF-4 en ZIP, grille de 2 km | `fire_probability` (%), `fire_result` (classes lues dans le type énuméré du fichier) |
| `LSASAF_MTG_FRP` | **Serveur LSA SAF** (IPMA), HTTPS avec compte LSA SAF | MTG FRP-Pixel (MTFRPPixel, LSA-509), 1 km, toutes les 10 min, **statut de démonstration** | Puissance radiative du feu (MW), incertitude, confiance |
| `FIRMS_VIIRS_SNPP_NRT`, `FIRMS_VIIRS_NOAA20_NRT`, `FIRMS_VIIRS_NOAA21_NRT`, `FIRMS_MODIS_NRT` | **API NASA FIRMS** `area/csv` (MAP_KEY) | Anomalies thermiques VIIRS 375 m et MODIS 1 km | Position, confiance, FRP, heure du granule |

**Point important sur « MTG FRP-Pixel ».** Ce produit n'est pas distribué par le Data Store EUMETSAT. Il est produit et
servi par la LSA SAF, l'un des centres d'application satellitaire du réseau EUMETSAT, sur son propre serveur et avec un
compte distinct. Le produit MTG de feux actifs disponible dans le Data Store est le **FIR** (probabilité de feu, sans
FRP). La plateforme intègre donc les deux :

- le FIR, par l'API officielle du Data Store ;
- le FRP-Pixel, par le serveur LSA SAF.

Le chemin du FRP-Pixel MTG sur le serveur LSA SAF et le nom exact de ses variables **n'ont pas pu être vérifiés**. Trois
réglages permettent de les ajuster sans modifier le code :

- `LSASAF_FRP_PATH` ;
- `LSASAF_FRP_FILE_REGEX` ;
- le paramètre `mapping` du lecteur Python.

Les variantes reconnues par défaut sont celles du FRP-Pixel MSG : `LATITUDE`, `LONGITUDE`, `FRP`, `FRP_UNCERTAINTY`,
`FIRE_CONFIDENCE`, avec l'attribut `SCALING_FACTOR`. Si une variable indispensable manque, le lecteur échoue de façon
explicite.

### Appels EUMETSAT (d'après la bibliothèque officielle `eumdac`)

- **Jeton** : `POST {api}/token`, authentification Basic `consumer_key:consumer_secret`, `grant_type=client_credentials`.
  Le jeton est mis en cache jusqu'à 60 s avant son expiration.
- **Recherche** : `GET {api}/data/search-products/1.0.0/os?format=json&pi=EO:EUM:DAT:0682&publication=[<curseur>&dtstart=…&bbox=…&sort=publicationDate,,1`.
  La plateforme suit un **curseur de date de publication** : un produit publié en retard n'est pas manqué.
- **Téléchargement** : `GET {api}/data/download/1.0.0/collections/{collection}/products/{id}`.
- **Bonne conduite** : au moins 1 s entre deux requêtes. Nouvelles tentatives sur 429 et 5xx, en respectant `Retry-After`.
  Pas de nouvelle tentative sur 401, 403 ou 404.
- **Disponibilité** : dernier produit publié (`sort=publicationDate,,0`), avec son âge et son délai de publication.

### Géolocalisation MTG FIR

La projection géostationnaire est lue dans `mtg_geos_projection` : `semi_major_axis`, `perspective_point_height`,
`inverse_flattening` et `longitude_of_projection_origin`. Les coordonnées `x` et `y` sont des angles de balayage
en radians. La conversion est la même que dans satpy (`fci_l2_nc.py`) :

- `x_m = −x · h` et `y_m = y · h`, car l'axe x du fichier est orienté vers l'ouest ;
- l'inversion est faite avec pyproj : `proj=geos`, `sweep=y`.

Les pixels de feu contigus (8-voisinage) sont regroupés en une seule détection. Celle-ci reçoit un centroïde pondéré par
la probabilité, le nombre de pixels, la probabilité maximale et une emprise (couche « Emprise des pixels MTG »).

L'incertitude de position vaut 0,71 × taille du pixel × 1,4. Le facteur 1,4 (réglage `geo_pixel_stretch`) traduit
l'étirement du pixel FCI vers 36–37° N, où l'angle de visée avoisine 43°.

## 3. Filtrage et alertes

La décision prise pour chaque détection est enregistrée dans `alert_decision` :

| Décision | Condition |
|---|---|
| `hors_algerie` | En dehors des limites officielles des wilayas, seulement **si elles ont été importées**. Sinon, c'est l'emprise rectangulaire qui s'applique (les massifs forestiers étant en Algérie, le filtre forestier écarte les pays voisins) |
| `confiance_faible` | MTG FIR : probabilité < 50 %. FIRMS : confiance < 0,3 (`l`). LSA SAF : confiance < 0,5. Une confiance absente n'est pas inventée : la détection n'est pas filtrée sur ce critère |
| `hors_foret` | Massif forestier à plus de la distance tampon : 2 km (MTG FIR), 1 km (FRP-Pixel), 500 m (FIRMS). Écarte notamment les torchères du Sahara |
| `alerte` | Transmise au moteur d'alertes (corrélation, score explicable, règles) |

Tous les seuils sont réglables (`app_settings.satellite_nrt`). Une détection n'est **jamais confirmée automatiquement**.
La règle « Géostationnaire + polaire » ajoute 10 points et demande une vérification quand une détection MTG et une
détection VIIRS ou MODIS concernent le même événement à moins de 90 min d'écart. Le texte de l'alerte reprend l'heure
d'acquisition et le délai de réception.

## 4. Identifiants

1. **Recommandé** : variables d'environnement (`EUMETSAT_CONSUMER_KEY`, `EUMETSAT_CONSUMER_SECRET`, `LSASAF_USERNAME`,
   `LSASAF_PASSWORD`, `FIRMS_MAP_KEY`).
2. **Sinon** : saisie dans la page Satellites, par un administrateur (permission `connectors.manage`). Les identifiants
   sont chiffrés en base (AES-256-GCM, clé dérivée de `CREDENTIALS_KEY`).

Dans les deux cas, l'API ne renvoie jamais les secrets : elle indique seulement leur origine et leurs 4 derniers
caractères. Le journal d'audit ne contient aucun secret. Un bouton « Tester » vérifie les identifiants :

- EUMETSAT : obtention d'un jeton ;
- LSA SAF : lecture de l'index ;
- FIRMS : `mapkey_status`, avec le quota de transactions.

Comptes à créer :

- **EUMETSAT** : compte EO Portal, puis clés API (<https://api.eumetsat.int/api-key/>) ;
- **LSA SAF** : enregistrement sur <https://lsa-saf.eumetsat.int/> ;
- **FIRMS** : MAP_KEY gratuite (<https://firms.modaps.eosdis.nasa.gov/api/map_key/>), limitée à 5 000 transactions
  par 10 minutes. La plateforme utilise 2 transactions par source et par interrogation.

## 5. Ordonnancement

Le module `satellite/poller.ts` fonctionne indépendamment du cycle de 15 min. Toutes les 60 s, il fait le tour des
sources activées dont l'intervalle d'interrogation est écoulé. Chaque source est d'abord **réservée par une mise à jour
atomique**, ce qui reste sûr avec plusieurs instances. Le traitement est idempotent :

- `UNIQUE(source, product_id)` sur les produits ;
- `UNIQUE(source, external_id)` sur les détections ;
- clé d'idempotence côté moteur d'alertes.

Un produit en échec est retenté jusqu'à 3 fois. La disponibilité chez le fournisseur est contrôlée toutes les 30 min,
ou à la demande. Une source passe à l'état « Retard » quand aucun produit récent n'a été traité : au-delà de 40 min pour
MTG FIR, 60 min pour FRP-Pixel et 12 h pour FIRMS.

## 6. Licences et attribution

L'attribution s'affiche dans la page Satellites et doit être reproduite lors de toute rediffusion.

- **EUMETSAT** : données du Data Store sous la politique de données EUMETSAT (licence CC BY 4.0 pour ce produit).
  Mention : « Contient des données EUMETSAT modifiées – © EUMETSAT ».
- **LSA SAF** : CC BY 4.0. Il faut citer la LSA SAF (Trigo et al., 2011). Le produit MTG FRP-Pixel est en démonstration.
- **NASA FIRMS** : données ouvertes. Mention officielle : « We acknowledge the use of data and/or imagery from NASA's
  FIRMS… part of NASA's ESDIS ». Les données sont fournies « en l'état ».

Les conditions exactes doivent être relues sur les sites des fournisseurs au moment de la mise en service.
Elles peuvent changer.

## 7. Mise en service

1. Créer les comptes et renseigner les identifiants. Pour chaque fournisseur, lancer « Tester ».
2. Cliquer « Disponibilité » sur `EUMETSAT_MTG_FIR`. Un produit récent doit apparaître, avec son délai de publication.
3. Cliquer « Interroger ». Vérifier dans « Produits reçus » qu'un fichier est **Traité** et sans avertissement.
4. **Vérifier la géolocalisation** sur un feu connu : comparer la position MTG avec une détection VIIRS simultanée.
   Un écart systématique de plus de 3 km, ou une image retournée, signale une convention d'axes différente de celle de satpy.
5. **Vérifier les classes FIR** : `quality.fire_result_classes` du produit affiche l'énumération lue dans le fichier.
   Si besoin, ajuster `fire_values`.
6. **Vérifier le chemin LSA SAF** : si « Interroger » ne liste aucun fichier, consulter l'arborescence réelle du serveur
   et ajuster `LSASAF_FRP_PATH` et `LSASAF_FRP_FILE_REGEX`.
7. Suivre les délais mesurés pendant plusieurs jours avant de communiquer un délai opérationnel.

## 8. Fichiers

| Fichier | Contenu |
|---|---|
| `database/migrations/003_satellite_nrt.sql` | `satellite_sources`, `satellite_products`, horodatages et délais, `api_credentials` |
| `database/seed/03_satellite_sources.sql` | 6 sources, réglages, règle « Géostationnaire + polaire » |
| `backend/src/satellite/` | `credentials`, `http` (nouvelles tentatives), `eumetsat`, `lsasaf`, `sources` (FIRMS inclus), `ingest` (filtrage, alertes), `poller` |
| `backend/src/modules/satelliteNrt.routes.ts` | API `/api/satellite-nrt/*` |
| `scientific/satellite/readers.py` | Lecteurs FIR netCDF (geos) et FRP-Pixel (netCDF/HDF5, bz2/gzip/zip) |
| `scientific/satellite/synthetic.py` | Générateurs de fichiers **synthétiques** (tests, démonstration) |
| `frontend/src/pages/SatellitePage.tsx` | Page Satellites |
| `backend/tests/satellite.test.ts`, `scientific/tests/test_satellite.py` | Tests sur serveurs simulés et fichiers synthétiques |


## Détections « hors Algérie » (v0.21)

Les services satellitaires sont interrogés sur un **rectangle** : −8,7 à 12,0° de longitude, 18,9 à 37,2° de latitude (variables `FIRMS_BBOX`, `SATELLITE_BBOX`). Ce rectangle englobe l'Algérie, mais déborde sur le Maroc, la Tunisie, la Libye, le Niger, le Mali, la Mauritanie et la mer. Les détections situées à plus de 2 km de la frontière nationale (OpenStreetMap) sont classées « hors Algérie » et ne déclenchent aucune alerte : ce sont en général des feux agricoles, des torchères pétrolières ou des feux de brousse réellement situés dans ces pays.

Depuis la v0.21 :
- **Distance à la frontière** : elle est enregistrée pour chaque détection hors Algérie et affichée dans la liste. Une détection très proche de la frontière peut être un feu frontalier. Si une grande part des détections se trouvait à quelques km seulement de la frontière, ce serait plutôt le signe d'une erreur de position, à signaler.
- **Affichage** : ces détections sont **masquées par défaut**, dans la liste et sur la carte. Un résumé indique leur nombre, leur répartition par source et leur distance à la frontière, avec un lien pour les afficher.
