/**
 * Référentiels (communes, recherche, import de données réelles), relief et champ de vision des vigies,
 * vérification des moteurs scientifiques.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');
let app: any, pool: any, science = false;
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
  science = await (await import('../src/services/science')).scienceAvailable();
  for (const w of ['admin', 'operateur', 'sig']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
});
afterAll(async () => { await pool?.end(); });

describe('limites administratives et recherche', () => {
  it('les 1 540 communes sont chargées avec leur wilaya, la frontière nationale aussi', async () => {
    const r = (await pool.query(`SELECT count(*)::int n, count(geom)::int g, count(DISTINCT wilaya_code)::int w FROM communes`)).rows[0];
    expect(r).toEqual({ n: 1540, g: 1540, w: 58 });
    expect((await pool.query(`SELECT count(*)::int n FROM national_boundary`)).rows[0].n).toBe(1);
    const w = (await pool.query(`SELECT count(geom)::int n FROM wilayas`)).rows[0];
    expect(w.n).toBe(40); // les 18 wilayas concernées par le découpage 2019/2021 restent sans limites (pas de limites inventées)
    // Rattachement vérifiable : Azazga est en wilaya de Tizi Ouzou (15), Ouled Djellal en wilaya 51
    const az = (await pool.query(`SELECT wilaya_code FROM communes WHERE nom_normalise = 'azazga'`)).rows[0];
    expect(az.wilaya_code).toBe(15);
    expect((await pool.query(`SELECT wilaya_code FROM communes WHERE nom_normalise = 'ouled djellal'`)).rows[0].wilaya_code).toBe(51);
    const fp = (await pool.query(`SELECT code, is_approx FROM fn_wilaya_for_point(ST_SetSRID(ST_MakePoint(4.30, 36.75),4326))`)).rows[0];
    expect(fp).toEqual({ code: 15, is_approx: false });
  });

  it('couche des communes servie (compressée)', async () => {
    const r = await request(app).get('/api/layers/communes').set(auth('operateur')).set('Accept-Encoding', 'gzip');
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(r.body.features.length).toBe(1540);
    expect(r.body.features[0].properties).toHaveProperty('wilaya');
  });

  it('recherche sans accents ni casse : commune, wilaya, massif', async () => {
    const c = await request(app).get('/api/layers/search?q=azaz').set(auth('operateur'));
    expect(c.body[0]).toMatchObject({ type: 'commune', nom: 'Azazga', contexte: 'Tizi Ouzou' });
    expect(c.body[0].bbox).toHaveLength(4);
    const w = await request(app).get('/api/layers/search?q=bejaia').set(auth('operateur'));
    expect(w.body.some((x: any) => x.type === 'wilaya' && x.nom.includes('Béjaïa'))).toBe(true);
    const m = await request(app).get('/api/layers/search?q=akfa').set(auth('operateur'));
    expect(m.body.some((x: any) => x.type === 'massif')).toBe(true);
    expect((await request(app).get('/api/layers/search?q=a').set(auth('operateur'))).body).toEqual([]);
  });
});

describe('import de référentiels réels', () => {
  const forest = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { NOM_FORET: 'Forêt domaniale test', ESSENCE: 'Chêne-liège' },
        geometry: { type: 'Polygon', coordinates: [[[4.40, 36.70], [4.46, 36.70], [4.46, 36.75], [4.40, 36.75], [4.40, 36.70]]] } },
      { type: 'Feature', properties: { NOM_FORET: 'Mauvaise projection' },
        geometry: { type: 'Polygon', coordinates: [[[500000, 4060000], [501000, 4060000], [501000, 4061000], [500000, 4060000]]] } },
      { type: 'Feature', properties: { NOM_FORET: 'Point' }, geometry: { type: 'Point', coordinates: [4.4, 36.7] } },
    ],
  };
  const file = () => Buffer.from(JSON.stringify(forest));

  it('réservé aux gestionnaires des référentiels', async () => {
    const r = await request(app).post('/api/referentiels/import').set(auth('operateur')).field('layer', 'forests').attach('file', file(), 'f.geojson');
    expect(r.status).toBe(403);
  });

  it('contrôle à blanc : erreurs explicites, rien n\'est écrit', async () => {
    const before = (await pool.query('SELECT count(*)::int n FROM forest_massifs')).rows[0].n;
    const r = await request(app).post('/api/referentiels/import').set(auth('sig'))
      .field('layer', 'forests').field('mode', 'remplacer_demo').field('dry_run', 'true').attach('file', file(), 'forets.geojson');
    expect(r.status).toBe(200);
    expect(r.body.resume).toMatchObject({ lues: 3, valides: 1, erreurs: 2 });
    expect(r.body.lignes.map((l: any) => l.erreurs.join(' '))).toEqual([expect.stringMatching(/non WGS84/), expect.stringMatching(/polygone attendu/)]);
    expect((await pool.query('SELECT count(*)::int n FROM forest_massifs')).rows[0].n).toBe(before);
  });

  it('import réel : remplace les massifs de démonstration, calcule wilaya et surface', async () => {
    const r = await request(app).post('/api/referentiels/import').set(auth('sig'))
      .field('layer', 'forests').field('mode', 'remplacer_demo').field('dry_run', 'false').field('source', 'DGF (test)')
      .field('champ_categorie', 'ESSENCE').attach('file', file(), 'forets.geojson');
    expect(r.body.resume).toMatchObject({ inserees: 1, supprimees: 14 });
    const f = (await pool.query(`SELECT nom, essence_dominante, wilaya_code, round(surface_ha) ha, is_demo, source FROM forest_massifs`)).rows;
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ nom: 'Forêt domaniale test', essence_dominante: 'Chêne-liège', wilaya_code: 15, is_demo: false, source: 'DGF (test)' });
    expect(Number(f[0].ha)).toBeGreaterThan(2500);
    const s = await request(app).get('/api/layers/search?q=domaniale').set(auth('operateur'));
    expect(s.body[0].type).toBe('massif');
  });

  it('points d\'eau depuis un CSV latitude/longitude', async () => {
    const csv = 'nom;type;capacite_m3;latitude;longitude\nRetenue A;retenue collinaire;12000;36,71;4,41\nSans position;bâche;30;;\n';
    const r = await request(app).post('/api/referentiels/import').set(auth('sig'))
      .field('layer', 'water').field('mode', 'ajout').field('dry_run', 'false').attach('file', Buffer.from(csv), 'eau.csv');
    expect(r.body.resume).toMatchObject({ lues: 2, valides: 1, inserees: 1 });
    const w = (await pool.query(`SELECT nom, capacite_m3, ST_X(geom) x FROM water_points WHERE nom = 'Retenue A'`)).rows[0];
    expect(Number(w.capacite_m3)).toBe(12000);
    expect(w.x).toBeCloseTo(4.41, 5);
  });

  it('limites officielles de wilaya : code obligatoire', async () => {
    const fc = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { nom: 'X' }, geometry: forest.features[0].geometry }] };
    const r = await request(app).post('/api/referentiels/import').set(auth('sig'))
      .field('layer', 'wilayas').field('dry_run', 'true').attach('file', Buffer.from(JSON.stringify(fc)), 'w.geojson');
    expect(r.body.resume.valides).toBe(0);
    expect(r.body.lignes[0].erreurs[0]).toMatch(/code de wilaya/);
  });

  it('état des référentiels', async () => {
    const r = await request(app).get('/api/referentiels').set(auth('operateur'));
    expect(r.body.forests).toMatchObject({ total: 1, demo: 0 });
    expect(r.body.communes.avec_limites).toBe(1540);
    expect(r.body.frontiere.chargee).toBe(true);
  });
});

describe('relief et champ de vision des vigies', () => {
  it('MNT importé, champ de vision calculé et servi par la couche', async () => {
    if (!science) return;
    const post = (await pool.query(`SELECT id, nom, ST_X(geom) lon, ST_Y(geom) lat FROM lookout_posts ORDER BY code LIMIT 1`)).rows[0];
    await pool.query(`UPDATE lookout_posts SET visibility_radius_km = 8 WHERE id = $1`, [post.id]);
    const tmp = path.join(os.tmpdir(), `mnt_synth_${Date.now()}.tif`);
    const { science: sci } = await import('../src/services/science');
    await sci('/terrain/synthetic-dem', { path: tmp, lon0: post.lon, lat0: post.lat, size: 801, ridge_lon: post.lon + 0.05 });
    const up = await request(app).post('/api/referentiels/mnt').set(auth('sig')).field('source', 'SYNTHÉTIQUE (test)').attach('file', fs.readFileSync(tmp), 'mnt_test.tif');
    expect(up.status).toBe(201);
    expect(up.body.crs).toBe('EPSG:4326');
    const r = await request(app).post('/api/referentiels/vigies/champ-de-vision').set(auth('sig')).send({ target_height_m: 0, observer_height_m: 10, lookout_ids: [post.id] });
    expect(r.body.resultats).toHaveLength(1);
    expect(r.body.resultats[0].ok).toBe(true);
    expect(r.body.resultats[0].part_visible).toBeGreaterThan(0.3);
    expect(r.body.resultats[0].part_visible).toBeLessThan(1); // la crête masque une partie du disque
    const layer = await request(app).get('/api/layers/lookout_coverage').set(auth('operateur'));
    const f = layer.body.features.find((x: any) => x.properties.id === post.id);
    expect(f.properties.calcule).toBe(true);
    expect(f.properties.methode).toMatch(/MNT/);
    expect(f.geometry.type).toBe('MultiPolygon');
    const other = layer.body.features.find((x: any) => x.properties.id !== post.id);
    expect(other.properties.calcule).toBe(false); // les autres restent des cercles théoriques, signalés comme tels
    // suppression du MNT : retour au cercle théorique
    const id = (await pool.query('SELECT id FROM dem_sources LIMIT 1')).rows[0].id;
    await request(app).delete(`/api/referentiels/mnt/${id}`).set(auth('sig'));
    expect((await pool.query('SELECT viewshed FROM lookout_posts WHERE id = $1', [post.id])).rows[0].viewshed).toBeNull();
  });
});

describe('moteurs scientifiques', () => {
  it('état réel : chaque moteur de propagation est exécuté', async () => {
    const r = await request(app).get('/api/admin/moteurs').set(auth('operateur'));
    expect(r.status).toBe(200);
    expect(r.body.service_scientifique.disponible).toBe(science);
    if (!science) { expect(r.body.service_scientifique.aide).toMatch(/science:setup/); return; }
    const ids = r.body.diagnostic.moteurs_propagation.map((e: any) => [e.id, e.ok]);
    expect(ids).toEqual([['rothermel_mtt', true], ['huygens_ellipse', true], ['hybride_calibre', true], ['ia_emulateur_rf', true]]);
    expect(r.body.diagnostic.bibliotheques.every((l: any) => l.ok)).toBe(true);
  });
});
