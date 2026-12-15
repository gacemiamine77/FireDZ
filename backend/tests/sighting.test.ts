/**
 * Signalement citoyen avec direction (boussole) et distance estimée : position estimée du feu,
 * ligne de visée sur la carte, triangulation entre deux témoins.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import { destinationPoint, haversineM, sightingEstimate, validateReportDraft } from '@fdz/shared';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');
let app: any, pool: any, token = '';

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  await (await import('../src/database/cli')).reset();
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  token = (await request(app).post('/api/auth/login').send({ email: 'operateur@demo.dz', password: 'Demo!2026' })).body.token;
});
afterAll(async () => { await pool?.end(); });

const OBS = { lon: 5.2, lat: 34.6 }; // zone sans poste de vigie de démonstration à moins de 30 km
const base = { location_method: 'gps', gps_accuracy_m: 10, smoke: true, lang: 'fr' };

describe('calcul de la position estimée (partagé téléphone / serveur)', () => {
  it('classe 2–5 km au 90° : point à ~3,2 km à l\'est, incertitude réaliste', () => {
    const e = sightingEstimate(OBS, 90, { distanceClass: '2_5km', accuracy: 'bonne' });
    expect(haversineM(OBS, e.estimate!)).toBeGreaterThan(3000);
    expect(haversineM(OBS, e.estimate!)).toBeLessThan(3300);
    expect(e.estimate!.lon).toBeGreaterThan(OBS.lon);
    expect(e.uncertaintyM).toBeGreaterThan(1400); expect(e.uncertaintyM).toBeLessThan(1800);
    expect(e.rangeM).toEqual([2000, 5000]);
  });
  it('sans distance : pas de position, seulement une ligne de visée', () => {
    const e = sightingEstimate(OBS, 200, { distanceClass: 'inconnue' });
    expect(e.estimate).toBeNull();
    expect(haversineM(OBS, e.lineEnd)).toBeGreaterThan(14900);
  });
  it('validation : direction hors bornes, distance sans direction', () => {
    const d = { ...base, ...OBS, location_method: 'gps' as const, smoke: true, flames: false, lang: 'fr' as const, client_uuid: crypto.randomUUID() };
    expect(validateReportDraft({ ...d, bearing_deg: 360 })).toContain('bearing');
    expect(validateReportDraft({ ...d, distance_class: '2_5km' })).toContain('distance_sans_direction');
    expect(validateReportDraft({ ...d, bearing_deg: 10, distance_class: 'precise', distance_m: 5 })).toContain('distance');
    expect(validateReportDraft({ ...d, bearing_deg: 10, distance_class: 'precise', distance_m: 800 })).toEqual([]);
  });
});

describe('API /public/reports avec direction', () => {
  let estimate: { lon: number; lat: number };
  it('direction + distance → alerte placée sur la position estimée (pas sur l\'observateur)', async () => {
    const r = await request(app).post('/api/public/reports').set('X-Forwarded-For', '10.50.0.1')
      .send({ ...base, ...OBS, bearing_deg: 90, bearing_method: 'boussole', compass_accuracy: 'bonne', distance_class: '2_5km' });
    expect(r.status).toBe(201);
    expect(r.body.position_estimee.methode).toBe('direction_distance');
    estimate = r.body.position_estimee;
    const o = (await pool.query(
      `SELECT ST_X(o.geom) lon, ST_Y(o.geom) lat, o.location_uncertainty_m unc, o.description, o.payload
         FROM alert_observations o JOIN public_reports p ON p.id::text = o.source_ref WHERE p.reference = $1`, [r.body.reference])).rows[0];
    expect(haversineM(OBS, o)).toBeGreaterThan(3000);
    expect(Number(o.unc)).toBeLessThan(2000);
    expect(o.description).toMatch(/vu au 90° \(E\), 2,0 km à 5,0 km/);
    expect(o.payload.observateur).toEqual(OBS);
  });

  it('carte : propriétés de la ligne de visée et de la position estimée', async () => {
    const g = await request(app).get('/api/layers/reports?all=true').set({ Authorization: `Bearer ${token}` });
    const f = g.body.features.find((x: any) => x.properties.bearing_deg !== null && Number(x.properties.bearing_deg) === 90);
    expect(f.geometry.coordinates).toEqual([OBS.lon, OBS.lat]); // le point reste l'observateur
    expect(f.properties.direction).toMatch(/^90° E \(boussole, précision bonne\)/);
    expect(f.properties.distance_estimee).toBe('2,0 à 5,0 km');
    expect(f.properties.est).toHaveLength(2);
    expect(f.properties.line_end[0]).toBeGreaterThan(f.properties.est[0]);
    expect(f.properties.position_feu).toMatch(/direction \+ distance/);
  });

  it('second témoin sans distance, visée croisée → triangulation plus précise', async () => {
    const b = destinationPoint(estimate, 0, 4000); // 4 km au nord de la position estimée, regarde vers le sud
    const r = await request(app).post('/api/public/reports').set('X-Forwarded-For', '10.50.0.2')
      .send({ ...base, ...b, bearing_deg: 180, bearing_method: 'boussole', compass_accuracy: 'moyenne' });
    expect(r.status).toBe(201);
    expect(r.body.position_estimee.methode).toBe('triangulation');
    expect(r.body.position_estimee.avec).toMatch(/^signalement SIG-/);
    expect(haversineM(r.body.position_estimee, estimate)).toBeLessThan(300);
    expect(r.body.position_estimee.incertitude_m).toBeLessThan(1500);
  });

  it('direction seule sans recoupement : alerte sur l\'observateur, incertitude large', async () => {
    const far = { lon: 6.4, lat: 33.4 };
    const r = await request(app).post('/api/public/reports').set('X-Forwarded-For', '10.50.0.3')
      .send({ ...base, ...far, bearing_deg: 300, bearing_method: 'manuel' });
    expect(r.status).toBe(201);
    expect(r.body.position_estimee).toBeNull();
    const p = (await pool.query(`SELECT ST_NPoints(sighting_line) n, estimated_geom IS NULL sans FROM public_reports WHERE reference = $1`, [r.body.reference])).rows[0];
    expect(p).toEqual({ n: 2, sans: true });
  });

  it('croisement collé à l\'observateur : pas de fausse triangulation', async () => {
    // visée vers le nord-ouest qui coupe la ligne du 2e témoin à quelques centaines de mètres seulement
    const onLine = destinationPoint(estimate, 180, 8000); // sur la ligne de visée du 2e témoin (qui va jusqu'à 15 km au sud)
    const start = destinationPoint(onLine, 270, 200);
    const r = await request(app).post('/api/public/reports').set('X-Forwarded-For', '10.50.0.4')
      .send({ ...base, ...start, bearing_deg: 90, bearing_method: 'boussole', compass_accuracy: 'bonne' });
    expect(r.status).toBe(201);
    expect(r.body.position_estimee).toBeNull();
    const x = (await pool.query(`SELECT count(*)::int n FROM public_reports a, public_reports b WHERE a.reference = $1 AND b.reference <> a.reference AND ST_Intersects(a.sighting_line, b.sighting_line)`, [r.body.reference])).rows[0];
    expect(x.n).toBeGreaterThan(0); // les lignes se croisent bien, mais le croisement est écarté
  });

  it('valeurs invalides refusées', async () => {
    expect((await request(app).post('/api/public/reports').send({ ...base, ...OBS, bearing_deg: 400 })).status).toBe(400);
    expect((await request(app).post('/api/public/reports').send({ ...base, ...OBS, bearing_deg: 10, distance_class: 'tres_loin' })).status).toBe(400);
  });
});
