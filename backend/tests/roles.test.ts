/**
 * Rôles et moyens (v0.20) : menu par profil, création de stations / postes de vigie / caméras limitée au territoire,
 * drones séparés des autres moyens, import des messages SYNOP et de la liste officielle des stations.
 * Le fichier « isd-history » du test est CONSTRUIT au format NOAA (60999 et 60998 sont fictifs).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import { ROLE_PERMISSIONS, hasPermission, type Permission } from '@fdz/shared';
import { ROUTE_ACCESS } from '../../frontend/src/services/access';

const url = process.env.DATABASE_URL!;
let app: any, pool: any;
const tok: Record<string, string> = {};
const as = (u: string) => ({ Authorization: `Bearer ${tok[u]}` });
let inW15: { lon: number; lat: number }, inW31: { lon: number; lat: number };

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  await (await import('../src/database/cli')).reset();
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  for (const u of ['admin', 'wilaya15', 'agent', 'drones', 'vigie', 'operateur', 'sig', 'expert']) {
    tok[u] = (await request(app).post('/api/auth/login').send({ email: `${u}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
  const pt = async (w: number) => (await pool.query(`SELECT ST_X(c) lon, ST_Y(c) lat FROM (SELECT ST_PointOnSurface(geom) c FROM wilaya_territories WHERE code = $1) x`, [w])).rows[0];
  inW15 = await pt(15); inW31 = await pt(31);
}, 120_000);
afterAll(async () => { await pool?.end(); });

describe('menu par profil', () => {
  const visible = (role: keyof typeof ROLE_PERMISSIONS) => Object.keys(ROUTE_ACCESS).filter((r) => ROUTE_ACCESS[r]((p) => hasPermission(role, p as Permission)));
  it('agent forestier : pas d\'administration, de prévention ni de modèles', () => {
    const v = visible('agent_forestier');
    expect(v).toEqual(expect.arrayContaining(['/', '/carte', '/alertes', '/incendies', '/moyens']));
    for (const r of ['/admin', '/prevention', '/risque', '/previsions', '/eclosion', '/consignes']) expect(v).not.toContain(r);
  });
  it('observateur de vigie : alertes, carte, moyens seulement', () => {
    expect(visible('observateur_vigie').sort()).toEqual(['/', '/alertes', '/carte', '/moyens'].sort());
  });
  it('administrateur national : tout', () => {
    expect(visible('admin_national').length).toBe(Object.keys(ROUTE_ACCESS).length);
  });
});

describe('ajout de moyens', () => {
  const station = (p: { lon: number; lat: number }, code: string) => ({ code, nom: 'Station essai', organisme: 'essai', type: 'locale', ...p });
  it('agent, observateur, opérateur, expert : création refusée', async () => {
    for (const u of ['agent', 'vigie', 'operateur', 'expert']) {
      expect((await request(app).post('/api/resources/stations').set(as(u)).send(station(inW15, `S-${u}`))).status).toBe(403);
      expect((await request(app).post('/api/resources/lookouts').set(as(u)).send({ code: `V-${u}`, nom: 'x', organisme: 'x', ...inW15 })).status).toBe(403);
      expect((await request(app).post('/api/resources/cameras').set(as(u)).send({ code: `C-${u}`, nom: 'x', organisme: 'x', camera_type: 'thermique', ...inW15 })).status).toBe(403);
    }
  });
  it('responsable drones : ses drones oui, les autres moyens non', async () => {
    expect((await request(app).post('/api/resources/stations').set(as('drones')).send(station(inW15, 'S-DRN'))).status).toBe(403);
    const d = await request(app).post('/api/resources/drones').set(as('drones')).send({
      code: 'DRN-T1', organisme: 'Protection civile', drone_type: 'multirotor', endurance_min: 40, max_range_km: 8, ...inW15 });
    expect(d.status).toBe(201);
    expect((await request(app).post('/api/resources/drones').set(as('agent')).send({
      code: 'DRN-T2', organisme: 'x', drone_type: 'multirotor', endurance_min: 40, max_range_km: 8, ...inW15 })).status).toBe(403);
  });
  it('responsable de wilaya : dans sa wilaya seulement', async () => {
    expect((await request(app).post('/api/resources/stations').set(as('wilaya15')).send(station(inW15, 'S-W15'))).status).toBe(201);
    const out = await request(app).post('/api/resources/stations').set(as('wilaya15')).send(station(inW31, 'S-W31'));
    expect(out.status).toBe(403);
    expect(out.body.error).toMatch(/wilaya 31/);
    const v = await request(app).post('/api/resources/lookouts').set(as('wilaya15')).send({ code: 'VIG-15-T', nom: 'Vigie essai', organisme: 'Conservation des forêts', ...inW15, visibility_radius_km: 20 });
    expect(v.status).toBe(201);
    expect((await request(app).post('/api/resources/lookouts').set(as('wilaya15')).send({ code: 'VIG-31-T', nom: 'Vigie hors wilaya', organisme: 'Conservation', ...inW31 })).status).toBe(403);
    expect((await request(app).patch(`/api/resources/lookouts/${v.body.id}/status`).set(as('wilaya15')).send({ status: 'maintenance' })).status).toBe(200);
    // longitude oubliée en positif : hors du pays → refus explicite
    expect((await request(app).post('/api/resources/cameras').set(as('admin')).send({ code: 'C-MER', nom: 'Caméra en mer', organisme: 'Conservation', camera_type: 'visible', lat: 38.5, lon: 5 })).status).toBe(400);
  });
  it('wilaya voisine : visible, mais modification réservée à cette wilaya', async () => {
    const neighbour = (await pool.query(`SELECT id, wilaya_code FROM lookout_posts WHERE wilaya_code <> 15 AND wilaya_code IS NOT NULL LIMIT 1`)).rows[0];
    if (!neighbour) return;
    const list = await request(app).get('/api/resources/lookouts').set(as('wilaya15'));
    const seen = list.body.some((l: any) => l.id === neighbour.id);
    const r = await request(app).patch(`/api/resources/lookouts/${neighbour.id}/status`).set(as('wilaya15')).send({ status: 'maintenance' });
    expect(r.status).toBe(seen ? 403 : 404);
    expect((await request(app).patch(`/api/resources/lookouts/${neighbour.id}/status`).set(as('admin')).send({ status: 'operationnel' })).status).toBe(200);
  });

  it('caméra : créée, adresse du flux jamais renvoyée par la liste', async () => {
    const c = await request(app).post('/api/resources/cameras').set(as('wilaya15')).send({
      code: 'CAM-15-T', nom: 'Caméra essai', organisme: 'Conservation des forêts', camera_type: 'thermique', ...inW15,
      azimuth_deg: 120, fov_deg: 50, range_km: 12, stream_protocol: 'rtsp', stream_url: 'rtsp://secret.example/flux' });
    expect(c.status).toBe(201);
    const list = await request(app).get('/api/resources/cameras').set(as('agent'));
    const row = list.body.find((x: any) => x.code === 'CAM-15-T');
    expect(row).toMatchObject({ camera_type: 'thermique', wilaya_code: 15 });
    expect(JSON.stringify(list.body)).not.toMatch(/secret/);
    const aud = (await pool.query(`SELECT details FROM audit_log WHERE action = 'camera.create' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(JSON.stringify(aud)).not.toMatch(/secret/);
  });
});

describe('import SYNOP et liste officielle des stations', () => {
  it('un agent ne peut pas importer de messages SYNOP', async () => {
    expect((await request(app).post('/api/synop/import').set(as('agent')).send({ texte: 'AAXX 15121\n60520 31470 72306 10190 20020=', annee: 2026, mois: 11 })).status).toBe(403);
  });

  const isd = [
    '"USAF","WBAN","STATION NAME","CTRY","STATE","ICAO","LAT","LON","ELEV(M)","BEGIN","END"',
    '"605200","99999","SIDI BEL ABBES","AG","","DAOS","+35.200","-000.617","+0476.0","19730101","20261214"',
    '"605200","99999","SIDI BEL ABBES","AG","","","+35.183","-000.600","+0470.0","19500101","19721231"',  // ancienne période : écartée au profit de la récente
    '"609990","99999","STATION ESSAI TIZI","AG","","","+36.700","+004.050","+0188.0","19900101","20261210"',
    '"609980","99999","STATION FERMEE","AG","","","+36.000","+003.000","+0500.0","19700101","20101231"',
    '"601150","99999","OUJDA","MO","","GMFO","+34.783","-001.933","+0468.0","19730101","20261214"',
    '"999999","12345","NON OMM","AG","","","+36.000","+003.000","+0010.0","20000101","20261214"',
  ].join('\n');

  it('aperçu : stations algériennes actives à numéro OMM, rien écrit', async () => {
    const r = await request(app).post('/api/synop/stations/import').set(as('admin')).attach('file', Buffer.from(isd), 'isd-history.csv');
    expect(r.status).toBe(200);
    expect(r.body.resume).toMatchObject({ format: 'NOAA isd-history', lues: 2, creations: 2 });
    expect(r.body.resume.ignorees).toMatchObject({ pays: 1, inactives: 2, sans_omm: 1 }); // dont l'ancienne période 1950-1972 de 60520
    const sba = r.body.lignes.find((l: any) => l.wmo === '60520');
    expect(sba).toMatchObject({ nom: 'Sidi Bel Abbes', lat: 35.2, lon: -0.617, altitude_m: 476, wilaya_code: 22 });
    expect((await pool.query(`SELECT count(*)::int n FROM weather_stations WHERE wmo_id IN ('60520','60999')`)).rows[0].n).toBe(0);
  });

  it('compte de wilaya : seulement les stations de sa wilaya', async () => {
    const r = await request(app).post('/api/synop/stations/import').set(as('wilaya15')).attach('file', Buffer.from(isd), 'isd-history.csv').field('appliquer', 'true');
    expect(r.body.resume).toMatchObject({ creations: 1, hors_champ: 1 });
    expect(r.body.lignes.find((l: any) => l.wmo === '60520').action).toMatch(/autre wilaya/);
    expect((await pool.query(`SELECT wilaya_code, type, organisme FROM weather_stations WHERE wmo_id = '60999'`)).rows[0]).toMatchObject({ wilaya_code: 15, type: 'onm_fixe', organisme: 'ONM' });
  });

  it('administrateur : création puis réimport sans doublon', async () => {
    const r = await request(app).post('/api/synop/stations/import').set(as('admin')).attach('file', Buffer.from(isd), 'isd-history.csv').field('appliquer', 'true');
    expect(r.body.resume).toMatchObject({ creations: 1, inchangees: 1 });
    const s = (await pool.query(`SELECT code, wmo_id, altitude_m::float alt, ST_Y(geom) lat, ST_X(geom) lon, source FROM weather_stations WHERE wmo_id = '60520'`)).rows[0];
    expect(s).toMatchObject({ code: '60520', alt: 476, lat: 35.2, lon: -0.617 });
    expect(s.source).toMatch(/NOAA isd-history/);
    const again = await request(app).post('/api/synop/stations/import').set(as('admin')).attach('file', Buffer.from(isd), 'isd-history.csv').field('appliquer', 'true');
    expect(again.body.resume).toMatchObject({ creations: 0, inchangees: 2 });
  });

  it('format OSCAR/Surface reconnu (identifiant WIGOS)', async () => {
    const csv = 'Name,WIGOS Station Identifier,Latitude,Longitude,Elevation,Territory,Station type\n"Sidi Bel Abbes",0-20000-0-60520,35.2,-0.617,476,Algeria,Land (fixed)\n"Paris",0-20000-0-07150,48.8,2.3,75,France,Land (fixed)\n';
    const r = await request(app).post('/api/synop/stations/import').set(as('admin')).attach('file', Buffer.from(csv), 'oscar.csv');
    expect(r.body.resume).toMatchObject({ format: 'WMO OSCAR/Surface', lues: 1 });
    expect(r.body.lignes[0]).toMatchObject({ wmo: '60520', action: 'existe déjà (inchangée)' });
  });
});
