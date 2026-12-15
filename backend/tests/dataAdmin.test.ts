/**
 * Sauvegarde, réinitialisation (démo seulement / repartir de zéro) et restauration.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');
let app: any, pool: any;
const tokens: Record<string, string> = {};
const auth = (w: string) => ({ Authorization: `Bearer ${tokens[w]}` });
const count = async (sql: string) => (await pool.query(sql)).rows[0].n as number;
let before: Record<string, number> = {};
const snapshot = async () => ({
  alerts: await count(`SELECT count(*)::int n FROM alerts`), fires: await count(`SELECT count(*)::int n FROM fires`),
  stations: await count(`SELECT count(*)::int n FROM weather_stations`), obs: await count(`SELECT count(*)::int n FROM weather_observations`),
  users: await count(`SELECT count(*)::int n FROM users`), communes: await count(`SELECT count(*)::int n FROM communes`),
  perim_area: await count(`SELECT COALESCE(round(sum(area_ha)), 0)::int n FROM fire_perimeters`),
});

beforeAll(async () => {
  process.env.BACKUP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fdz-test-sauv-'));
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  await (await import('../src/database/cli')).reset();
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  for (const w of ['admin', 'operateur']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
  before = await snapshot();
}, 180_000);
afterAll(async () => { await pool?.end(); });

const backup = async (type = 'avant_reinitialisation') => {
  const { createBackup } = await import('../src/services/dataAdmin');
  const adminId = (await pool.query(`SELECT id FROM users WHERE email = 'admin@demo.dz'`)).rows[0].id;
  return createBackup(adminId, type as any);
};

describe('sauvegarde', () => {
  it('réservée à l\'administrateur national ; fichier complet, téléchargeable', async () => {
    expect((await request(app).post('/api/admin/donnees/sauvegardes').set(auth('operateur')).send({})).status).toBe(403);
    const r = await request(app).post('/api/admin/donnees/sauvegardes').set(auth('admin')).send({ note: 'test' });
    expect(r.status).toBe(201);
    expect(r.body.tables.alerts).toBe(before.alerts);
    expect(r.body.tables.communes).toBe(before.communes);
    const list = await request(app).get('/api/admin/donnees/sauvegardes').set(auth('admin'));
    expect(list.body.sauvegardes[0].present).toBe(true);
    const dl = await request(app).get(`/api/admin/donnees/sauvegardes/${r.body.id}/fichier`).set(auth('admin')).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(dl.status).toBe(200);
    const header = JSON.parse(zlib.gunzipSync(dl.body).toString('utf8').split('\n')[0]);
    expect(header.format).toBe('fdz-sauvegarde');
    expect(header.tables).toContain('fires');
  });
});

describe('réinitialisation', () => {
  it('aperçu sans effet ; garde-fous (phrase, mot de passe, sauvegarde préalable)', async () => {
    const p = await request(app).post('/api/admin/donnees/reinitialisation/apercu').set(auth('admin')).send({ mode: 'demo' });
    expect(p.status).toBe(200);
    expect(p.body.tables.alerts).toBe(before.alerts);
    expect(await snapshot()).toEqual(before); // rien n'a changé
    const b = await backup();
    const base = { mode: 'demo', sauvegarde_id: b.id, confirmation: 'RÉINITIALISER', mot_de_passe: 'Demo!2026' };
    expect((await request(app).post('/api/admin/donnees/reinitialisation').set(auth('admin')).send({ ...base, confirmation: 'oui' })).status).toBe(400);
    expect((await request(app).post('/api/admin/donnees/reinitialisation').set(auth('admin')).send({ ...base, mot_de_passe: 'faux' })).status).toBe(403);
    const manual = await backup('manuelle');
    expect((await request(app).post('/api/admin/donnees/reinitialisation').set(auth('admin')).send({ ...base, sauvegarde_id: manual.id })).status).toBe(409);
    // comptes de démo : refusé tant qu'on est connecté avec un compte de démonstration
    const cd = await request(app).post('/api/admin/donnees/reinitialisation').set(auth('admin')).send({ ...base, comptes_demo: true });
    expect(cd.status).toBe(409);
    expect(cd.body.error).toMatch(/compte de démonstration/);
    expect(await snapshot()).toEqual(before);
  });

  it('« démo seulement » : plus aucune donnée de démonstration, référentiels et comptes conservés ; restauration complète', async () => {
    const b = await backup();
    const r = await request(app).post('/api/admin/donnees/reinitialisation').set(auth('admin'))
      .send({ mode: 'demo', sauvegarde_id: b.id, confirmation: 'RÉINITIALISER', mot_de_passe: 'Demo!2026' });
    expect(r.status).toBe(200);
    expect(await count(`SELECT count(*)::int n FROM alerts WHERE is_demo`)).toBe(0);
    expect(await count(`SELECT count(*)::int n FROM fires WHERE is_demo`)).toBe(0);
    expect(await count(`SELECT count(*)::int n FROM weather_stations WHERE is_demo`)).toBe(0);
    expect(await count(`SELECT count(*)::int n FROM communes`)).toBe(before.communes);
    expect(await count(`SELECT count(*)::int n FROM users`)).toBe(before.users);
    expect(await count(`SELECT count(*)::int n FROM audit_log WHERE action = 'data.reset'`)).toBe(1);
    // restauration de la sauvegarde préalable
    const back = await request(app).post('/api/admin/donnees/restauration').set(auth('admin'))
      .send({ sauvegarde_id: b.id, confirmation: 'RESTAURER', mot_de_passe: 'Demo!2026' });
    if (back.status !== 200) console.log('RESTORE', back.body);
    expect(back.status).toBe(200);
    expect(back.body.sauvegarde_de_securite).toMatch(/^fdz-sauvegarde-/);
    expect(await snapshot()).toEqual(before);
    // les séquences repartent après les identifiants restaurés ; la connexion fonctionne toujours
    const login = await request(app).post('/api/auth/login').send({ email: 'operateur@demo.dz', password: 'Demo!2026' });
    expect(login.status).toBe(200);
    await pool.query(`INSERT INTO audit_log (action) VALUES ('test.sequence')`);
  });

  it('« repartir de zéro » : données opérationnelles vidées, moyens conservés et remis disponibles', async () => {
    const b = await backup();
    const p = await request(app).post('/api/admin/donnees/reinitialisation/apercu').set(auth('admin')).send({ mode: 'zero' });
    expect(p.body.tables.fires).toBe(before.fires);
    expect(p.body.tables.weather_stations).toBeUndefined();
    const r = await request(app).post('/api/admin/donnees/reinitialisation').set(auth('admin'))
      .send({ mode: 'zero', sauvegarde_id: b.id, confirmation: 'RÉINITIALISER', mot_de_passe: 'Demo!2026' });
    expect(r.status).toBe(200);
    for (const t of ['alerts', 'fires', 'weather_observations', 'simulations', 'risk_maps', 'notifications', 'fwi_daily', 'weather_forecasts']) {
      expect(await count(`SELECT count(*)::int n FROM ${t}`)).toBe(0);
    }
    expect(await count(`SELECT count(*)::int n FROM weather_stations`)).toBe(before.stations);
    expect(await count(`SELECT count(*)::int n FROM intervention_units WHERE statut IN ('engage', 'prepositionne')`)).toBe(0);
    expect(await count(`SELECT count(*)::int n FROM users`)).toBe(before.users);
    expect(await count(`SELECT count(*)::int n FROM wilaya_territories`)).toBeGreaterThan(40);
    // la plateforme fonctionne à vide
    expect((await request(app).get('/api/dashboard/summary').set(auth('operateur'))).status).toBe(200);
    expect((await request(app).get('/api/alerts').set(auth('operateur'))).status).toBe(200);
    // et tout revient
    const back = await request(app).post('/api/admin/donnees/restauration').set(auth('admin'))
      .send({ sauvegarde_id: b.id, confirmation: 'RESTAURER', mot_de_passe: 'Demo!2026' });
    expect(back.status).toBe(200);
    expect(await snapshot()).toEqual(before);
  });

  it('« zéro » avec les moyens : stations, drones, massifs vidés aussi', async () => {
    const p = await request(app).post('/api/admin/donnees/reinitialisation/apercu').set(auth('admin')).send({ mode: 'zero', moyens: true });
    expect(p.status).toBe(200);
    expect(p.body.tables.weather_stations).toBe(before.stations);
    expect(p.body.tables.forest_massifs).toBeGreaterThan(0);
    expect(await snapshot()).toEqual(before);
  });

  it('restauration refusée pour un fichier étranger ou d\'un autre schéma, sans rien changer', async () => {
    const bad = path.join(os.tmpdir(), 'fdz-faux.json.gz');
    fs.writeFileSync(bad, zlib.gzipSync(JSON.stringify({ format: 'autre' }) + '\n'));
    const r1 = await request(app).post('/api/admin/donnees/restauration').set(auth('admin'))
      .field('confirmation', 'RESTAURER').field('mot_de_passe', 'Demo!2026').attach('file', bad);
    expect(r1.status).toBe(409);
    expect(r1.body.error).toMatch(/pas une sauvegarde/);
    fs.writeFileSync(bad, zlib.gzipSync(JSON.stringify({ format: 'fdz-sauvegarde', migrations: ['001_core_schema.sql', '999_futur.sql'], tables: [], colonnes: {} }) + '\n'));
    const r2 = await request(app).post('/api/admin/donnees/restauration').set(auth('admin'))
      .field('confirmation', 'RESTAURER').field('mot_de_passe', 'Demo!2026').attach('file', bad);
    expect(r2.status).toBe(409);
    expect(r2.body.error).toMatch(/autre version du schéma/);
    expect(await snapshot()).toEqual(before);
  });
});
