/**
 * Jeu de données de DÉMONSTRATION. Tout est FICTIF et marqué is_demo = true :
 * contours de massifs approximatifs, stations, vigies, caméras, drones, enjeux, incendies historiques.
 * Les positions des massifs s'inspirent de massifs réels mais les contours sont générés
 * (cercles irréguliers) : ils ne doivent jamais être utilisés comme données de référence.
 */
import bcrypt from 'bcryptjs';
import { destinationPoint } from '@fdz/shared';
import { one, pool, query } from './pool';
import { fillDemoWeather } from '../services/demoWeather';
import { ingestObservation, setAlertStatus } from '../alerts/engine';
import { ingestDetections } from '../integrations/firms';
import { runMultiSourceScenario } from '../modules/demo.routes';
import { computeFwiRange, generateDangerMap } from '../risk/maps';

let seedState = 20260708;
const rnd = () => ((seedState = (seedState * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];

export const DEMO_PASSWORD = 'Demo!2026';

const MASSIFS = [
  { nom: 'Akfadou', lon: 4.55, lat: 36.66, r: 9, ess: 'Chêne zéen et chêne afarès' },
  { nom: 'Yakouren', lon: 4.43, lat: 36.73, r: 6, ess: 'Chêne-liège' },
  { nom: 'Djurdjura', lon: 4.15, lat: 36.46, r: 8, ess: 'Cèdre de l\'Atlas' },
  { nom: 'Chréa', lon: 2.88, lat: 36.42, r: 7, ess: 'Cèdre de l\'Atlas' },
  { nom: 'Edough', lon: 7.65, lat: 36.90, r: 8, ess: 'Chêne-liège' },
  { nom: 'El Kala', lon: 8.38, lat: 36.84, r: 10, ess: 'Chêne-liège' },
  { nom: 'Babors', lon: 5.45, lat: 36.52, r: 7, ess: 'Cèdre et sapin de Numidie' },
  { nom: 'Guerrouch', lon: 5.95, lat: 36.73, r: 7, ess: 'Chêne-liège et chêne zéen' },
  { nom: 'Collo', lon: 6.50, lat: 36.97, r: 7, ess: 'Chêne-liège' },
  { nom: 'Beni Salah', lon: 7.75, lat: 36.55, r: 9, ess: 'Chêne-liège' },
  { nom: 'Ouarsenis', lon: 1.65, lat: 35.88, r: 8, ess: 'Cèdre et pin d\'Alep' },
  { nom: 'Monts de Tlemcen', lon: -1.33, lat: 34.80, r: 9, ess: 'Chêne vert et pin d\'Alep' },
  { nom: 'Belezma', lon: 6.03, lat: 35.60, r: 8, ess: 'Cèdre de l\'Atlas' },
  { nom: 'Senalba', lon: 3.20, lat: 34.70, r: 10, ess: 'Pin d\'Alep' },
];

function irregularPolygon(lon: number, lat: number, rKm: number, n = 18) {
  const pts: number[][] = [];
  for (let i = 0; i < n; i++) {
    const p = destinationPoint({ lon, lat }, (360 / n) * i, rKm * 1000 * (0.7 + rnd() * 0.5));
    pts.push([p.lon, p.lat]);
  }
  pts.push(pts[0]);
  return { type: 'Polygon', coordinates: [pts] };
}

/** Ellipse orientée (forme typique d'un feu poussé par le vent), surface cible en ha. */
function fireEllipse(lon: number, lat: number, areaHa: number, azimuth: number, elong = 2.2, n = 24) {
  const b = Math.sqrt((areaHa * 10000) / (Math.PI * elong));
  const a = b * elong;
  const center = destinationPoint({ lon, lat }, azimuth, a * 0.7); // le point d'éclosion est à l'arrière
  const pts: number[][] = [];
  for (let i = 0; i < n; i++) {
    const th = (2 * Math.PI * i) / n;
    const x = a * Math.cos(th) * (0.9 + rnd() * 0.2);
    const y = b * Math.sin(th) * (0.9 + rnd() * 0.2);
    const dist = Math.hypot(x, y);
    const ang = azimuth + (Math.atan2(y, x) * 180) / Math.PI;
    const p = destinationPoint(center, ang, dist);
    pts.push([p.lon, p.lat]);
  }
  pts.push(pts[0]);
  return { type: 'Polygon', coordinates: [pts] };
}

const PT = (a: number, b: number) => `ST_SetSRID(ST_MakePoint($${a},$${b}),4326)`;

export async function seedDemo() {
  const already = await one(`SELECT COUNT(*)::int n FROM users WHERE is_demo`);
  if (already!.n > 0) {
    console.log('  • données de démonstration déjà présentes (utiliser db:reset pour régénérer)');
    return;
  }
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const users: [string, string, string, number | null][] = [
    ['admin@demo.dz', 'Admin national (démo)', 'admin_national', null],
    ['operateur@demo.dz', 'Opératrice centre (démo)', 'operateur_centre', null],
    ['wilaya15@demo.dz', 'Responsable Tizi Ouzou (démo)', 'responsable_wilaya', 15],
    ['agent@demo.dz', 'Agent forestier (démo)', 'agent_forestier', 15],
    ['drones@demo.dz', 'Responsable drones (démo)', 'responsable_drones', null],
    ['vigie@demo.dz', 'Observateur vigie (démo)', 'observateur_vigie', 18],
    ['sig@demo.dz', 'Analyste SIG (démo)', 'analyste_sig', null],
    ['expert@demo.dz', 'Expert scientifique (démo)', 'expert_scientifique', null],
    ['telepilote@demo.dz', 'Télépilote Tizi Ouzou (démo)', 'telepilote', 15],
  ];
  for (const [email, name, role, w] of users)
    await query(`INSERT INTO users (email, password_hash, full_name, role, wilaya_code, is_demo) VALUES ($1,$2,$3,$4,$5,true)`, [email, hash, name, role, w]);
  const adminId = (await one(`SELECT id FROM users WHERE email='admin@demo.dz'`))!.id;
  const opId = (await one(`SELECT id FROM users WHERE email='operateur@demo.dz'`))!.id;

  // Massifs
  for (const m of MASSIFS)
    await query(
      `INSERT INTO forest_massifs (nom, wilaya_code, essence_dominante, geom, source, is_demo)
       VALUES ($1, (SELECT code FROM fn_wilaya_for_point(${PT(2, 3)})), $4, ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($5),4326)),
               'DÉMO – contour fictif approximatif', true)`,
      [`${m.nom} (démo)`, m.lon, m.lat, m.ess, JSON.stringify(irregularPolygon(m.lon, m.lat, m.r))]);

  // Stations fixes (au chef-lieu, identifiants fictifs)
  const fixed = [15, 6, 18, 21, 23, 36, 9, 26, 13, 5, 17, 2];
  for (const code of fixed) {
    const w = await one(`SELECT nom_fr, ST_X(chef_lieu) lon, ST_Y(chef_lieu) lat FROM wilayas WHERE code = $1`, [code]);
    await query(
      `INSERT INTO weather_stations (code, nom, organisme, type, geom, wilaya_code, altitude_m, acquisition_mode, is_demo)
       VALUES ($1,$2,'Station fictive (démo) – type ONM','onm_fixe',${PT(3, 4)},$5,$6,'api',true)`,
      [`DEMO-FIX-${String(code).padStart(2, '0')}`, `${w!.nom_fr} (démo)`, w!.lon, w!.lat, code, Math.round(20 + rnd() * 900)]);
  }
  const mobile = MASSIFS.slice(0, 5);
  for (const [i, m] of mobile.entries())
    await query(
      `INSERT INTO weather_stations (code, nom, organisme, type, geom, wilaya_code, altitude_m, acquisition_mode, is_demo)
       VALUES ($1,$2,'Conservation des forêts (démo)','mobile',${PT(3, 4)},(SELECT code FROM fn_wilaya_for_point(${PT(3, 4)})),$5,'iot',true)`,
      [`DEMO-MOB-0${i + 1}`, `Station portable ${m.nom} (démo)`, m.lon + 0.02, m.lat - 0.01, Math.round(400 + rnd() * 800)]);
  for (const [i, m] of MASSIFS.slice(5, 8).entries())
    await query(
      `INSERT INTO weather_stations (code, nom, organisme, type, geom, wilaya_code, altitude_m, acquisition_mode, is_demo)
       VALUES ($1,$2,'Partenaire local (démo)','locale',${PT(3, 4)},(SELECT code FROM fn_wilaya_for_point(${PT(3, 4)})),$5,'csv',true)`,
      [`DEMO-LOC-0${i + 1}${i === 2 ? '-HS' : ''}`, `Station locale ${m.nom} (démo)`, m.lon - 0.03, m.lat + 0.02, Math.round(200 + rnd() * 600)]);
  await query(`INSERT INTO station_positions (station_id, geom, comment) SELECT id, geom, 'Position initiale (démo)' FROM weather_stations`);
  const n = await fillDemoWeather(72);
  await query(`UPDATE weather_stations SET status = 'hors_ligne', last_seen_at = now() - interval '9 hours' WHERE code LIKE '%-HS'`);
  console.log(`  ✔ ${n} observations météo synthétiques`);

  // Vigies (2 par massif) et caméras (1 pour 2 massifs)
  for (const [i, m] of MASSIFS.entries()) {
    for (let k = 0; k < 2; k++) {
      const p = destinationPoint({ lon: m.lon, lat: m.lat }, k * 180 + rnd() * 90, (m.r - 2) * 1000);
      await query(
        `INSERT INTO lookout_posts (code, nom, wilaya_code, geom, altitude_m, visibility_radius_km, organisme, personnel, status, comm_means, is_demo)
         VALUES ($1,$2,(SELECT code FROM fn_wilaya_for_point(${PT(3, 4)})),${PT(3, 4)},$5,$6,'Conservation des forêts (démo)',$7,$8,'Radio VHF / téléphone',true)`,
        [`DEMO-VIG-${String(i * 2 + k + 1).padStart(2, '0')}`, `Vigie ${m.nom} ${k ? 'Est' : 'Ouest'} (démo)`, p.lon, p.lat,
         Math.round(700 + rnd() * 900), 12 + Math.round(rnd() * 8), '2 observateurs', i === 9 && k === 1 ? 'maintenance' : 'operationnel']);
    }
    if (i % 2 === 0) {
      const p = destinationPoint({ lon: m.lon, lat: m.lat }, 200 + rnd() * 40, (m.r + 3) * 1000);
      await query(
        `INSERT INTO cameras (code, nom, camera_type, geom, azimuth_deg, fov_deg, range_km, resolution, stream_protocol, stream_available, organisme, wilaya_code, is_demo)
         VALUES ($1,$2,$3,${PT(4, 5)},$6,$7,$8,'1920x1080 / 640x512','rtsp',false,'Conservation des forêts (démo)',(SELECT code FROM fn_wilaya_for_point(${PT(4, 5)})),true)`,
        [`DEMO-CAM-${String(i / 2 + 1).padStart(2, '0')}`, `Caméra ${m.nom} (démo)`, i % 4 === 0 ? 'bispectrale' : 'thermique', p.lon, p.lat,
         Math.round(((200 + 180) % 360 + rnd() * 20) % 360), 90, 15]);
    }
  }
  // Orientation des caméras vers le centre de leur massif
  await query(`UPDATE cameras c SET azimuth_deg = round(degrees(ST_Azimuth(c.geom, (SELECT ST_Centroid(f.geom) FROM forest_massifs f ORDER BY f.geom <-> c.geom LIMIT 1)))::numeric)`);

  // Drones
  const drones = [
    ['DEMO-DRN-01', 15, 'multirotor', 'Quadrirotor thermique (démo)', 45, 8, 45, true, 92, 'disponible'],
    ['DEMO-DRN-02', 6, 'vtol', 'VTOL longue portée (démo)', 120, 60, 75, true, 100, 'disponible'],
    ['DEMO-DRN-03', 23, 'vtol', 'VTOL thermique (démo)', 90, 30, 70, true, 80, 'disponible'],
    ['DEMO-DRN-04', 36, 'voilure_fixe', 'Voilure fixe (démo)', 180, 60, 90, true, 25, 'disponible'],
    ['DEMO-DRN-05', 9, 'multirotor', 'Hexarotor thermique (démo)', 40, 8, 45, true, 100, 'maintenance'],
    ['DEMO-DRN-06', 18, 'vtol', 'VTOL thermique (démo)', 90, 30, 70, true, 85, 'disponible'],
  ] as const;
  for (const d of drones) {
    const w = await one(`SELECT ST_X(chef_lieu) lon, ST_Y(chef_lieu) lat FROM wilayas WHERE code = $1`, [d[1]]);
    await query(
      `INSERT INTO drones (code, organisme, drone_type, modele, endurance_min, max_range_km, cruise_speed_kmh, has_visible_cam, has_thermal_cam,
          geom, home_geom, battery_pct, status, operator_name, wilaya_code, payload, is_demo)
       VALUES ($1,'Unité drones (démo)',$2,$3,$4,$5,$6,true,$7,${PT(8, 9)},${PT(8, 9)},$10,$11,'Télépilote (démo)',$12,$13,true)`,
      [d[0], d[2], d[3], d[4], d[5], d[6], d[7], w!.lon + 0.01, w!.lat, d[8], d[9], d[1],
       JSON.stringify({ capteurs: d[7] ? ['visible', 'thermique'] : ['visible'], gps: 'GNSS' })]);
  }

  // Enjeux, espace aérien réglementé, points d'eau
  for (const m of MASSIFS) {
    for (let k = 0; k < 2; k++) {
      const p = destinationPoint({ lon: m.lon, lat: m.lat }, rnd() * 360, (m.r + 1 + rnd() * 3) * 1000);
      await query(`INSERT INTO sensitive_sites (nom, categorie, geom, is_demo) VALUES ($1,$2,${PT(3, 4)},true)`,
        [`${pick(['Hameau', 'Village', 'École', 'Poste électrique'])} fictif ${m.nom} ${k + 1}`, pick(['habitations', 'habitations', 'école', 'infrastructure énergie']), p.lon, p.lat]);
    }
    const w = destinationPoint({ lon: m.lon, lat: m.lat }, rnd() * 360, m.r * 600);
    await query(`INSERT INTO water_points (nom, type, capacite_m3, geom, is_demo) VALUES ($1,$2,$3,${PT(4, 5)},true)`,
      [`Point d'eau ${m.nom} (démo)`, pick(['retenue collinaire', 'bassin DFCI', 'citerne']), Math.round(50 + rnd() * 2000), w.lon, w.lat]);
  }
  // Moyens de lutte fictifs : CCF et équipes de première intervention près des massifs, colonnes mobiles et
  // moyens aériens à quelques bases. Noms, effectifs et positions INVENTÉS (démonstration).
  const units: [string, string, string, string, number, number, number, number, string][] = [];
  for (const [i, m] of MASSIFS.entries()) {
    const b = destinationPoint({ lon: m.lon, lat: m.lat }, 150 + rnd() * 60, (m.r + 6 + rnd() * 6) * 1000);
    units.push([`DEMO-CCF-${String(i + 1).padStart(2, '0')}`, `CCF ${m.nom} (démo)`, 'ccf', 'Protection civile (démo)', 4, 6000, b.lon, b.lat, `Unité secondaire ${m.nom} (démo)`]);
    if (i % 2 === 0) {
      const e = destinationPoint({ lon: m.lon, lat: m.lat }, rnd() * 360, (m.r + 2) * 1000);
      units.push([`DEMO-EPI-${String(i / 2 + 1).padStart(2, '0')}`, `Équipe de première intervention ${m.nom} (démo)`, 'premiere_intervention', 'Conservation des forêts (démo)', 6, 600, e.lon, e.lat, `Maison forestière ${m.nom} (démo)`]);
      const pt = destinationPoint({ lon: m.lon, lat: m.lat }, rnd() * 360, (m.r + 4) * 1000);
      units.push([`DEMO-PAT-${String(i / 2 + 1).padStart(2, '0')}`, `Patrouille ${m.nom} (démo)`, 'patrouille', 'Conservation des forêts (démo)', 2, 0, pt.lon, pt.lat, `Poste forestier ${m.nom} (démo)`]);
    }
  }
  for (const [k, code] of [15, 23, 6, 13].entries()) {
    const w = await one(`SELECT ST_X(chef_lieu) lon, ST_Y(chef_lieu) lat FROM wilayas WHERE code = $1`, [code]);
    units.push([`DEMO-COL-0${k + 1}`, `Colonne mobile n°${k + 1} (démo)`, 'colonne_mobile', 'Protection civile (démo)', 40, 24000, w!.lon - 0.02, w!.lat - 0.02, 'Unité principale (démo)']);
  }
  units.push(['DEMO-HEL-01', 'Hélicoptère bombardier d\'eau 1 (démo)', 'helicoptere', 'Moyens aériens (démo)', 3, 1500, 3.215, 36.69, 'Base aérienne Alger (démo)']);
  units.push(['DEMO-HEL-02', 'Hélicoptère bombardier d\'eau 2 (démo)', 'helicoptere', 'Moyens aériens (démo)', 3, 1500, 7.81, 36.82, 'Base aérienne Annaba (démo)']);
  units.push(['DEMO-AVB-01', 'Avion bombardier d\'eau (démo)', 'avion_bombardier', 'Moyens aériens (démo)', 2, 6000, 5.07, 36.71, 'Base aérienne Béjaïa (démo)']);
  const speeds: Record<string, number> = { ccf: 50, colonne_mobile: 45, premiere_intervention: 55, patrouille: 50, helicoptere: 200, avion_bombardier: 300 };
  for (const u of units)
    await query(
      `INSERT INTO intervention_units (code, nom, type, organisme, effectif, capacite_eau_l, vitesse_kmh, base_geom, position_geom, base_nom, wilaya_code, statut, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,${PT(8, 9)},${PT(8, 9)},$10,(SELECT code FROM fn_wilaya_for_point(${PT(8, 9)})),$11,true)`,
      [u[0], u[1], u[2], u[3], u[4], u[5] || null, speeds[u[2]], u[6], u[7], u[8], u[0] === 'DEMO-CCF-11' ? 'indisponible' : 'disponible']);

  // Points de rassemblement fictifs (2 par massif, à l'extérieur du massif)
  for (const m of MASSIFS) {
    for (let k = 0; k < 2; k++) {
      const p = destinationPoint({ lon: m.lon, lat: m.lat }, k * 180 + 30 + rnd() * 60, (m.r + 3 + rnd() * 2) * 1000);
      await query(`INSERT INTO assembly_points (nom, nom_ar, type, geom, capacite, wilaya_code, source, is_demo)
                   VALUES ($1,$2,$3,${PT(4, 5)},$6,(SELECT code FROM fn_wilaya_for_point(${PT(4, 5)})),'démonstration',true)`,
        [`${k ? 'Stade' : 'Place'} fictif(ve) ${m.nom} (démo)`, `نقطة تجمع ${m.nom} (تجريبي)`, k ? 'centre_accueil' : 'point_rassemblement', p.lon, p.lat, k ? 800 : 300]);
    }
  }
  for (const [nom, lon, lat, r] of [['Aéroport Annaba (zone démo)', 7.81, 36.82, 8], ['Aéroport Béjaïa (zone démo)', 5.07, 36.71, 6], ['Aéroport Alger (zone démo)', 3.215, 36.69, 10], ['Zone réglementée fictive', 4.62, 36.70, 3]] as const)
    await query(`INSERT INTO restricted_airspace (nom, motif, plafond_m, geom, is_demo) VALUES ($1,'Démonstration – non réglementaire',$2, ST_Multi(ST_Buffer(${PT(3, 4)}::geography, $5)::geometry), true)`,
      [nom, 1500, lon, lat, r * 1000]);

  // Incendies historiques fictifs 2021-2025 (périmètres finaux elliptiques)
  const causes = ['Inconnue', 'Travaux agricoles', 'Imprudence', 'Malveillance présumée', 'Foudre', 'Inconnue'];
  for (let i = 0; i < 48; i++) {
    const m = pick(MASSIFS);
    const year = 2021 + Math.floor(rnd() * 5);
    const month = 6 + Math.floor(rnd() * 4);
    const day = 1 + Math.floor(rnd() * 28);
    const ign = destinationPoint({ lon: m.lon, lat: m.lat }, rnd() * 360, rnd() * m.r * 700);
    const area = Math.round(Math.exp(1 + rnd() * 6.2)); // ~3 ha à ~1 300 ha (distribution log-uniforme)
    const start = new Date(Date.UTC(year, month - 1, day, 10 + Math.floor(rnd() * 8), Math.floor(rnd() * 60)));
    const f = await one(
      `INSERT INTO fires (code, status, ignition_geom, first_detected_at, estimated_ignition_at, controlled_at, extinguished_at, wilaya_code,
          vegetation_type, cause_probable, is_historical, is_demo)
       VALUES ('HIST-DEMO-' || lpad($1::text, 4, '0'), 'eteint', ${PT(2, 3)}, $4::timestamptz, $4::timestamptz - interval '25 minutes',
               $4::timestamptz + make_interval(hours => $5::int), $4::timestamptz + make_interval(hours => $5::int + 12), (SELECT code FROM fn_wilaya_for_point(${PT(2, 3)})), $6, $7, true, true) RETURNING id`,
      [i + 1, ign.lon, ign.lat, start, 3 + Math.round(rnd() * 30), m.ess, pick(causes)]);
    await query(
      `INSERT INTO fire_perimeters (fire_id, observed_at, source, geom, is_final, comment, is_demo)
       VALUES ($1, $2, 'gps_terrain', ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($3),4326)), true, 'Périmètre final fictif (démo)', true)`,
      [f!.id, new Date(start.getTime() + 48 * 3600_000), JSON.stringify(fireEllipse(ign.lon, ign.lat, area, 90 + rnd() * 90))]);
  }

  // Détections satellitaires fictives : une en forêt, deux torchères au Sahara (filtrées : pas d'alerte)
  const now = Date.now();
  await ingestDetections([
    { source: 'DEMO_VIIRS', externalId: 'demo_seed_1', satellite: 'N', sensor: 'VIIRS', observedAt: new Date(now - 95 * 60000), lon: 8.33, lat: 36.86,
      confidenceRaw: 'n', confidenceNorm: 0.6, brightnessK: 333.4, frpMw: 6.1, pixelSizeM: 375, daynight: 'D' },
    { source: 'DEMO_VIIRS', externalId: 'demo_seed_2', satellite: 'N', sensor: 'VIIRS', observedAt: new Date(now - 95 * 60000), lon: 6.07, lat: 31.68,
      confidenceRaw: 'h', confidenceNorm: 0.9, brightnessK: 367.0, frpMw: 42.0, pixelSizeM: 375, daynight: 'D' },
    { source: 'DEMO_MODIS', externalId: 'demo_seed_3', satellite: 'Aqua', sensor: 'MODIS', observedAt: new Date(now - 200 * 60000), lon: 9.53, lat: 28.05,
      confidenceRaw: '87', confidenceNorm: 0.87, brightnessK: 351.2, frpMw: 55.3, pixelSizeM: 1000, daynight: 'D' },
  ], true);

  // Signalement citoyen isolé (non corroboré)
  await ingestObservation({
    sourceType: 'citoyen', observedAt: new Date(now - 40 * 60000), lon: 1.62, lat: 35.85, uncertaintyM: 2000, confidence: 0.45,
    description: '[DÉMO] Signalement public isolé : fumée au loin', isDemo: true,
  });

  // Scénario multi-sources (4 sources → 1 seule alerte)
  const sc = await runMultiSourceScenario({ lookoutCode: 'DEMO-VIG-01' });
  console.log(`  ✔ scénario multi-sources : ${sc.steps.length + 1} observations → ${sc.distinctAlerts} alerte(s) (${sc.alert?.code}, score ${sc.alert?.priority_score})`);

  // Incendie actif de démonstration (Edough) : vérification drone → confirmation → dossier → 3 périmètres
  const ign = destinationPoint({ lon: 7.65, lat: 36.90 }, 250, 2500);
  const t0 = now - 4 * 3600_000;
  const r1 = await ingestObservation({ sourceType: 'vigie', observedAt: new Date(t0), lon: ign.lon + 0.004, lat: ign.lat, uncertaintyM: 900, confidence: 0.85,
    description: '[DÉMO] Vigie Edough : fumée dense', isDemo: true });
  await ingestObservation({ sourceType: 'satellite_viirs', observedAt: new Date(t0 + 20 * 60000), lon: ign.lon, lat: ign.lat + 0.002, uncertaintyM: 270, confidence: 0.9,
    description: '[DÉMO] Anomalie thermique VIIRS', isDemo: true });
  const drone = await one(`SELECT id FROM drones WHERE code = 'DEMO-DRN-03'`);
  const m = await one(
    `INSERT INTO verification_missions (alert_id, resource_type, resource_id, status, proposal, proposed_by, validated_by, validated_at, started_at, closed_at, result, result_comment, is_demo)
     VALUES ($1,'drone',$2,'terminee','{"note":"démo"}',$3,$3, to_timestamp($4/1000.0), to_timestamp($4/1000.0), to_timestamp($5/1000.0),'feu_confirme','Front actif observé, propagation vers le sud-est (démo)', true) RETURNING id`,
    [r1.alertId, drone!.id, opId, t0 + 30 * 60000, t0 + 55 * 60000]);
  const c = await pool.connect();
  try {
    await setAlertStatus(r1.alertId, 'en_verification', opId, `Mission ${m!.id} (démo)`, c);
    await setAlertStatus(r1.alertId, 'confirmee', opId, 'Confirmé par drone (démo)', c);
  } finally { c.release(); }
  const fire = await one(
    `INSERT INTO fires (code, alert_id, status, ignition_geom, first_detected_at, estimated_ignition_at, wilaya_code, vegetation_type, responsible, is_demo)
     VALUES ('INC-DEMO-0001', $1, 'actif', ${PT(2, 3)}, to_timestamp($4/1000.0), to_timestamp($4/1000.0) - interval '20 minutes', 23, 'Chêne-liège et maquis', $5, true) RETURNING id`,
    [r1.alertId, ign.lon, ign.lat, t0, opId]);
  await query(`UPDATE alerts SET fire_id = $2 WHERE id = $1`, [r1.alertId, fire!.id]);
  const c2 = await pool.connect();
  try { await setAlertStatus(r1.alertId, 'incendie_actif', opId, 'Ouverture du dossier incendie (démo)', c2); } finally { c2.release(); }
  let prev: string | null = null;
  for (const [k, area] of [[3, 12], [2, 38], [1, 85]] as const) {
    const geo = JSON.stringify(fireEllipse(ign.lon, ign.lat, area, 135, 2));
    const r: any = await one(
      `INSERT INTO fire_perimeters (fire_id, observed_at, source, geom, comment, created_by, is_demo)
       VALUES ($1, to_timestamp($2/1000.0), $3,
         ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_Union(ST_SetSRID(ST_GeomFromGeoJSON($4),4326), COALESCE((SELECT geom FROM fire_perimeters WHERE id = $5::bigint), ST_GeomFromText('POLYGON EMPTY',4326)))),3)),
         'Périmètre observé fictif (démo)', $6, true) RETURNING id`,
      [fire!.id, now - k * 3600_000, k === 2 ? 'satellite' : 'drone', geo, prev, adminId]);
    prev = String(r.id);
  }
  // Moyens engagés sur l'incendie de démonstration
  await query(
    `WITH f AS (SELECT id FROM fires WHERE code = 'INC-DEMO-0001'), u AS (
       UPDATE intervention_units SET statut = 'engage', fire_id = (SELECT id FROM f), position_at = now() - interval '3 hours',
              position_geom = ST_Project((SELECT ignition_geom FROM fires WHERE code = 'INC-DEMO-0001')::geography, 1200, radians(200))::geometry
        WHERE code IN ('DEMO-CCF-05', 'DEMO-EPI-03') RETURNING id)
     INSERT INTO fire_engagements (fire_id, unit_id, engaged_at, engaged_by, mission)
     SELECT (SELECT id FROM f), u.id, now() - interval '3 hours', $1, 'Attaque du flanc sud (démo)' FROM u`, [opId]);

  // FWI et carte de danger à partir de la météo synthétique (3 jours)
  const fwi = await computeFwiRange(3);
  // Le FWI du jour n'existe qu'après l'observation de midi : avant midi (heure locale), on prend la veille
  const usable = fwi.filter((f) => f.calculees >= 3);
  if (!usable.length) throw new Error('FWI de démonstration non calculable (moins de 3 stations)');
  const lastDay = usable[usable.length - 1].jour;
  const dangerId = await generateDangerMap(lastDay, null);
  console.log(`  ✔ FWI calculé (${fwi.map((f) => f.calculees).join('/')} stations) et carte de danger n°${dangerId} du ${lastDay}`);
  // Prévisions synthétiques (source « api », étiquetées démo) → FWI prévu J+1…J+3 et cartes prévues
  const { fillDemoForecasts } = await import('../services/demoWeather');
  const { computeFwiForecast, generateForecastDangerMaps } = await import('../risk/forecast');
  const nf = await fillDemoForecasts();
  const ff = await computeFwiForecast();
  const fm = await generateForecastDangerMaps();
  console.log(`  ✔ ${nf} prévisions horaires SYNTHÉTIQUES, FWI prévu pour ${ff.stations} station(s), cartes prévues : ${fm.map((m) => m.carte ? m.echeance : `${m.echeance} non produite`).join(', ')}`);
  // Consigne publique d'exemple, validée par une seconde personne (double validation)
  const w15 = await one(`SELECT id FROM users WHERE email = 'wilaya15@demo.dz'`);
  await query(
    `INSERT INTO notifications (audience, status, level, title, body, title_ar, body_ar, wilaya_code, created_by, approved_by, approved_at, source, channels, delivery, expires_at, is_demo)
     VALUES ('public','publiee','vigilance','[DÉMO] Vigilance feux de forêt','Exemple fictif : temps chaud et sec. Évitez tout feu en forêt et signalez toute fumée.',
             '[تجريبي] يقظة حرائق الغابات','مثال وهمي: طقس حار وجاف. تجنبوا إشعال النار في الغابة وأبلغوا عن أي دخان.', 15, $1, $2, now(), 'Démonstration',
             ARRAY['in_app','push'], '{"in_app":"diffusee","push":"non_configure"}', now() + interval '3 days', true)`, [opId, w15!.id]);
  // Ordre de mission d'exemple : reconnaissance d'une zone de ~4 km² à ~4 km de la base du drone de Tizi Ouzou
  // (dans son rayon d'action), demandée par la wilaya au responsable des drones (à affecter)
  await query(
    `INSERT INTO verification_missions (kind, status, is_ordre, titre, priorite, instructions, zone, wilaya_code, proposal, proposed_by, is_demo)
     SELECT 'reconnaissance', 'demandee', true, '[DÉMO] Reconnaissance des lisières au sud-est de Tizi Ouzou', 'normale',
            'Exemple fictif : survoler les lisières côté habitations, photographier toute fumée.',
            ST_MakeEnvelope(ST_X(d.home_geom) + 0.025, ST_Y(d.home_geom) - 0.035, ST_X(d.home_geom) + 0.047, ST_Y(d.home_geom) - 0.017, 4326),
            15, '{}'::jsonb, $1, true
       FROM drones d WHERE d.code = 'DEMO-DRN-01'`, [w15!.id]);
  console.log('  ✔ données de démonstration créées (mot de passe des comptes : ' + DEMO_PASSWORD + ')');
}
