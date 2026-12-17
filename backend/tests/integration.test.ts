/**
 * Tests d'intégration : API complète contre une vraie base PostgreSQL/PostGIS de TEST (réinitialisée).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import { destinationPoint } from '@fdz/shared';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Les tests exigent une base dont le nom finit par _test');

let app: any;
let pool: any;
let runCycle: any;
const tokens: Record<string, string> = {};

async function login(email: string) {
  const r = await request(app).post('/api/auth/login').send({ email, password: 'Demo!2026' });
  expect(r.status).toBe(200);
  return r.body.token as string;
}
const auth = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const cli = await import('../src/database/cli');
  await cli.reset();
  ({ createApp: app } = await import('../src/app'));
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  runCycle = (await import('../src/scheduler/cycle')).runCycle;
  for (const who of ['admin', 'operateur', 'vigie', 'drones']) tokens[who] = await login(`${who}@demo.dz`);
});

afterAll(async () => {
  await pool?.end();
});

describe('socle', () => {
  it('santé + PostGIS', async () => {
    const r = await request(app).get('/api/health');
    expect(r.body.db.postgis).toMatch(/^3\./);
  });
  it('authentification et contrôle d\'accès', async () => {
    expect((await request(app).post('/api/auth/login').send({ email: 'admin@demo.dz', password: 'faux' })).status).toBe(401);
    expect((await request(app).get('/api/alerts')).status).toBe(401);
    const me = await request(app).get('/api/auth/me').set(auth('vigie'));
    expect(me.body.permissions).toContain('observations.create');
    expect(me.body.permissions).not.toContain('alerts.update_status');
  });
});

describe('signalements publics', () => {
  it('signalement, suivi, doublon, protections', async () => {
    const base = { lon: 1.05, lat: 35.25, location_method: 'carte', smoke: true, description: 'Fumée visible' }; // zone isolée (aucune alerte de démo)
    const r1 = await request(app).post('/api/public/reports').set('X-Forwarded-For', '10.0.0.1').send(base);
    expect(r1.status).toBe(201);
    expect(r1.body.reference).toMatch(/^SIG-/);
    const s = await request(app).get(`/api/public/reports/${r1.body.reference}`);
    expect(s.body.status).toBe('recu');
    expect(s.body).not.toHaveProperty('contact_phone');
    const r2 = await request(app).post('/api/public/reports').set('X-Forwarded-For', '10.0.0.1').send({ ...base, lon: 1.051 });
    expect(r2.body.duplicate).toBe(true);
    expect((await request(app).post('/api/public/reports').send({ ...base, website: 'spam' })).status).toBe(400);
    expect((await request(app).post('/api/public/reports').send({ ...base, lon: 20 })).status).toBe(400);
    expect((await request(app).post('/api/public/reports').send({ ...base, smoke: false })).status).toBe(400);
  });
});

describe('corrélation et cycle de vie d\'une alerte', () => {
  let alertId: string;
  let fireId: string;

  it('vigie + caméra proches → une seule alerte ; source lointaine → alerte distincte', async () => {
    const post = (await pool.query(`SELECT id, ST_X(geom) lon, ST_Y(geom) lat FROM lookout_posts WHERE code = 'DEMO-VIG-15'`)).rows[0];
    const v = await request(app).post(`/api/resources/lookouts/${post.id}/observations`).set(auth('vigie'))
      .send({ smoke: true, azimuth_deg: 90, distance_km: 5 });
    expect(v.status).toBe(201);
    alertId = v.body.alertId;
    // Observation d'agent forestier à ~400 m du point estimé
    const p = destinationPoint(v.body.estimatedPosition, 20, 400);
    const a = await request(app).post('/api/resources/observations').set(auth('operateur'))
      .send({ source_type: 'agent_forestier', lon: p.lon, lat: p.lat, uncertainty_m: 50, description: 'Feu de sous-bois' });
    expect(a.body.alertId).toBe(alertId);
    const far = await request(app).post('/api/resources/observations').set(auth('operateur'))
      .send({ source_type: 'agent_forestier', lon: 0.5, lat: 35.5, uncertainty_m: 50 });
    expect(far.body.alertId).not.toBe(alertId);
    const d = await request(app).get(`/api/alerts/${alertId}`).set(auth('operateur'));
    expect(d.body.observation_count).toBe(2);
    expect(d.body.score_breakdown.components).toHaveLength(6);
    expect(d.body.observations[1].correlation.rattachement).toBe('alerte_existante');
  });

  it('machine à états et justification obligatoire', async () => {
    expect((await request(app).post(`/api/alerts/${alertId}/status`).set(auth('vigie')).send({ status: 'confirmee' })).status).toBe(403);
    expect((await request(app).post(`/api/alerts/${alertId}/status`).set(auth('operateur')).send({ status: 'incendie_maitrise' })).status).toBe(409);
    expect((await request(app).post(`/api/alerts/${alertId}/status`).set(auth('operateur')).send({ status: 'faux_signalement' })).status).toBe(400);
  });

  it('mission drone : proposition → validation explicite → résultat → confirmation', async () => {
    const c = await request(app).get(`/api/alerts/${alertId}/verification-candidates`).set(auth('operateur'));
    expect(c.status).toBe(200);
    const drone = c.body.candidates.find((x: any) => x.resourceType === 'drone' && x.feasible);
    expect(drone).toBeTruthy();
    const m = await request(app).post(`/api/alerts/${alertId}/missions`).set(auth('operateur')).send({ resourceType: 'drone', resourceId: drone.resourceId });
    expect(m.status).toBe(201);
    // L'opérateur du centre ne peut pas valider ; le responsable drones doit confirmer les vérifications
    expect((await request(app).post(`/api/missions/${m.body.id}/validate`).set(auth('operateur')).send({ decision: 'validee' })).status).toBe(403);
    expect((await request(app).post(`/api/missions/${m.body.id}/validate`).set(auth('drones')).send({ decision: 'validee' })).status).toBe(400);
    const v = await request(app).post(`/api/missions/${m.body.id}/validate`).set(auth('drones'))
      .send({ decision: 'validee', confirmations: { authorisations: true, meteo: true, deconfliction: true } });
    expect(v.body.notice).toMatch(/télépilote/);
    expect((await request(app).post(`/api/missions/${m.body.id}/start`).set(auth('drones'))).status).toBe(200);
    expect((await pool.query('SELECT status FROM drones WHERE id = $1', [drone.resourceId])).rows[0].status).toBe('en_mission');
    const res = await request(app).post(`/api/missions/${m.body.id}/result`).set(auth('drones')).send({ result: 'feu_confirme', comment: 'Front visible en caméra thermique' });
    // v0.24 : le constat de vol attend la décision de la wilaya ou du centre (le responsable des drones ne confirme pas)
    expect(res.body.constat_a_valider).toBe(true);
    expect((await request(app).get(`/api/alerts/${alertId}`).set(auth('operateur'))).body.status).toBe('en_verification');
    expect((await request(app).post(`/api/missions/${m.body.id}/constat`).set(auth('operateur')).send({ decision: 'confirmer', commentaire: 'Vu sur les images' })).status).toBe(200);
    const d = await request(app).get(`/api/alerts/${alertId}`).set(auth('operateur'));
    expect(d.body.status).toBe('confirmee');
    expect(d.body.history.map((h: any) => h.to_status)).toEqual(expect.arrayContaining(['en_verification', 'confirmee']));
    expect((await pool.query('SELECT status FROM drones WHERE id = $1', [drone.resourceId])).rows[0].status).toBe('disponible');
  });

  it('dossier incendie et évolution des périmètres', async () => {
    const f = await request(app).post(`/api/alerts/${alertId}/fire`).set(auth('operateur')).send({ vegetationType: 'Chêne-liège' });
    expect(f.status).toBe(201);
    fireId = f.body.id;
    const sq = (x0: number, y0: number, s: number) => ({ type: 'Polygon', coordinates: [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]] });
    const t = Date.now();
    await request(app).post(`/api/fires/${fireId}/perimeters`).set(auth('operateur'))
      .send({ observed_at: new Date(t - 2 * 3600_000), source: 'drone', geometry: sq(4.5, 36.7, 0.01) }).expect(201);
    await request(app).post(`/api/fires/${fireId}/perimeters`).set(auth('operateur'))
      .send({ observed_at: new Date(t - 3600_000), source: 'drone', geometry: sq(4.5, 36.7, 0.02) }).expect(201);
    const d = await request(app).get(`/api/fires/${fireId}`).set(auth('operateur'));
    const [p1, p2] = d.body.evolution;
    expect(p1.area_ha).toBeGreaterThan(80); // ~0,01° ≈ 893 m × 1113 m ≈ 99 ha
    expect(p1.area_ha).toBeLessThan(110);
    expect(p2.increment_ha).toBeCloseTo(p2.area_ha - p1.area_ha, 0);
    expect(p2.expansion_ha_h).toBeCloseTo(p2.increment_ha, 0);
    expect(p2.direction_deg).toBeGreaterThan(20); // extension vers le nord-est
    expect(p2.direction_deg).toBeLessThan(70);
    const a = await request(app).get(`/api/alerts/${alertId}`).set(auth('operateur'));
    expect(a.body.status).toBe('incendie_actif');
  });

  it('journal d\'audit des décisions humaines', async () => {
    const r = await request(app).get(`/api/admin/audit?entity=${alertId}`).set(auth('admin'));
    expect(r.body.items.map((x: any) => x.action)).toEqual(expect.arrayContaining(['lookout.observation', 'observation.create']));
    const m = await request(app).get('/api/admin/audit?action=mission').set(auth('admin'));
    const actions = m.body.items.map((x: any) => x.action);
    expect(actions).toEqual(expect.arrayContaining(['mission.propose', 'mission.validee', 'mission.start', 'mission.result']));
    expect(m.body.items.find((x: any) => x.action === 'mission.validee').email).toBe('drones@demo.dz');
  });
});

describe('satellite, cartes, tableau de bord, planificateur', () => {
  it('import FIRMS idempotent avec filtre torchères', async () => {
    const csv = `latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight
36.4300,2.8800,335.1,0.39,0.36,2026-07-10,1248,N20,VIIRS,n,2.0NRT,298.1,7.4,D
31.6800,6.0700,367.0,0.39,0.36,2026-07-10,1248,N20,VIIRS,h,2.0NRT,300.0,42.0,D`;
    const r1 = await request(app).post('/api/satellite/import-firms-csv').set(auth('operateur')).attach('file', Buffer.from(csv), 'firms.csv');
    expect(r1.body).toMatchObject({ recues: 2, nouvelles: 2, alertes: 1, filtrees: { hors_zone: 1 } });
    const r2 = await request(app).post('/api/satellite/import-firms-csv').set(auth('operateur')).attach('file', Buffer.from(csv), 'firms.csv');
    expect(r2.body).toMatchObject({ doublons: 2, nouvelles: 0 });
  });
  it('couches GeoJSON', async () => {
    const r = await request(app).get('/api/layers/alerts?all=true').set(auth('operateur'));
    expect(r.body.type).toBe('FeatureCollection');
    expect(r.body.features.length).toBeGreaterThan(3);
    const f = await request(app).get('/api/layers/forests?bbox=4,36,5,37').set(auth('operateur'));
    expect(f.body.features.length).toBeGreaterThan(0);
    expect((await request(app).get('/api/layers/inconnue').set(auth('operateur'))).status).toBe(404);
  });
  it('indicateurs du tableau de bord', async () => {
    const r = await request(app).get('/api/dashboard/summary').set(auth('operateur'));
    expect(Number(r.body.kpi.active_fires)).toBeGreaterThanOrEqual(2);
    expect(r.body.alertsDaily).toHaveLength(14);
  });
  it('cycle planifié idempotent par créneau', async () => {
    const now = new Date();
    const a = await runCycle(now);
    const b = await runCycle(now);
    expect(a.skipped).toBe(false);
    expect(b.skipped).toBe(true);
    // Les détections satellitaires ne sont plus dans ce cycle : ordonnanceur quasi temps réel dédié.
    expect(a.steps.find((s: any) => s.name === 'detections_firms')).toBeUndefined();
  });
});
