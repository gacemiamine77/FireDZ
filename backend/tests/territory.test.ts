/**
 * Compétence territoriale (wilaya + voisines), clés d'API territoriales, ordres de mission drone
 * (suivi d'incendie) transmis au poste de pilotage / simulateur.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');
let app: any, pool: any;
const tokens: Record<string, string> = {};
const auth = (w: string) => ({ Authorization: `Bearer ${tokens[w]}` });

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  await (await import('../src/database/cli')).reset();
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  for (const w of ['admin', 'operateur', 'wilaya15', 'agent', 'drones']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
}, 120_000);
afterAll(async () => { await pool?.end(); });

describe('territoires et wilayas voisines', () => {
  it('voisines calculées à partir des limites communales', async () => {
    const t = (await pool.query(`SELECT voisines FROM wilaya_territories WHERE code = 15`)).rows[0];
    expect(t.voisines.map(Number).sort((a: number, b: number) => a - b)).toEqual([6, 10, 35]);
  });
  it('profil : responsable de wilaya = sa wilaya et les voisines ; administrateur national = tout', async () => {
    const w = await request(app).get('/api/auth/me').set(auth('wilaya15'));
    expect(w.body.territoire.mode).toBe('wilaya_voisines');
    expect(w.body.territoire.wilayas.map((x: any) => x.code).sort((a: number, b: number) => a - b)).toEqual([6, 10, 15, 35]);
    expect(w.body.territoire.bbox).toHaveLength(4);
    const a = await request(app).get('/api/auth/me').set(auth('admin'));
    expect(a.body.territoire).toMatchObject({ mode: 'national', wilayas: null });
  });
});

describe('filtrage côté serveur', () => {
  it('alertes, incendies, couches et moyens limités au territoire', async () => {
    const al = await request(app).get('/api/alerts?pageSize=200').set(auth('wilaya15'));
    expect(al.body.items.length).toBeGreaterThan(0);
    expect(al.body.items.every((a: any) => [6, 10, 15, 35].includes(a.wilaya_code))).toBe(true);
    const far = (await pool.query(`SELECT id FROM alerts WHERE wilaya_code NOT IN (6,10,15,35) LIMIT 1`)).rows[0];
    expect((await request(app).get(`/api/alerts/${far.id}`).set(auth('wilaya15'))).status).toBe(404);
    expect((await request(app).get(`/api/alerts/${far.id}`).set(auth('operateur'))).status).toBe(200);

    const lk = await request(app).get('/api/resources/lookouts').set(auth('wilaya15'));
    expect(lk.body.length).toBeGreaterThan(0);
    expect(lk.body.every((l: any) => [6, 10, 15, 35].includes(l.wilaya_code))).toBe(true);
    const all = await request(app).get('/api/resources/lookouts').set(auth('operateur'));
    expect(all.body.length).toBeGreaterThan(lk.body.length);

    const layer = await request(app).get('/api/layers/units').set(auth('wilaya15'));
    const codes = (await pool.query(`SELECT code FROM intervention_units WHERE wilaya_code IN (6,10,15,35)`)).rows.map((r: any) => r.code).sort();
    expect(layer.body.features.map((f: any) => f.properties.code).sort()).toEqual(codes);
    // couche sans colonne wilaya : filtrage spatial
    const ws = await request(app).get('/api/layers/water').set(auth('wilaya15'));
    const wn = await request(app).get('/api/layers/water').set(auth('operateur'));
    expect(ws.body.features.length).toBeLessThan(wn.body.features.length);

    const dash = await request(app).get('/api/dashboard/summary').set(auth('wilaya15'));
    expect(dash.body.territoire.sort((a: number, b: number) => a - b)).toEqual([6, 10, 15, 35]);

    const nt = await request(app).get('/api/admin/notifications').set(auth('wilaya15'));
    expect(nt.status).toBe(200);
    expect(nt.body.every((n: any) => n.wilaya_code === null || [6, 10, 15, 35].includes(n.wilaya_code))).toBe(true);
    const au = await request(app).get('/api/admin/audit?pageSize=200').set(auth('wilaya15'));
    expect(au.status).toBe(200);
    const actors = (await pool.query(`SELECT id, wilaya_code FROM users`)).rows;
    expect(au.body.items.every((x: any) => [6, 10, 15, 35].includes(actors.find((u: any) => u.id === x.user_id)?.wilaya_code))).toBe(true);
    // identifiant mal formé : 404 et non erreur interne
    expect((await request(app).get('/api/alerts/pas-un-uuid').set(auth('admin'))).status).toBe(404);
  });
  it('changement de territoire par l\'administrateur, appliqué sans reconnexion', async () => {
    const u = (await pool.query(`SELECT id FROM users WHERE email = 'wilaya15@demo.dz'`)).rows[0];
    expect((await request(app).patch(`/api/admin/users/${u.id}`).set(auth('admin')).send({ territoire: 'wilaya' })).status).toBe(200);
    const me = await request(app).get('/api/auth/me').set(auth('wilaya15'));
    expect(me.body.territoire.wilayas.map((x: any) => x.code)).toEqual([15]);
    const al = await request(app).get('/api/alerts?pageSize=200').set(auth('wilaya15'));
    expect(al.body.items.every((a: any) => a.wilaya_code === 15)).toBe(true);
    await request(app).patch(`/api/admin/users/${u.id}`).set(auth('admin')).send({ territoire: null });
  });
});

describe('ordres de mission drone : suivi d\'incendie, clé territoriale, simulateur', () => {
  let fireId = '', missionId = '', keyAnnaba = '', keyTizi = '';
  it('clés d\'API limitées à une wilaya : flotte du territoire seulement', async () => {
    keyAnnaba = (await request(app).post('/api/admin/api-keys').set(auth('admin')).send({ nom: 'Simulateur Annaba', scopes: ['drone_telemetry'], wilaya_codes: [23] })).body.cle;
    keyTizi = (await request(app).post('/api/admin/api-keys').set(auth('admin')).send({ nom: 'Simulateur Tizi', scopes: ['drone_telemetry'], wilaya_codes: [15] })).body.cle;
    const f = await request(app).get('/api/telemetry/fleet').set('X-API-Key', keyAnnaba);
    expect(f.status).toBe(200);
    expect(f.body.drones.map((d: any) => d.code)).toEqual(['DEMO-DRN-03']);
    expect(f.body.territoire.wilayas[0].code).toBe(23);
    expect(f.body.incendies.map((x: any) => x.code)).toContain('INC-DEMO-0001');
    // position d'un drone hors territoire refusée
    const r = await request(app).post('/api/telemetry/drones/DEMO-DRN-01/positions').set('X-API-Key', keyAnnaba).send({ ts: new Date().toISOString(), lat: 36.7, lon: 4.0 });
    expect(r.status).toBe(403);
  });
  it('proposition d\'un suivi par drone, invisible tant qu\'elle n\'est pas validée', async () => {
    fireId = (await pool.query(`SELECT id FROM fires WHERE code = 'INC-DEMO-0001'`)).rows[0].id;
    const c = await request(app).get(`/api/suivi/fires/${fireId}/drone-candidates?duree_min=30`).set(auth('operateur'));
    const drn = c.body.candidats.find((x: any) => x.code === 'DEMO-DRN-03');
    expect(drn).toBeTruthy();
    const p = await request(app).post(`/api/suivi/fires/${fireId}/drone-mission`).set(auth('operateur')).send({ drone_id: drn.resourceId, duree_min: 30, rayon_m: 700 });
    expect(p.status).toBe(201);
    missionId = p.body.id;
    const cmd = await request(app).get('/api/telemetry/commands').set('X-API-Key', keyAnnaba);
    expect(cmd.body.ordres).toHaveLength(0); // proposée seulement : aucun ordre transmis
  });
  it('après validation explicite : ordre transmis à la clé du territoire uniquement', async () => {
    expect((await request(app).post(`/api/missions/${missionId}/validate`).set(auth('drones')).send({ decision: 'validee' })).status).toBe(400);
    expect((await request(app).post(`/api/missions/${missionId}/validate`).set(auth('drones'))
      .send({ decision: 'validee', confirmations: { authorisations: true, meteo: true, deconfliction: true } })).status).toBe(200);
    const cmd = await request(app).get('/api/telemetry/commands').set('X-API-Key', keyAnnaba);
    expect(cmd.body.ordres).toHaveLength(1);
    expect(cmd.body.ordres[0]).toMatchObject({ id: missionId, type: 'suivi_incendie', drone: 'DEMO-DRN-03', action: 'orbiter_et_photographier', parametres: { rayon_m: 700, duree_min: 30 } });
    expect(cmd.body.ordres[0].perimetre.type).toMatch(/Polygon/);
    expect((await request(app).get('/api/telemetry/commands').set('X-API-Key', keyTizi)).body.ordres).toHaveLength(0);
  });
  it('avancement déclaré par le simulateur ; clôture par un opérateur → ordre d\'interruption', async () => {
    const e = await request(app).post(`/api/telemetry/missions/${missionId}/execution`).set('X-API-Key', keyAnnaba).send({ statut: 'en_route', simulated: true });
    expect(e.status).toBe(200);
    const m = (await pool.query(`SELECT status, executor_status FROM verification_missions WHERE id = $1`, [missionId])).rows[0];
    expect(m).toEqual({ status: 'en_cours', executor_status: 'en_route' });
    expect((await request(app).post(`/api/telemetry/missions/${missionId}/execution`).set('X-API-Key', keyTizi).send({ statut: 'sur_zone' })).status).toBe(404);
    const s = await request(app).get(`/api/suivi/fires/${fireId}`).set(auth('operateur'));
    expect(s.body.missions.find((x: any) => x.id === missionId)).toMatchObject({ kind: 'suivi_incendie', drone_code: 'DEMO-DRN-03', status: 'en_cours' });
    expect((await request(app).post(`/api/missions/${missionId}/close`).set(auth('operateur')).send({ comment: 'Feu fixé' })).status).toBe(200);
    const cmd = await request(app).get('/api/telemetry/commands').set('X-API-Key', keyAnnaba);
    expect(cmd.body.ordres[0]).toMatchObject({ statut: 'terminee', action: 'interrompre_et_rentrer' });
  });
});
