/**
 * Ordres de mission drone (v0.23) : demande par la wilaya, affectation (drone + télépilote) ou refus par le
 * responsable des drones, exécution et résultat par le télépilote. Aucune commande de vol n'est envoyée.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import crypto from 'node:crypto';

const url = process.env.DATABASE_URL!;
let app: any, pool: any;
const tok: Record<string, string> = {};
const as = (u: string) => ({ Authorization: `Bearer ${tok[u]}` });
let zone15: any, zone31: any, massif15: number, drone15: string, pilote: string;

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  await (await import('../src/database/cli')).reset();
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  for (const u of ['admin', 'wilaya15', 'agent', 'drones', 'telepilote', 'operateur', 'vigie']) {
    tok[u] = (await request(app).post('/api/auth/login').send({ email: `${u}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
  // petit carré (~1 km²) au centre de la wilaya
  const sq = async (w: number) => {
    const c = (await pool.query(`SELECT ST_X(p) lon, ST_Y(p) lat FROM (SELECT ST_PointOnSurface(geom) p FROM wilaya_territories WHERE code = $1) x`, [w])).rows[0];
    const d = 0.005;
    return { type: 'Polygon', coordinates: [[[c.lon - d, c.lat - d], [c.lon + d, c.lat - d], [c.lon + d, c.lat + d], [c.lon - d, c.lat + d], [c.lon - d, c.lat - d]]] };
  };
  zone15 = await sq(15); zone31 = await sq(31);
  massif15 = (await pool.query(`SELECT id FROM forest_massifs WHERE wilaya_code = 15 ORDER BY id LIMIT 1`)).rows[0].id;
  // drone de la wilaya 15, disponible, batterie pleine, posé au centre de la zone (faisabilité garantie)
  const c = zone15.coordinates[0][0];
  drone15 = (await pool.query(
    `INSERT INTO drones (code, drone_type, organisme, status, battery_pct, endurance_min, max_range_km, cruise_speed_kmh, has_thermal_cam, has_visible_cam,
                         wilaya_code, geom, home_geom, is_demo)
     VALUES ('DRN-ORD-15','multirotor','Conservation (essai)','disponible',100,45,15,50,true,true,15,
             ST_SetSRID(ST_MakePoint($1,$2),4326), ST_SetSRID(ST_MakePoint($1,$2),4326), false) RETURNING id`, [c[0] + 0.005, c[1] + 0.005])).rows[0].id;
  pilote = (await pool.query(`SELECT id FROM users WHERE email = 'telepilote@demo.dz'`)).rows[0].id;
}, 120_000);
afterAll(async () => { await pool?.end(); });

const ordre = (o: any = {}) => ({ kind: 'reconnaissance', titre: 'Reconnaissance lisières', zone: zone15, priorite: 'normale', instructions: 'Survoler les lisières', ...o });
const affect = (o: any = {}) => ({
  drone_id: drone15, telepilote_id: pilote,
  confirmations: { authorisations: true, meteo: true, deconfliction: true }, ...o,
});

describe('demande d\'un ordre de mission', () => {
  it('le responsable de wilaya demande une reconnaissance dans sa wilaya, sans choisir le drone', async () => {
    const r = await request(app).post('/api/missions/ordres').set(as('wilaya15')).send(ordre());
    expect(r.status).toBe(201);
    expect(r.body.wilaya).toBe(15);
    const m = (await pool.query(`SELECT status, is_ordre, resource_id, kind FROM verification_missions WHERE id = $1`, [r.body.id])).rows[0];
    expect(m).toMatchObject({ status: 'demandee', is_ordre: true, resource_id: null, kind: 'reconnaissance' });
    // le responsable des drones est prévenu
    const n = (await pool.query(`SELECT target_roles::text[] r FROM notifications WHERE title LIKE 'Ordre de mission drone%' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(n.r).toContain('responsable_drones');
  });
  it('reconnaissance d\'un massif : zone déduite du massif', async () => {
    const r = await request(app).post('/api/missions/ordres').set(as('wilaya15')).send(ordre({ zone: undefined, massif_id: massif15, titre: 'Massif' }));
    expect([201, 400]).toContain(r.status); // 400 seulement si le massif de démonstration dépasse la surface maximale
    if (r.status === 400) expect(r.body.error).toMatch(/km²/);
  });
  it('hors de sa wilaya : refusé', async () => {
    const r = await request(app).post('/api/missions/ordres').set(as('wilaya15')).send(ordre({ zone: zone31 }));
    expect([403, 404]).toContain(r.status);
  });
  it('zone trop grande : refusée avec la surface', async () => {
    const c = zone15.coordinates[0][0];
    const big = { type: 'Polygon', coordinates: [[[c[0] - 0.2, c[1] - 0.2], [c[0] + 0.2, c[1] - 0.2], [c[0] + 0.2, c[1] + 0.2], [c[0] - 0.2, c[1] + 0.2], [c[0] - 0.2, c[1] - 0.2]]] };
    const r = await request(app).post('/api/missions/ordres').set(as('wilaya15')).send(ordre({ zone: big }));
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/découper/);
  });
  it('agent forestier, observateur, télépilote : pas de demande', async () => {
    for (const u of ['agent', 'vigie', 'telepilote']) expect((await request(app).post('/api/missions/ordres').set(as(u)).send(ordre())).status).toBe(403);
  });
  it('vérification d\'alerte : l\'alerte est requise et doit être ouverte', async () => {
    expect((await request(app).post('/api/missions/ordres').set(as('wilaya15')).send(ordre({ kind: 'verification', zone: undefined }))).status).toBe(400);
  });
});

describe('affectation ou refus par le responsable des drones', () => {
  let id: string;
  beforeAll(async () => { id = (await request(app).post('/api/missions/ordres').set(as('wilaya15')).send(ordre({ titre: 'A affecter' }))).body.id; });

  it('propositions : drones faisables et télépilotes de la wilaya', async () => {
    const r = await request(app).get(`/api/missions/${id}/affectation`).set(as('drones'));
    expect(r.status).toBe(200);
    expect(r.body.drones.find((d: any) => d.resourceId === drone15)?.feasible).toBe(true);
    expect(r.body.telepilotes.map((t: any) => t.id)).toContain(pilote);
  });
  it('sans les trois confirmations : refusé', async () => {
    const r = await request(app).post(`/api/missions/${id}/affecter`).set(as('drones')).send(affect({ confirmations: { authorisations: true, meteo: false, deconfliction: true } }));
    expect(r.status).toBe(400);
  });
  it('sans télépilote : refusé', async () => {
    const r = await request(app).post(`/api/missions/${id}/affecter`).set(as('drones')).send(affect({ telepilote_id: undefined }));
    expect(r.status).toBe(400);
  });
  it('le demandeur (sans gestion des drones) ne peut pas affecter', async () => {
    expect((await request(app).post(`/api/missions/${id}/affecter`).set(as('operateur')).send(affect())).status).toBe(403);
  });
  it('affectation : ordre validé, drone et télépilote désignés', async () => {
    const r = await request(app).post(`/api/missions/${id}/affecter`).set(as('drones')).send(affect());
    expect(r.status).toBe(200);
    expect(r.body.telepilote).toMatch(/Télépilote/);
    const m = (await pool.query(`SELECT status, resource_id, assigned_to, telepilote_nom FROM verification_missions WHERE id = $1`, [id])).rows[0];
    expect(m).toMatchObject({ status: 'validee', resource_id: drone15, assigned_to: pilote });
    // une seconde affectation est refusée
    expect((await request(app).post(`/api/missions/${id}/affecter`).set(as('drones')).send(affect())).status).toBe(409);
  });
  it('refus motivé', async () => {
    const id2 = (await request(app).post('/api/missions/ordres').set(as('wilaya15')).send(ordre({ titre: 'A refuser' }))).body.id;
    expect((await request(app).post(`/api/missions/${id2}/refuser`).set(as('drones')).send({ motif: 'non' })).status).toBe(400);
    const r = await request(app).post(`/api/missions/${id2}/refuser`).set(as('drones')).send({ motif: 'Vent trop fort annoncé toute la journée' });
    expect(r.status).toBe(200);
    expect((await pool.query(`SELECT status, validation_comment FROM verification_missions WHERE id = $1`, [id2])).rows[0])
      .toMatchObject({ status: 'rejetee', validation_comment: 'Vent trop fort annoncé toute la journée' });
  });
});

describe('exécution par le télépilote', () => {
  let id: string;
  beforeAll(async () => {
    await pool.query(`UPDATE drones SET status = 'disponible' WHERE id = $1`, [drone15]);
    await pool.query(`UPDATE verification_missions SET status = 'annulee', closed_at = now() WHERE resource_id = $1::text AND status IN ('validee','en_cours')`, [drone15]);
    id = (await request(app).post('/api/missions/ordres').set(as('wilaya15')).send(ordre({ titre: 'Survol' }))).body.id;
    expect((await request(app).post(`/api/missions/${id}/affecter`).set(as('drones')).send(affect())).status).toBe(200);
  });

  it('la mission apparaît dans l\'application Drones du télépilote', async () => {
    const r = await request(app).get('/api/mobile/missions').set(as('telepilote'));
    expect(r.status).toBe(200);
    const m = r.body.find((x: any) => x.id === id);
    expect(m).toMatchObject({ kind: 'reconnaissance', titre: 'Survol', drone_code: 'DRN-ORD-15', mienne: true });
    expect(Number.isFinite(m.lon)).toBe(true);
  });
  it('la passerelle du poste de pilotage reçoit un ordre de balayage de zone', async () => {
    const key = (await request(app).post('/api/admin/api-keys').set(as('admin'))
      .send({ nom: 'Poste essai', scopes: ['drone_telemetry'], resources: ['DRN-ORD-15'] })).body;
    const r = await request(app).get('/api/telemetry/commands').set('X-API-Key', key.cle);
    expect(r.status).toBe(200);
    const o = r.body.ordres.find((x: any) => x.id === id);
    expect(o).toMatchObject({ type: 'reconnaissance', action: 'balayer_la_zone_et_photographier', objet: 'Survol' });
    expect(o.telepilote).toMatch(/Télépilote/);
  });
  it('un autre compte de terrain ne peut pas déclarer le décollage', async () => {
    expect((await request(app).post(`/api/missions/${id}/start`).set(as('agent'))).status).toBe(403);
  });
  it('décollage puis départ de feu repéré : alerte à vérifier créée (jamais un incendie confirmé)', async () => {
    expect((await request(app).post(`/api/missions/${id}/start`).set(as('telepilote'))).status).toBe(200);
    expect((await pool.query(`SELECT status FROM drones WHERE id = $1`, [drone15])).rows[0].status).toBe('en_mission');
    // résultat d'une vérification refusé pour une reconnaissance
    expect((await request(app).post(`/api/missions/${id}/result`).set(as('telepilote')).send({ result: 'feu_confirme', comment: 'test' })).status).toBe(400);
    // position obligatoire
    expect((await request(app).post(`/api/missions/${id}/result`).set(as('telepilote')).send({ result: 'feu_detecte', comment: 'fumée' })).status).toBe(400);
    const c = zone15.coordinates[0][0];
    const r = await request(app).post(`/api/missions/${id}/result`).set(as('telepilote'))
      .send({ result: 'feu_detecte', comment: 'Fumée blanche en lisière', lon: c[0] + 0.004, lat: c[1] + 0.004 });
    expect(r.status).toBe(200);
    expect(r.body.alerte_creee).toBeTruthy();
    const a = (await pool.query(`SELECT status FROM alerts WHERE id = $1`, [r.body.alerte_creee])).rows[0];
    expect(['nouvelle', 'attente_verification']).toContain(a.status);
    const m = (await pool.query(`SELECT status, result, alerte_signalee_id FROM verification_missions WHERE id = $1`, [id])).rows[0];
    expect(m).toMatchObject({ status: 'terminee', result: 'feu_detecte', alerte_signalee_id: r.body.alerte_creee });
    expect((await pool.query(`SELECT status FROM drones WHERE id = $1`, [drone15])).rows[0].status).toBe('disponible');
  });
  it('application hors ligne : un résultat « rien à signaler » synchronisé plus tard', async () => {
    const id3 = (await request(app).post('/api/missions/ordres').set(as('wilaya15')).send(ordre({ titre: 'Hors ligne' }))).body.id;
    expect((await request(app).post(`/api/missions/${id3}/affecter`).set(as('drones')).send(affect())).status).toBe(200);
    const items = [
      { client_uuid: crypto.randomUUID(), type: 'mission_start', created_at: new Date().toISOString(), payload: { mission_id: id3 } },
      { client_uuid: crypto.randomUUID(), type: 'mission_result', created_at: new Date().toISOString(), payload: { mission_id: id3, result: 'rien_a_signaler', comment: 'RAS' } },
    ];
    const r = await request(app).post('/api/mobile/sync').set(as('telepilote')).send({ device_id: 'essai', profile: 'drone-operator', items });
    expect(r.body.results.map((x: any) => x.status)).toEqual(['accepte', 'accepte']);
    expect(r.status).toBe(200);
    expect((await pool.query(`SELECT status, result FROM verification_missions WHERE id = $1`, [id3])).rows[0]).toMatchObject({ status: 'terminee', result: 'rien_a_signaler' });
  });
});

describe('constat du télépilote validé par la wilaya, photos conservées (v0.24)', () => {
  let id: string, alertId: string, key: string;
  // petite image JPEG valide (1 × 1 pixel)
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');

  beforeAll(async () => {
    await pool.query(`UPDATE verification_missions SET status = 'annulee', closed_at = now() WHERE resource_id = $1::text AND status IN ('validee','en_cours')`, [drone15]);
    await pool.query(`UPDATE drones SET status = 'disponible' WHERE id = $1`, [drone15]);
    const { ingestObservation } = await import('../src/alerts/engine');
    const c = zone15.coordinates[0][0];
    const r = await ingestObservation({ sourceType: 'vigie', observedAt: new Date(), lon: c[0] + 0.004, lat: c[1] + 0.004, uncertaintyM: 300,
      confidence: 0.7, description: 'Fumée (essai constat)', payload: {}, createdBy: null, isDemo: false, idempotencyKey: `essai-constat-${Date.now()}` } as any);
    alertId = r.alertId;
    await pool.query(`UPDATE alerts SET status = 'attente_verification', wilaya_code = 15 WHERE id = $1`, [alertId]);
    const o = await request(app).post('/api/missions/ordres').set(as('wilaya15')).send({ kind: 'verification', alert_id: alertId, titre: 'Vérif constat' });
    expect(o.status).toBe(201);
    id = o.body.id;
    expect((await request(app).post(`/api/missions/${id}/affecter`).set(as('drones')).send(affect())).status).toBe(200);
    expect((await request(app).post(`/api/missions/${id}/start`).set(as('telepilote'))).status).toBe(200);
    key = (await request(app).post('/api/admin/api-keys').set(as('admin')).send({ nom: 'Poste photos', scopes: ['drone_telemetry'], resources: ['DRN-ORD-15'] })).body.cle;
  });

  it('photos du drone : copiées dans la base, visibles dans la mission, servies même si le fichier disparaît', async () => {
    for (let i = 0; i < 2; i++) {
      const r = await request(app).post('/api/telemetry/drones/DRN-ORD-15/media').set('X-API-Key', key)
        .attach('file', jpeg, { filename: 'p.jpg', contentType: 'image/jpeg' }).field('thermal', 'true');
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ mission: id, copie_base: true });
    }
    const imgs = await request(app).get(`/api/missions/${id}/images`).set(as('wilaya15'));
    expect(imgs.status).toBe(200);
    expect(imgs.body.photos.length).toBe(2);
    expect(imgs.body).toMatchObject({ drone: 'DRN-ORD-15', en_vol: true });
    // une seule notification « photos » pour deux photos rapprochées
    const n = (await pool.query(`SELECT count(*)::int n FROM notifications WHERE title LIKE 'Photos de la mission drone : Vérif constat'`)).rows[0].n;
    expect(n).toBe(1);
    // fichier effacé (redémarrage du serveur) : la copie de la base prend le relais
    const fs = await import('node:fs');
    const row = (await pool.query(`SELECT path FROM drone_media WHERE mission_id = $1 LIMIT 1`, [id])).rows[0];
    fs.unlinkSync(row.path);
    const ph = imgs.body.photos.find((p: any) => true);
    const got = await request(app).get(ph.url).set(as('wilaya15'));
    expect(got.status).toBe(200);
    expect(got.headers['content-type']).toMatch(/image\/jpeg/);
  });

  it('« feu confirmé » du télépilote : l\'alerte attend la décision de la wilaya', async () => {
    const r = await request(app).post(`/api/missions/${id}/result`).set(as('telepilote')).send({ result: 'feu_confirme', comment: 'Flammes visibles en lisière' });
    expect(r.status).toBe(200);
    expect(r.body.constat_a_valider).toBe(true);
    expect((await pool.query(`SELECT status FROM alerts WHERE id = $1`, [alertId])).rows[0].status).toBe('en_verification');
    expect((await pool.query(`SELECT constat_statut FROM verification_missions WHERE id = $1`, [id])).rows[0].constat_statut).toBe('a_valider');
    const n = (await pool.query(`SELECT level, target_roles::text[] r FROM notifications WHERE title LIKE 'Constat du télépilote : FEU VU%' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(n.level).toBe('alerte_prioritaire');
    expect(n.r).toEqual(expect.arrayContaining(['responsable_wilaya', 'operateur_centre']));
  });

  it('le télépilote et le responsable des drones ne décident pas', async () => {
    for (const u of ['telepilote', 'drones']) expect((await request(app).post(`/api/missions/${id}/constat`).set(as(u)).send({ decision: 'confirmer' })).status).toBe(403);
  });

  it('la wilaya confirme après avoir vu les images : alerte confirmée, décision tracée', async () => {
    expect((await request(app).post(`/api/missions/${id}/constat`).set(as('wilaya15')).send({ decision: 'infirmer' })).status).toBe(400);
    const r = await request(app).post(`/api/missions/${id}/constat`).set(as('wilaya15')).send({ decision: 'confirmer', commentaire: 'Vu sur les photos thermiques' });
    expect(r.status).toBe(200);
    expect((await pool.query(`SELECT status FROM alerts WHERE id = $1`, [alertId])).rows[0].status).toBe('confirmee');
    const m = (await pool.query(`SELECT constat_statut, constat_decision, constat_valide_par FROM verification_missions WHERE id = $1`, [id])).rows[0];
    expect(m).toMatchObject({ constat_statut: 'valide', constat_decision: 'confirmer' });
    expect(m.constat_valide_par).toBeTruthy();
    expect((await request(app).post(`/api/missions/${id}/constat`).set(as('wilaya15')).send({ decision: 'confirmer' })).status).toBe(409);
  });
});
