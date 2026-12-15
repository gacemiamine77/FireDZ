# Base de données (PostgreSQL 16 + PostGIS 3.4)

Schéma : `database/migrations/001_core_schema.sql`. Toutes les géométries en **EPSG:4326** ; surfaces et distances via `::geography` (géodésiques). Index GiST sur chaque géométrie.

## Tables principales

| Domaine | Tables | Notes |
|---|---|---|
| Référentiel | `wilayas`, `communes`, `forest_massifs`, `sensitive_sites`, `restricted_airspace`, `water_points` | `fn_wilaya_for_point(geom)` : limites officielles si importées, sinon chef-lieu le plus proche (`is_approx`) |
| Utilisateurs | `users`, `audit_log` | Rôles = ENUM `user_role` |
| Paramètres | `app_settings`, `alert_rules`, `alert_rule_hits` | JSON versionné via l'audit |
| Météo | `weather_stations`, `station_positions`, `weather_observations` | `UNIQUE(station_id, observed_at)` ; `observed_at` / `received_at` / `processed_at` ; `quality_flag` ok/suspect/rejete + `quality_notes` |
| Surveillance | `lookout_posts`, `lookout_observations`, `cameras`, `camera_detections`, `drones` | |
| Satellite | `satellite_detections` | `UNIQUE(source, external_id)` ; `confidence` brute + `confidence_norm` |
| Alertes | `alerts`, `alert_observations`, `alert_status_history` | Alerte = événement consolidé ; observation = signal brut avec `correlation` (raison du rattachement) et `idempotency_key` |
| Public | `public_reports` | `ip_hash` (jamais l'IP), `contact_phone` à accès restreint, `trust_score` + `trust_details`, `duplicate_of` |
| Vérification | `verification_missions` | `proposal` (JSON du calcul), `zone`, `route`, validation et résultat nominatifs |
| Incendies | `fires`, `fire_perimeters` | `area_ha` colonne générée `ST_Area(geom::geography)/10000` ; **observé uniquement** |
| Notifications | `notifications`, `notification_reads` | `delivery` = état par canal (`non_configure` si aucun fournisseur) |
| Automatisation | `job_runs`, `connector_status` | `UNIQUE(job_name, slot_key)` = idempotence du cycle |
| Historique (002) | `historical_imports`, `fire_history` ; colonnes `fires.external_ref` (unique), `confirmation_status`, `declared_area_ha`, `damages`, `quality_flags`, `version` | Édition versionnée avant/après |
| Danger / ML (002) | `fwi_daily` (unique station + jour), `ml_models`, `risk_maps` (grille + valeurs REAL[] + classes + métadonnées) | |
| Simulation (002) | `simulations`, `simulated_perimeters` | Table distincte des périmètres observés |
| Notifications / mobile (002) | colonnes `notifications.audience/status/approved_by…`, `push_tokens`, `mobile_sync_log`, `media_files`, `drone_tracks` ; `public_reports.client_uuid` (unique) | |

## Traçabilité des dates
Chaque donnée de capteur conserve : date d'observation (`observed_at`), date de réception (`received_at`), date de traitement (`processed_at` pour la météo), source et niveau de qualité.

## Données de démonstration
Toutes les tables métier ont une colonne `is_demo`. Le jeu de démonstration (`backend/src/database/demoSeed.ts`) est **entièrement fictif** : massifs = cercles irréguliers centrés sur des massifs réels, stations/vigies/caméras/drones inventés, 48 incendies historiques 2021-2025 inventés (ellipses), météo synthétique. Les 58 wilayas (`database/seed/01_wilayas.sql`) sont réelles, avec des positions de chef-lieu approximatives et sans limites.

## Ajouter une migration
Créer `database/migrations/002_xxx.sql` puis `npm run db:migrate`. Chaque fichier est appliqué une seule fois, dans une transaction (`schema_migrations`).
