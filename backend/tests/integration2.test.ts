/**
 * Tests d'intégration des étapes 4 à 7 et de l'API mobile (base PostGIS de test réinitialisée).
 * Les tests qui exigent le moteur Python sont ignorés s'il n'est pas démarré.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import pg from 'pg';
import { fwiDay } from '../src/risk/fwi';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');
const SAMPLES = path.resolve(__dirname, '../../data/samples');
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
  for (const w of ['admin', 'operateur', 'wilaya15', 'vigie', 'agent', 'drones', 'sig', 'expert']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
});
afterAll(async () => { await pool?.end(); });

describe('FWI (Van Wagner 1987)', () => {
  it('reproduit l\'exemple de référence', () => {
    const r = fwiDay({ temp: 17, rh: 42, wind: 25, rain: 0, month: 4 });
    expect(r.ffmc).toBeCloseTo(87.69, 1); expect(r.dmc).toBeCloseTo(8.55, 1); expect(r.dc).toBeCloseTo(19.01, 1);
    expect(r.isi).toBeCloseTo(10.85, 1); expect(r.bui).toBeCloseTo(8.49, 1); expect(r.fwi).toBeCloseTo(10.10, 1);
  });
  it('la pluie fait baisser les codes', () => {
    const dry = fwiDay({ temp: 30, rh: 30, wind: 20, rain: 0, month: 7 }, { ffmc: 90, dmc: 50, dc: 400 });
    const wet = fwiDay({ temp: 30, rh: 30, wind: 20, rain: 20, month: 7 }, { ffmc: 90, dmc: 50, dc: 400 });
    expect(wet.ffmc).toBeLessThan(dry.ffmc); expect(wet.dmc).toBeLessThan(dry.dmc); expect(wet.dc).toBeLessThan(dry.dc);
  });
});

describe('cartes de danger', () => {
  it('calcul FWI + carte de danger + statistiques zonales', async () => {
    const r = await request(app).post('/api/risk/fwi/compute').set(auth('sig')).send({ days: 2 });
    expect(r.status).toBe(200);
    // le FWI du jour n'existe qu'après l'observation de midi : avant midi, seule la veille est calculée
    expect(Math.max(r.body[0].calculees, r.body[1].calculees)).toBeGreaterThan(10);
    const d = await request(app).post('/api/risk/danger/generate').set(auth('sig')).send({});
    expect(d.status).toBe(201);
    const m = await request(app).get(`/api/risk/maps/${d.body.id}`).set(auth('operateur'));
    expect(m.body.values.length).toBe(m.body.grid.ncols * m.body.grid.nrows);
    expect(m.body.classes.calibrated).toBe(false);
    expect(m.body.values.filter((v: any) => v !== null).length).toBeGreaterThan(5000);
    const z = await request(app).get(`/api/risk/maps/${d.body.id}/zonal?level=massif`).set(auth('operateur'));
    expect(z.body.zones.length).toBeGreaterThan(5);
    expect((await request(app).post('/api/risk/danger/generate').set(auth('vigie')).send({})).status).toBe(403);
  });
});

describe('base historique', () => {
  it('contrôle à blanc d\'un CSV piégé : erreurs, doublons, avertissements', async () => {
    const r = await request(app).post('/api/history/import').set(auth('sig')).field('dry_run', 'true').attach('file', path.join(SAMPLES, 'historique_exemple.csv'));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ enregistrements: 7, valides: 3, doublons: 1, erreurs: 3, importes: 0 });
    const msgs = r.body.lignes.flatMap((l: any) => [...l.erreurs, ...l.avertissements]).join(' | ');
    expect(msgs).toMatch(/Superficie invalide/);
    expect(msgs).toMatch(/futur/);
    expect(msgs).toMatch(/hors d'Algérie/);
    expect(msgs).toMatch(/chef-lieu/);
    expect((await pool.query(`SELECT count(*)::int n FROM fires WHERE external_ref LIKE 'EX-%'`)).rows[0].n).toBe(0);
  });
  it('import effectif puis réimport sans doublon', async () => {
    const r = await request(app).post('/api/history/import').set(auth('sig')).field('dry_run', 'false').attach('file', path.join(SAMPLES, 'historique_exemple.csv'));
    expect(r.body.importes).toBe(3);
    const again = await request(app).post('/api/history/import').set(auth('sig')).field('dry_run', 'false').attach('file', path.join(SAMPLES, 'historique_exemple.csv'));
    expect(again.body.importes).toBe(0);
    expect(again.body.doublons).toBe(4);
    const f = (await pool.query(`SELECT weather_snapshot, damages, wilaya_code FROM fires WHERE external_ref = 'EX-2019-001'`)).rows[0];
    expect(f.weather_snapshot.fwi).toBe(42);
    expect(f.damages.degats).toBe('Clôtures détruites');
    expect(f.wilaya_code).toBe(15);
  });
  it.each([
    ['historique_exemple.geojson', 2, true],
    ['historique_exemple.kml', 1, true],
    ['historique_exemple_shp.zip', 1, true],
    ['historique_exemple.xlsx', 2, false],
  ])('import %s', async (file, n, hasPerimeter) => {
    const r = await request(app).post('/api/history/import').set(auth('sig')).field('dry_run', 'false').attach('file', path.join(SAMPLES, file));
    expect(r.status).toBe(201);
    expect(r.body.importes).toBe(n);
    if (hasPerimeter) {
      const p = (await pool.query(`SELECT count(*)::int n FROM fire_perimeters p JOIN fires f ON f.id = p.fire_id WHERE f.import_id = $1 AND p.is_final`, [r.body.importId])).rows[0];
      expect(p.n).toBeGreaterThanOrEqual(1);
    }
  });
  it('surface du shapefile cohérente avec la superficie déclarée (250 ha)', async () => {
    const r = (await pool.query(`SELECT p.area_ha FROM fire_perimeters p JOIN fires f ON f.id = p.fire_id WHERE f.external_ref = 'EX-SHP-001'`)).rows[0];
    expect(r.area_ha).toBeGreaterThan(200); expect(r.area_ha).toBeLessThan(330);
  });
  it('édition versionnée d\'une fiche', async () => {
    const f = (await pool.query(`SELECT id FROM fires WHERE external_ref = 'EX-2019-001'`)).rows[0];
    expect([403, 404]).toContain((await request(app).patch(`/api/history/fires/${f.id}`).set(auth('vigie')).send({ cause_probable: 'x' })).status); // refus (droit ou territoire)
    const r = await request(app).patch(`/api/history/fires/${f.id}`).set(auth('sig')).send({ cause_probable: 'Travaux agricoles', declared_area_ha: 125, comment: 'Rapport DGF rectifié' });
    expect(r.body.version).toBe(2);
    const h = await request(app).get(`/api/history/fires/${f.id}/history`).set(auth('sig'));
    expect(h.body[0].changes.cause_probable).toEqual({ avant: 'Inconnue', apres: 'Travaux agricoles' });
  });
  it('statistiques par cause', async () => {
    const r = await request(app).get('/api/history/stats?group=cause').set(auth('operateur'));
    expect(r.body.rows.find((x: any) => x.cle === 'Travaux agricoles')).toBeTruthy();
  });
});

describe('consignes publiques à double validation', () => {
  it('le rédacteur ne peut pas valider ; diffusion après validation par un tiers', async () => {
    const c = await request(app).post('/api/notices').set(auth('wilaya15')).send({ audience: 'public', level: 'consigne_officielle', title: 'Évacuation préventive', body: 'Consigne de test', wilaya_code: 15 });
    expect(c.body.status).toBe('attente_validation');
    expect((await request(app).get('/api/public/notices?wilaya=15')).body.find((n: any) => n.id === c.body.id)).toBeUndefined();
    expect((await request(app).post(`/api/notices/${c.body.id}/approve`).set(auth('wilaya15')).send({})).status).toBe(403);
    expect((await request(app).post(`/api/notices/${c.body.id}/approve`).set(auth('operateur')).send({})).status).toBe(403);
    const ok = await request(app).post(`/api/notices/${c.body.id}/approve`).set(auth('admin')).send({});
    expect(ok.body.delivery.push).toBe('non_configure');
    expect((await request(app).get('/api/public/notices?wilaya=15')).body.find((n: any) => n.id === c.body.id)).toBeTruthy();
    expect((await request(app).get('/api/public/notices?wilaya=31')).body.find((n: any) => n.id === c.body.id)).toBeUndefined();
  });
  it('un responsable de wilaya ne publie pas hors de sa wilaya', async () => {
    expect((await request(app).post('/api/notices').set(auth('wilaya15')).send({ audience: 'public', level: 'vigilance', title: 'Test', body: 'Hors zone', wilaya_code: 6 })).status).toBe(403);
  });
});

describe('API mobile', () => {
  it('signalement citoyen hors connexion renvoyé deux fois : une seule référence', async () => {
    const id = crypto.randomUUID();
    const body = { lon: 5.9, lat: 36.7, location_method: 'carte', smoke: true, client_uuid: id };
    const a = await request(app).post('/api/public/reports').set('X-Forwarded-For', '10.9.9.1').send(body);
    const b = await request(app).post('/api/public/reports').set('X-Forwarded-For', '10.9.9.2').send(body);
    expect(a.status).toBe(201); expect(b.status).toBe(200);
    expect(b.body.reference).toBe(a.body.reference);
  });
  it('jetons push : citoyen anonyme accepté, profil professionnel sans session refusé', async () => {
    expect((await request(app).post('/api/mobile/push-tokens').send({ token: 'ExponentPushToken[test-citoyen]', platform: 'android', profile: 'citizen', wilaya_code: 15 })).status).toBe(200);
    expect((await request(app).post('/api/mobile/push-tokens').send({ token: 'ExponentPushToken[test-agent]', platform: 'android', profile: 'forest-agent' })).status).toBe(401);
  });
  it('synchronisation idempotente et gestion des conflits', async () => {
    const post = (await pool.query(`SELECT id FROM lookout_posts WHERE code = 'DEMO-VIG-01'`)).rows[0];
    const items = [
      { client_uuid: crypto.randomUUID(), type: 'observation', created_at: new Date().toISOString(), payload: { lon: 4.3, lat: 36.6, description: 'Fumée (hors ligne)', accuracy_m: 20 } },
      { client_uuid: crypto.randomUUID(), type: 'lookout_observation', created_at: new Date().toISOString(), payload: { lookout_id: post.id, smoke: true, azimuth_deg: 45, distance_km: 3 } },
      { client_uuid: crypto.randomUUID(), type: 'observation', created_at: new Date().toISOString(), payload: { source_type: 'citoyen', lon: 4, lat: 36 } },
    ];
    const r1 = await request(app).post('/api/mobile/sync').set(auth('agent')).send({ device_id: 'tel-1', profile: 'forest-agent', items });
    expect(r1.body.results.map((r: any) => r.status)).toEqual(['accepte', 'accepte', 'rejete']);
    const r2 = await request(app).post('/api/mobile/sync').set(auth('agent')).send({ device_id: 'tel-1', profile: 'forest-agent', items: items.slice(0, 2) });
    expect(r2.body.results.map((r: any) => r.status)).toEqual(['doublon', 'doublon']);
    // conflit : résultat de mission sur une mission déjà terminée côté serveur
    const m = (await pool.query(`SELECT id FROM verification_missions WHERE status = 'terminee' LIMIT 1`)).rows[0];
    const r3 = await request(app).post('/api/mobile/sync').set(auth('drones')).send({ device_id: 'tel-2', profile: 'drone-operator',
      items: [{ client_uuid: crypto.randomUUID(), type: 'mission_result', created_at: new Date().toISOString(), payload: { mission_id: m.id, result: 'pas_de_feu' } }] });
    expect(r3.body.results[0].status).toBe('conflit');
    expect(r3.body.results[0].server_state.status).toBe('terminee');
  });
  it('média géolocalisé et trajectoire GPX de drone', async () => {
    const m = (await pool.query(`SELECT id FROM verification_missions LIMIT 1`)).rows[0];
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const up = await request(app).post('/api/mobile/media').set(auth('drones')).field('owner_type', 'mission').field('owner_id', m.id).field('kind', 'thermique')
      .field('lon', '7.6').field('lat', '36.9').attach('file', png, { filename: 'ir.png', contentType: 'image/png' });
    expect(up.status).toBe(201);
    const gpx = `<gpx><trk><trkseg><trkpt lat="36.90" lon="7.60"><ele>120</ele><time>2026-07-01T10:00:00Z</time></trkpt><trkpt lat="36.91" lon="7.61"><time>2026-07-01T10:01:00Z</time></trkpt></trkseg></trk></gpx>`;
    const t = await request(app).post(`/api/mobile/missions/${m.id}/track`).set(auth('drones')).attach('file', Buffer.from(gpx), 'vol.gpx');
    expect(t.body).toMatchObject({ recus: 2, inseres: 2 });
    const line = await request(app).get(`/api/mobile/missions/${m.id}/track`).set(auth('drones'));
    expect(line.body.n).toBe(2);
  });
});

describe('moteur scientifique (si démarré)', () => {
  it('susceptibilité : 4 algorithmes, un actif, carte de risque', async () => {
    if (!science) return;
    const r = await request(app).post('/api/risk/susceptibility/train').set(auth('expert')).send({ algorithms: ['logreg', 'random_forest'] });
    expect(r.status).toBe(201);
    const models = await request(app).get('/api/risk/models').set(auth('expert'));
    expect(models.body.filter((m: any) => m.active)).toHaveLength(1);
    expect(models.body[0].metrics.validation_spatiale.auc_roc).toBeGreaterThan(0.5);
    const risk = await request(app).post('/api/risk/risk/generate').set(auth('expert')).send({});
    expect(risk.status).toBe(201);
  }, 300_000);
  it('simulation multi-modèles avec comparaison et couche « simulated »', async () => {
    if (!science) return;
    const fire = (await pool.query(`SELECT id FROM fires WHERE code = 'INC-DEMO-0001'`)).rows[0];
    const per = (await pool.query(`SELECT id FROM fire_perimeters WHERE fire_id = $1 ORDER BY observed_at`, [fire.id])).rows;
    const r = await request(app).post(`/api/simulations/fires/${fire.id}/run`).set(auth('operateur'))
      .send({ models: ['rothermel_mtt', 'huygens_ellipse', 'hybride_calibre'], horizons_min: [30, 60], ensemble_members: 3, start_from: 'perimetre', perimeter_id: per[1].id, backtest: true });
    expect(r.status).toBe(201);
    const c = await request(app).get(`/api/simulations/comparison/${r.body.comparisonId}`).set(auth('operateur'));
    expect(c.body.simulations.every((s: any) => s.status === 'terminee')).toBe(true);
    expect(c.body.pairwise_iou.length).toBe(6);
    expect(c.body.zones.convergence_ha).toBeGreaterThan(0);
    const sim = await request(app).get(`/api/simulations/${r.body.simulationIds[0]}`).set(auth('operateur'));
    expect(sim.body.assumptions.some((a: any) => a.parametre === 'pente')).toBe(true);
    expect(sim.body.metrics[0].iou).toBeGreaterThan(0);
    const layer = await request(app).get('/api/layers/simulated').set(auth('operateur'));
    expect(layer.body.features.length).toBeGreaterThan(0);
    // les périmètres simulés ne sont jamais dans la table des périmètres observés
    expect((await pool.query(`SELECT count(*)::int n FROM fire_perimeters WHERE fire_id = $1`, [fire.id])).rows[0].n).toBe(3);
  }, 300_000);
});

describe('routes des simulations', () => {
  it('« /simulations/validation » n\'est pas prise pour un identifiant de simulation (régression)', async () => {
    const r = await request(app).get('/api/simulations/validation').set(auth('sig'));
    expect(r.status).toBe(200);
    const nf = await request(app).get('/api/simulations/00000000-0000-0000-0000-000000000000').set(auth('sig'));
    expect(nf.status).toBe(404);
    expect((await request(app).get('/api/simulations/pas-un-uuid').set(auth('sig'))).status).toBe(404);
  });
});
