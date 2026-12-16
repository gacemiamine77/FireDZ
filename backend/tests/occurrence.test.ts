/** Catalogue de facteurs d'éclosion : couches, calcul sur grille, cohérence, calendrier, droits. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');
let app: any, pool: any;
const tokens: Record<string, string> = {};
const auth = (w: string) => ({ Authorization: `Bearer ${tokens[w]}` });
const fid = async (code: string) => (await pool.query(`SELECT id FROM risk_factors WHERE code = $1`, [code])).rows[0].id;

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  await (await import('../src/database/cli')).reset();
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  for (const w of ['admin', 'sig', 'operateur', 'wilaya15']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
  // grille grossière pour des tests rapides
  await request(app).put('/api/eclosion/reglages').set(auth('admin')).send({ grille_pas: 0.05, mois_saison: [6, 7, 8, 9], temoins_par_feu: 20, rayon_historique_m: 10000 });
}, 180_000);
afterAll(async () => { await pool?.end(); });

describe('catalogue de facteurs', () => {
  it('catalogue initial ouvert : humains, agriculture, calendrier, météo, relief, historique', async () => {
    const r = await request(app).get('/api/eclosion/facteurs').set(auth('operateur'));
    expect(r.status).toBe(200);
    const fam = new Set(r.body.facteurs.map((f: any) => f.famille));
    for (const x of ['humain', 'agriculture', 'calendrier', 'meteo', 'relief', 'historique', 'vegetation']) expect(fam.has(x)).toBe(true);
    expect(r.body.grille.step).toBe(0.05);
    expect(r.body.facteurs.find((f: any) => f.code === 'feux_anterieurs').derive_des_feux).toBe(true);
  });

  it('calcul PostGIS : distance, densité, côte ; erreur explicite si la source manque', async () => {
    for (const code of ['distance_massif_km', 'densite_enjeux_5km', 'distance_cote_km', 'dans_massif']) {
      const r = await request(app).post(`/api/eclosion/facteurs/${await fid(code)}/calculer?attendre=1`).set(auth('sig'));
      expect(r.status).toBe(200);
      expect(r.body.statut).toBe('calcule');
    }
    const g = await request(app).get(`/api/eclosion/facteurs/${await fid('distance_massif_km')}/grille`).set(auth('operateur'));
    const vals = g.body.values.filter((v: any) => v !== null);
    expect(Math.min(...vals)).toBe(0);                 // cellules dans un massif
    expect(g.body.stats.max).toBeGreaterThan(50);
    const share = (await request(app).get(`/api/eclosion/facteurs/${await fid('dans_massif')}/grille`).set(auth('operateur'))).body.stats;
    expect(share.max).toBe(1);
    // relief sans MNT importé : erreur claire, pas de valeur inventée
    const rel = await request(app).post(`/api/eclosion/facteurs/${await fid('altitude_m')}/calculer?attendre=1`).set(auth('sig'));
    expect(rel.body.statut).toBe('erreur');
    expect(rel.body.erreur).toMatch(/MNT/);
  });

  it('couche importée → nouveaux facteurs (distance et densité de routes)', async () => {
    const roads = { type: 'FeatureCollection', features: [
      { type: 'Feature', properties: { nom: 'RN12' }, geometry: { type: 'LineString', coordinates: [[3.5, 36.7], [4.5, 36.7], [5.0, 36.75]] } },
      { type: 'Feature', properties: { nom: 'piste' }, geometry: { type: 'LineString', coordinates: [[7.6, 36.85], [7.8, 36.95]] } }] };
    const up = await request(app).post('/api/eclosion/couches').set(auth('sig')).field('nom', 'Routes (test)').field('source', 'test').field('licence', 'ODbL')
      .attach('file', Buffer.from(JSON.stringify(roads)), 'routes.geojson');
    expect(up.status).toBe(201);
    expect(up.body.type_geom).toBe('lignes');
    expect(up.body.objets).toBe(2);
    const mk = (code: string, calcul: string, params = {}) => request(app).post('/api/eclosion/facteurs').set(auth('sig')).send({
      code, nom: code, famille: 'humain', source: { type: 'couche', layer_id: up.body.id }, calcul, params, licence: 'ODbL' });
    const a = await mk('distance_routes_test_km', 'distance');
    expect(a.status).toBe(201);
    const b = await mk('densite_routes_5km', 'densite', { rayon_m: 5000 });
    expect(b.status).toBe(201);
    for (const f of [a.body, b.body]) {
      expect((await request(app).post(`/api/eclosion/facteurs/${f.id}/calculer?attendre=1`).set(auth('sig'))).body.statut).toBe('calcule');
    }
    const d = (await request(app).get(`/api/eclosion/facteurs/${a.body.id}/grille`).set(auth('operateur'))).body;
    const cell = (lon: number, lat: number) => (d.grid.nrows - 1 - Math.floor((lat - d.grid.south) / d.grid.step)) * d.grid.ncols + Math.floor((lon - d.grid.west) / d.grid.step);
    expect(d.values[cell(4.0, 36.7)]).toBeLessThan(3);   // sur la route : quelques km au plus (centre de cellule)
    const dens = (await request(app).get(`/api/eclosion/facteurs/${b.body.id}/grille`).set(auth('operateur'))).body;
    expect(dens.values[cell(4.0, 36.7)]).toBeGreaterThan(0);
    expect(dens.values[cell(1.0, 35.0)]).toBe(0);
    // une couche utilisée ne peut pas être supprimée
    expect((await request(app).delete(`/api/eclosion/couches/${up.body.id}`).set(auth('sig'))).status).toBe(409);
  });

  it('définitions incohérentes refusées ; droits', async () => {
    const bad = await request(app).post('/api/eclosion/facteurs').set(auth('sig')).send({ code: 'fwi_distance', nom: 'FWI distance', famille: 'meteo', source: { type: 'meteo', variable: 'fwi' }, calcul: 'distance' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/« jour »/);
    const dup = await request(app).post('/api/eclosion/facteurs').set(auth('sig')).send({ code: 'fwi', nom: 'FWI bis', famille: 'meteo', source: { type: 'meteo', variable: 'fwi' }, calcul: 'jour' });
    expect(dup.status).toBe(409);
    expect((await request(app).post('/api/eclosion/facteurs').set(auth('operateur')).send({})).status).toBe(403);
  });
});

describe('calendrier', () => {
  it('calendrier agricole par wilaya (sa wilaya seulement) et jours fériés', async () => {
    const ok = await request(app).put('/api/eclosion/calendrier/agricole/15').set(auth('wilaya15')).send({ moisson_debut: '06-01', moisson_fin: '07-15', ecobuage_debut: '07-15', ecobuage_fin: '08-31' });
    expect(ok.status).toBe(200);
    expect((await request(app).put('/api/eclosion/calendrier/agricole/23').set(auth('wilaya15')).send({ moisson_debut: '06-01', moisson_fin: '07-15' })).status).toBe(403);
    expect((await request(app).put('/api/eclosion/calendrier/agricole/15').set(auth('wilaya15')).send({ moisson_debut: '6/1' })).status).toBe(400);
    const f = await request(app).post('/api/eclosion/calendrier/feries').set(auth('sig')).send({ jour: '2026-05-27', nom: 'Aïd el-Adha' });
    expect(f.status).toBe(201);
    const c = await request(app).get('/api/eclosion/calendrier').set(auth('operateur'));
    expect(c.body.agricole.find((a: any) => a.wilaya_code === 15).moisson_debut).toBe('06-01');
    expect(c.body.feries.some((x: any) => x.nom === 'Yennayer' && x.recurrent)).toBe(true);
  });
});

describe('apprentissage', () => {
  it('facteurs non calculés : refus explicite', async () => {
    const r = await request(app).post('/api/eclosion/modele/entrainer').set(auth('sig')).send({ facteurs: ['distance_massif_km', 'part_cultures_3km', 'fwi'] });
    expect(r.status).toBe(422);
    expect(r.body.error).toMatch(/Part de cultures/);
  });
});
