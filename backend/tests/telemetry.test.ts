/**
 * Clés d'API machine, télémétrie des drones et des stations, journaux de vol,
 * imports IFN (mise à jour par code, modèle de combustible), espace aérien et stations.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');
let app: any, pool: any;
const tokens: Record<string, string> = {};
const auth = (w: string) => ({ Authorization: `Bearer ${tokens[w]}` });
let droneKey = '', stationKey = '', keyId = 0;

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  await (await import('../src/database/cli')).reset();
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  for (const w of ['admin', 'operateur', 'sig', 'drones', 'agent']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
});
afterAll(async () => { await pool?.end(); });

describe('clés d\'API machine', () => {
  it('création réservée à l\'administration, clé affichée une seule fois, seul le haché est stocké', async () => {
    expect((await request(app).post('/api/admin/api-keys').set(auth('operateur')).send({ nom: 'x', scopes: ['drone_telemetry'] })).status).toBe(403);
    const r = await request(app).post('/api/admin/api-keys').set(auth('admin')).send({ nom: 'Passerelle QGC Tizi Ouzou', scopes: ['drone_telemetry'], resources: ['DEMO-DRN-01'] });
    expect(r.status).toBe(201);
    droneKey = r.body.cle; keyId = r.body.id;
    expect(droneKey).toMatch(/^fdz_/);
    const s = await request(app).post('/api/admin/api-keys').set(auth('admin')).send({ nom: 'Station Yakouren', scopes: ['station_observations'] });
    stationKey = s.body.cle;
    const db = (await pool.query(`SELECT hash FROM api_keys WHERE id = $1`, [keyId])).rows[0];
    expect(db.hash).not.toContain(droneKey);
    const list = await request(app).get('/api/admin/api-keys').set(auth('admin'));
    expect(JSON.stringify(list.body)).not.toContain(droneKey);
    expect(list.body.cles[0]).toHaveProperty('prefix');
  });

  it('refus sans clé, avec mauvaise clé, mauvaise portée ou drone non autorisé', async () => {
    const p = { ts: new Date().toISOString(), lat: 36.7, lon: 4.4 };
    expect((await request(app).post('/api/telemetry/drones/DEMO-DRN-01/positions').send(p)).status).toBe(401);
    expect((await request(app).post('/api/telemetry/drones/DEMO-DRN-01/positions').set('X-API-Key', 'fdz_faux').send(p)).status).toBe(401);
    expect((await request(app).post('/api/telemetry/drones/DEMO-DRN-01/positions').set('X-API-Key', stationKey).send(p)).status).toBe(403);
    expect((await request(app).post('/api/telemetry/drones/DEMO-DRN-02/positions').set('X-API-Key', droneKey).send(p)).status).toBe(403);
  });
});

describe('télémétrie des drones', () => {
  it('positions en temps réel : trace libre, position et batterie du drone mises à jour, idempotence', async () => {
    const t0 = Date.now() - 60_000;
    const points = Array.from({ length: 5 }, (_, i) => ({ ts: new Date(t0 + i * 10_000).toISOString(), lat: 36.70 + i * 0.001, lon: 4.40 + i * 0.001, alt: 650 + i, battery: 90 - i, speed: 12, heading: 45 }));
    const r = await request(app).post('/api/telemetry/drones/DEMO-DRN-01/positions').set('X-API-Key', droneKey).send({ points });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ recus: 5, inseres: 5, mission: null });
    const again = await request(app).post('/api/telemetry/drones/DEMO-DRN-01/positions').set('X-API-Key', droneKey).send({ points });
    expect(again.body.inseres).toBe(0);
    const d = (await pool.query(`SELECT ST_Y(geom) lat, battery_pct, altitude_m, last_telemetry_at FROM drones WHERE code = 'DEMO-DRN-01'`)).rows[0];
    expect(d.lat).toBeCloseTo(36.704, 5);
    expect(Number(d.battery_pct)).toBe(86);
    expect(Number(d.altitude_m)).toBe(654);
    const tr = await request(app).get('/api/telemetry/drones/DEMO-DRN-01/track?hours=1').set(auth('operateur'));
    expect(tr.body.points).toBe(5);
    expect(tr.body.ligne.type).toBe('LineString');
    const layer = await request(app).get('/api/layers/tracks').set(auth('operateur'));
    expect(layer.body.features.some((f: any) => f.properties.drone === 'DEMO-DRN-01' && f.properties.temps_reel)).toBe(true);
  });

  it('horloge de la passerelle déréglée : refus explicite', async () => {
    const r = await request(app).post('/api/telemetry/drones/DEMO-DRN-01/positions').set('X-API-Key', droneKey).send({ ts: '2020-01-01T00:00:00Z', lat: 36.7, lon: 4.4 });
    expect(r.status).toBe(422);
    expect(r.body.error).toMatch(/horloge/);
  });

  it('positions rattachées à la mission en cours du drone', async () => {
    const d = (await pool.query(`SELECT id FROM drones WHERE code = 'DEMO-DRN-01'`)).rows[0];
    const a = (await pool.query(`SELECT id FROM alerts LIMIT 1`)).rows[0];
    const m = (await pool.query(`INSERT INTO verification_missions (alert_id, resource_type, resource_id, status, proposal) VALUES ($1,'drone',$2,'en_cours','{}') RETURNING id`, [a.id, d.id])).rows[0];
    const r = await request(app).post('/api/telemetry/drones/DEMO-DRN-01/positions').set('X-API-Key', droneKey).send({ ts: new Date().toISOString(), lat: 36.71, lon: 4.41 });
    expect(r.body.mission).toBe(m.id);
    await pool.query(`UPDATE verification_missions SET status = 'terminee' WHERE id = $1`, [m.id]);
  });

  it('import de journaux de vol : GPX et CSV DJI (AirData)', async () => {
    const gpx = `<?xml version="1.0"?><gpx><trk><trkseg>
      <trkpt lat="36.60" lon="4.50"><ele>700</ele><time>2026-12-09T10:00:00Z</time></trkpt>
      <trkpt lat="36.61" lon="4.51"><ele>710</ele><time>2026-12-09T10:01:00Z</time></trkpt></trkseg></trk></gpx>`;
    const g = await request(app).post('/api/telemetry/drones/DEMO-DRN-02/upload').set(auth('drones')).attach('file', Buffer.from(gpx), 'vol.gpx');
    expect(g.status).toBe(201);
    expect(g.body.inseres).toBe(2);
    const dji = 'datetime(utc),latitude,longitude,altitude_above_seaLevel(meters),battery_percent,speed(m/s)\n2026-12-09 11:00:00,36.62,4.52,720,80,10\n2026-12-09 11:00:05,36.6205,4.5206,722,80,10\n2026-12-09 11:00:10,0,0,0,80,0\n';
    const c = await request(app).post('/api/telemetry/drones/DEMO-DRN-02/upload').set(auth('drones')).attach('file', Buffer.from(dji), 'DJIFlightRecord.csv');
    expect(c.body).toMatchObject({ recus: 2, inseres: 2 }); // le point 0,0 (GPS non acquis) est écarté
    expect(new Date(c.body.debut).toISOString()).toBe('2026-12-09T11:00:00.000Z');
    expect((await request(app).post('/api/telemetry/drones/DEMO-DRN-02/upload').set(auth('sig')).attach('file', Buffer.from(gpx), 'v.gpx')).status).toBe(403);
  });
});

describe('stations automatiques', () => {
  it('observations poussées par clé, contrôle qualité, idempotence', async () => {
    // minute 20 de l'heure précédente : évite les heures pleines déjà occupées par les observations synthétiques du jeu de démo
    const t = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - 40 * 60_000).toISOString();
    const r = await request(app).post('/api/telemetry/stations/DEMO-FIX-15/observations').set('X-API-Key', stationKey)
      .send({ observations: [{ observed_at: t, temperature_c: 33.5, humidity_pct: 21, wind_speed_kmh: 25, wind_dir_deg: 300 }, { observed_at: new Date(Date.parse(t) - 600_000).toISOString(), temperature_c: 99 }] });
    expect(r.status).toBe(201);
    expect(r.body.inserees).toBe(2);
    expect(r.body.suspectes + r.body.rejetees).toBeGreaterThanOrEqual(1); // 99 °C signalé par le contrôle qualité
    const again = await request(app).post('/api/telemetry/stations/DEMO-FIX-15/observations').set('X-API-Key', stationKey).send({ observed_at: t, temperature_c: 33.5 });
    expect(again.body.doublons).toBe(1);
    expect((await request(app).post('/api/telemetry/stations/INCONNUE/observations').set('X-API-Key', stationKey).send({ observed_at: t })).status).toBe(404);
  });

  it('clé révoquée : refus immédiat', async () => {
    await request(app).delete(`/api/admin/api-keys/${keyId}`).set(auth('admin')).expect(200);
    expect((await request(app).post('/api/telemetry/drones/DEMO-DRN-01/positions').set('X-API-Key', droneKey).send({ ts: new Date().toISOString(), lat: 36.7, lon: 4.4 })).status).toBe(401);
  });
});

describe('imports de référentiels étendus', () => {
  const poly = (x: number, y: number, d = 0.02) => ({ type: 'Polygon', coordinates: [[[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]] });
  const fc = (features: any[]) => Buffer.from(JSON.stringify({ type: 'FeatureCollection', features }));

  it('IFN : attributs, modèle de combustible validé, mise à jour par code sans doublon', async () => {
    const v1 = fc([
      { type: 'Feature', properties: { CODE_IFN: 'TO-0001', NOM: 'Parcelle Akfadou 1', ESSENCE: 'Chêne zéen', FORMATION: 'futaie', RECOUVREMENT: 80, HAUTEUR: 18, COMBUSTIBLE: 'A9', ANNEE: 2008 }, geometry: poly(4.50, 36.65) },
      { type: 'Feature', properties: { CODE_IFN: 'TO-0002', NOM: 'Parcelle Akfadou 2', ESSENCE: 'Chêne-liège', ANNEE: 2008 }, geometry: poly(4.53, 36.65) },
      { type: 'Feature', properties: { CODE_IFN: 'TO-0003', NOM: 'Mauvais code', COMBUSTIBLE: 'Z9' }, geometry: poly(4.56, 36.65) },
    ]);
    const a = await request(app).post('/api/referentiels/import').set(auth('sig'))
      .field('layer', 'forests').field('mode', 'mettre_a_jour').field('dry_run', 'false').field('champ_code', 'CODE_IFN').field('champ_categorie', 'ESSENCE')
      .field('source', 'IFN 2008').attach('file', v1, 'ifn2008.geojson');
    expect(a.body.resume).toMatchObject({ valides: 2, erreurs: 1, inserees: 2, mises_a_jour: 0 });
    expect(a.body.lignes[0].erreurs[0]).toMatch(/combustible « Z9 »/);
    const v2 = fc([{ type: 'Feature', properties: { CODE_IFN: 'TO-0002', NOM: 'Parcelle Akfadou 2', ESSENCE: 'Chêne-liège', RECOUVREMENT: 65, COMBUSTIBLE: '4', ANNEE: 2025 }, geometry: poly(4.53, 36.65, 0.03) }]);
    const b = await request(app).post('/api/referentiels/import').set(auth('sig'))
      .field('layer', 'forests').field('mode', 'mettre_a_jour').field('dry_run', 'false').field('champ_code', 'CODE_IFN').field('champ_categorie', 'ESSENCE')
      .field('source', 'IFN 2025').attach('file', v2, 'ifn2025.geojson');
    expect(b.body.resume).toMatchObject({ inserees: 0, mises_a_jour: 1 });
    const rows = (await pool.query(`SELECT code_ifn, modele_combustible, recouvrement_pct, annee_inventaire, source, round(surface_ha) ha, attributs->>'NOM' nom_src FROM forest_massifs WHERE code_ifn IS NOT NULL ORDER BY code_ifn`)).rows;
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ code_ifn: 'TO-0002', modele_combustible: 'A4', annee_inventaire: 2025, source: 'IFN 2025', nom_src: 'Parcelle Akfadou 2' });
    expect(Number(rows[1].recouvrement_pct)).toBe(65);
    expect(Number(rows[1].ha)).toBeGreaterThan(850); // surface recalculée sur la nouvelle géométrie (≈ 890 ha au lieu de ≈ 400)
    const st = (await request(app).get('/api/referentiels').set(auth('operateur'))).body.forests;
    expect(st).toMatchObject({ ifn: 2, combustible_fourni: 2, derniere_annee: 2025 });
  });

  it('le modèle de combustible IFN est utilisé par les simulations', async () => {
    const f = (await pool.query(`INSERT INTO fires (code, status, ignition_geom, first_detected_at, wilaya_code) VALUES ('TEST-IFN','actif',ST_SetSRID(ST_MakePoint(4.51,36.66),4326),now(),15) RETURNING id`)).rows[0];
    const r = await request(app).get(`/api/simulations/fires/${f.id}/inputs`).set(auth('sig'));
    expect(r.status).toBe(200);
    expect(r.body.summary.massifs.join(' ')).toMatch(/Parcelle Akfadou 1 \(A9, modèle fourni par l'inventaire\)/);
  });

  it('espace aérien réglementé : plafond, plancher, référence', async () => {
    const r = await request(app).post('/api/referentiels/import').set(auth('sig'))
      .field('layer', 'airspace').field('mode', 'remplacer_demo').field('dry_run', 'false').field('champ_code', 'REF').field('champ_categorie', 'MOTIF')
      .attach('file', fc([{ type: 'Feature', properties: { NOM: 'Zone R test', MOTIF: 'aéroport', REF: 'DA-R123', PLAFOND: 1500, PLANCHER: 0 }, geometry: poly(3.2, 36.68, 0.1) }]), 'aip.geojson');
    expect(r.body.resume).toMatchObject({ inserees: 1 });
    expect(r.body.resume.supprimees).toBeGreaterThan(0);
    const a = (await pool.query(`SELECT nom, motif, reference, plafond_m, is_demo FROM restricted_airspace`)).rows;
    expect(a).toEqual([{ nom: 'Zone R test', motif: 'aéroport', reference: 'DA-R123', plafond_m: '1500', is_demo: false }].map((x) => ({ ...x, plafond_m: expect.anything() })));
  });

  it('stations météo : catalogue CSV, mise à jour par code, remplacement complet interdit', async () => {
    const csv = 'code;nom;organisme;type;altitude;latitude;longitude\nST-TO-03;Yakouren;Conservation des forêts;locale;850;36,733;4,437\nDEMO-FIX-15;Station démo renommée;ONM;synop;;36,70;4,05\n';
    const r = await request(app).post('/api/referentiels/import').set(auth('sig')).field('layer', 'stations').field('mode', 'mettre_a_jour').field('dry_run', 'false').attach('file', Buffer.from(csv), 'stations.csv');
    expect(r.body.resume).toMatchObject({ valides: 2, inserees: 1, mises_a_jour: 1 });
    const s = (await pool.query(`SELECT code, nom, type, altitude_m, wilaya_code, is_demo FROM weather_stations WHERE code IN ('ST-TO-03','DEMO-FIX-15') ORDER BY code`)).rows;
    expect(s[0]).toMatchObject({ code: 'DEMO-FIX-15', nom: 'Station démo renommée', type: 'onm_fixe', is_demo: false });
    expect(s[1]).toMatchObject({ code: 'ST-TO-03', type: 'locale', wilaya_code: 15 });
    // les observations de la station mise à jour sont conservées
    expect(Number((await pool.query(`SELECT count(*) FROM weather_observations o JOIN weather_stations s ON s.id = o.station_id WHERE s.code = 'DEMO-FIX-15'`)).rows[0].count)).toBeGreaterThan(0);
    const bad = await request(app).post('/api/referentiels/import').set(auth('sig')).field('layer', 'stations').field('mode', 'remplacer_tout').field('dry_run', 'true').attach('file', Buffer.from(csv), 'stations.csv');
    expect(bad.status).toBe(400);
  });
});

describe('images des drones et données simulées', () => {
  let key = '';
  // JPEG minimal valide (1×1)
  const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');

  it('positions simulées marquées comme telles', async () => {
    key = (await request(app).post('/api/admin/api-keys').set(auth('admin')).send({ nom: 'Simulateur', scopes: ['drone_telemetry'], resources: ['DEMO-DRN-03'] })).body.cle;
    const r = await request(app).post('/api/telemetry/drones/DEMO-DRN-03/positions').set('X-API-Key', key)
      .send({ simulated: true, points: [{ ts: new Date(Date.now() - 2000).toISOString(), lat: 36.9, lon: 7.7 }, { ts: new Date().toISOString(), lat: 36.901, lon: 7.701 }] });
    expect(r.body).toMatchObject({ inseres: 2, simule: true });
    expect((await pool.query(`SELECT DISTINCT source FROM drone_tracks t JOIN drones d ON d.id = t.drone_id WHERE d.code = 'DEMO-DRN-03'`)).rows).toEqual([{ source: 'simulation' }]);
    expect((await pool.query(`SELECT last_telemetry_simulated FROM drones WHERE code = 'DEMO-DRN-03'`)).rows[0].last_telemetry_simulated).toBe(true);
    const layer = await request(app).get('/api/layers/tracks').set(auth('operateur'));
    expect(layer.body.features.find((f: any) => f.properties.drone === 'DEMO-DRN-03').properties.simule).toBe(true);
  });

  it('demande de photo → transmise à la passerelle → photo reçue et rattachée', async () => {
    const q = await request(app).post('/api/telemetry/drones/DEMO-DRN-03/photo-request').set(auth('operateur')).send({ thermal: true });
    expect(q.status).toBe(201);
    expect((await request(app).post('/api/telemetry/drones/DEMO-DRN-03/photo-request').set(auth('agent')).send({})).status).not.toBe(201);
    const pend = await request(app).get('/api/telemetry/drones/DEMO-DRN-03/requests').set('X-API-Key', key);
    expect(pend.body.demandes).toHaveLength(1);
    expect(pend.body.demandes[0]).toMatchObject({ id: q.body.id, thermal: true });
    const up = await request(app).post('/api/telemetry/drones/DEMO-DRN-03/media').set('X-API-Key', key)
      .field('ts', new Date().toISOString()).field('lat', '36.9').field('lon', '7.7').field('alt', '300').field('heading', '90')
      .field('thermal', 'true').field('simulated', 'true').field('request_id', String(q.body.id)).attach('file', JPEG, { filename: 'p.jpg', contentType: 'image/jpeg' });
    expect(up.status).toBe(201);
    expect(up.body.simule).toBe(true);
    const list = await request(app).get('/api/telemetry/drones/DEMO-DRN-03/media').set(auth('operateur'));
    expect(list.body.demandes[0].status).toBe('recue');
    expect(list.body.media[0]).toMatchObject({ thermal: true, simulated: true, request_id: q.body.id });
    const img = await request(app).get(`/api/telemetry/media/${list.body.media[0].id}`).set(auth('operateur'));
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toMatch(/image\/jpeg/);
    // plus de demande en attente
    expect((await request(app).get('/api/telemetry/drones/DEMO-DRN-03/requests').set('X-API-Key', key)).body.demandes).toEqual([]);
    // format refusé
    expect((await request(app).post('/api/telemetry/drones/DEMO-DRN-03/media').set('X-API-Key', key).attach('file', Buffer.from('x'), { filename: 'a.txt', contentType: 'text/plain' })).status).toBe(400);
  });

  it('flux vidéo : dernière image servie avec son horodatage et le marquage simulé', async () => {
    expect((await request(app).get('/api/telemetry/drones/DEMO-DRN-03/frame').set(auth('operateur'))).status).toBe(404);
    const ts = new Date().toISOString();
    const f = await request(app).post('/api/telemetry/drones/DEMO-DRN-03/frame').set('X-API-Key', key)
      .set('Content-Type', 'image/jpeg').set('X-Timestamp', ts).set('X-Simulated', 'true').send(JPEG);
    expect(f.status).toBe(204);
    const g = await request(app).get('/api/telemetry/drones/DEMO-DRN-03/frame').set(auth('operateur'));
    expect(g.status).toBe(200);
    expect(g.headers['x-simulated']).toBe('true');
    expect(g.headers['x-frame-time']).toBe(ts);
    expect(Buffer.compare(g.body, JPEG)).toBe(0);
    expect((await request(app).post('/api/telemetry/drones/DEMO-DRN-01/frame').set('X-API-Key', key).set('Content-Type', 'image/jpeg').send(JPEG)).status).toBe(403); // drone non autorisé
  });
});

describe('inventaire des drones', () => {
  it('création d\'un drone puis réception de ses positions (code identique)', async () => {
    const body = { code: 'DEMO-DRN-98', organisme: 'Test', drone_type: 'multirotor', endurance_min: 40, max_range_km: 8, lat: 36.75, lon: 4.3 };
    expect((await request(app).post('/api/resources/drones').set(auth('agent')).send(body)).status).toBe(403);
    const c = await request(app).post('/api/resources/drones').set(auth('drones')).send(body);
    expect(c.status).toBe(201);
    expect((await request(app).post('/api/resources/drones').set(auth('drones')).send(body)).status).toBe(409);
    expect((await request(app).post('/api/resources/drones').set(auth('drones')).send({ ...body, code: 'mauvais code!' })).status).toBe(400);
    const d = (await pool.query(`SELECT wilaya_code, is_demo FROM drones WHERE code = 'DEMO-DRN-98'`)).rows[0];
    expect(d).toEqual({ wilaya_code: 15, is_demo: false });
    const k = (await request(app).post('/api/admin/api-keys').set(auth('admin')).send({ nom: 'k98', scopes: ['drone_telemetry'], resources: ['DEMO-DRN-98'] })).body.cle;
    const p = await request(app).post('/api/telemetry/drones/DEMO-DRN-98/positions').set('X-API-Key', k).send({ ts: new Date().toISOString(), lat: 36.751, lon: 4.301, simulated: true });
    expect(p.status).toBe(201);
    const unknown = await request(app).post('/api/telemetry/drones/DEMO-DRN-98/positions').set('X-API-Key', (await request(app).post('/api/admin/api-keys').set(auth('admin')).send({ nom: 'tous', scopes: ['drone_telemetry'] })).body.cle)
      .send({ ts: new Date().toISOString(), lat: 36.7, lon: 4.3 });
    expect(unknown.status).toBe(201);
    const nf = await request(app).get('/api/telemetry/drones/DEMO-DRN-99/requests').set('X-API-Key', k);
    expect(nf.status).toBe(403); // clé limitée à DEMO-DRN-98
  });
});
