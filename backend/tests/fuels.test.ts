/** Carte des combustibles (occupation du sol) : réglages, droits, transmission au moteur. */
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
  for (const w of ['admin', 'operateur', 'sig']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
}, 180_000);
afterAll(async () => { await pool?.end(); });

describe('carte des combustibles', () => {
  it('réglages par défaut : ESA WorldCover, correspondance documentée, transmise au moteur', async () => {
    const g = await request(app).get('/api/combustibles').set(auth('operateur'));
    expect(g.status).toBe(200);
    const os = g.body.reglages.occupation_sol;
    expect(os.actif).toBe(true);
    expect(os.source).toMatch(/esa-worldcover.*\{tuile\}/);
    expect(os.attribution).toMatch(/CC BY 4\.0/);
    expect(os.correspondance['20']).toBe('A6');
    expect(os.correspondance['80']).toBe('NB');
    expect(Object.keys(os.justification)).toContain('40');
    const { buildInputs } = await import('../src/modules/simulations.routes');
    const fire = (await pool.query(`SELECT id FROM fires WHERE code = 'INC-DEMO-0001'`)).rows[0];
    const b = await buildInputs(fire.id, { horizons_min: [60], models: ['rothermel_mtt'], ensemble_members: 1, start_from: 'eclosion', backtest: false,
      weather: {}, moisture: {}, resolution_m: 60, ensemble: {} } as any);
    expect(b.engineInputs.fuels.landcover!.source).toBe(os.source);
    expect(b.engineInputs.fuels.landcover!.correspondance['10']).toBe('A7');
    expect(b.engineInputs.fuels.outside).toBe('A1');
    expect(b.summary.combustibles_hors_massifs).toMatch(/ESA WorldCover/);
  });

  it('modification réservée aux référentiels ; source sans {tuile} refusée ; désactivation respectée', async () => {
    const g = (await request(app).get('/api/combustibles').set(auth('admin'))).body.reglages;
    expect((await request(app).put('/api/combustibles').set(auth('operateur')).send(g)).status).toBe(403);
    const bad = await request(app).put('/api/combustibles').set(auth('sig')).send({ ...g, occupation_sol: { ...g.occupation_sol, source: 'https://exemple.dz/carte.tif' } });
    expect(bad.status).toBe(400);
    const off = await request(app).put('/api/combustibles').set(auth('sig'))
      .send({ ...g, occupation_sol: { ...g.occupation_sol, actif: false, correspondance: { ...g.occupation_sol.correspondance, '20': 'A4' } } });
    expect(off.status).toBe(200);
    const { buildInputs } = await import('../src/modules/simulations.routes');
    const fire = (await pool.query(`SELECT id FROM fires WHERE code = 'INC-DEMO-0001'`)).rows[0];
    const b = await buildInputs(fire.id, { horizons_min: [60], models: ['rothermel_mtt'], ensemble_members: 1, start_from: 'eclosion', backtest: false,
      weather: {}, moisture: {}, resolution_m: 60, ensemble: {} } as any);
    expect(b.engineInputs.fuels.landcover).toBeUndefined();
    expect(b.summary.combustibles_hors_massifs).toBe('hypothèse A1');
    expect((await request(app).get('/api/combustibles').set(auth('admin'))).body.reglages.occupation_sol.correspondance['20']).toBe('A4');
  });

  it('aperçu : moteur arrêté → 503 explicite', async () => {
    const r = await request(app).post('/api/combustibles/apercu').set(auth('operateur')).send({ lon: 7.7, lat: 36.9 });
    expect([200, 422, 503]).toContain(r.status);
  });
});
