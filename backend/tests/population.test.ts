/**
 * Information de la population : bulletins de danger (validation obligatoire), ordres de mise en sécurité
 * (contrôles, double validation, diffusion ciblée), API publique de l'application citoyenne.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import { bestRoute, navigationUrl, nearestPoint, pointInZone, distanceToZoneM, zoneDangerLevel, cardinal } from '@fdz/shared';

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
  for (const w of ['admin', 'operateur', 'wilaya15', 'sig', 'agent']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
  // Téléphones citoyens abonnés (aucune position) : un suit Tizi Ouzou et Béjaïa, l'autre Oran, le troisième tout
  for (const [t, w] of [['ExponentPushToken[aaaaaaaaaa]', [15, 6]], ['ExponentPushToken[bbbbbbbbbb]', [31]], ['ExponentPushToken[cccccccccc]', undefined]] as const)
    await request(app).post('/api/mobile/push-tokens').send({ token: t, platform: 'android', profile: 'citizen', wilaya_codes: w, lang: 'fr' }).expect(200);
});
afterAll(async () => { await pool?.end(); });

const ZONE = { type: 'Polygon', coordinates: [[[4.40, 36.70], [4.48, 36.70], [4.48, 36.76], [4.40, 36.76], [4.40, 36.70]]] };

describe('calculs faits sur le téléphone (bibliothèque partagée)', () => {
  it('appartenance à la zone, distance au bord, itinéraire et point le plus proches, lien de navigation', () => {
    expect(pointInZone({ lon: 4.44, lat: 36.73 }, ZONE)).toBe(true);
    expect(pointInZone({ lon: 4.50, lat: 36.73 }, ZONE)).toBe(false);
    const holed = { type: 'Polygon', coordinates: [ZONE.coordinates[0], [[4.43, 36.72], [4.45, 36.72], [4.45, 36.74], [4.43, 36.74], [4.43, 36.72]]] };
    expect(pointInZone({ lon: 4.44, lat: 36.73 }, holed)).toBe(false);
    expect(distanceToZoneM({ lon: 4.50, lat: 36.73 }, ZONE)).toBeCloseTo(0.02 * 111320 * Math.cos(36.73 * Math.PI / 180), -1);
    const routes = [{ id: 1, nom: 'Nord', coordinates: [[4.44, 36.755], [4.44, 36.80]] }, { id: 2, nom: 'Sud', coordinates: [[4.44, 36.705], [4.44, 36.65]] }];
    expect(bestRoute({ lon: 4.44, lat: 36.71 }, routes)!.route.nom).toBe('Sud');
    const np = nearestPoint({ lon: 4.44, lat: 36.71 }, [{ id: 1, nom: 'A', lon: 4.44, lat: 36.80 }, { id: 2, nom: 'B', lon: 4.44, lat: 36.65 }])!;
    expect(np.point.nom).toBe('B');
    expect(cardinal(np.bearing)).toBe('sud');
    expect(cardinal(np.bearing, 'ar')).toBe('الجنوب');
    const u = new URL(navigationUrl({ lon: 4.44, lat: 36.71 }, routes[1].coordinates));
    expect(u.searchParams.get('destination')).toBe('36.650000,4.440000');
    expect(u.searchParams.get('waypoints')).toBe('36.705000,4.440000');
  });

  it('niveau d\'une zone au 90ᵉ centile', () => {
    const breaks = [5.2, 11.2, 21.3, 38.0];
    expect(zoneDangerLevel([1, 2, 3, 4, 5, 6, 7, 8, 9, 40], breaks)!.level).toBe(1); // p90 = 9 → Faible
    expect(zoneDangerLevel(Array(10).fill(25), breaks)!.level).toBe(3);
    expect(zoneDangerLevel([50, 60], breaks)!.level).toBe(4);
    expect(zoneDangerLevel([], breaks)).toBeNull();
  });
});

describe('bulletins de danger par wilaya', () => {
  let id: number;
  it('préparé automatiquement, invisible du public tant qu\'il n\'est pas validé', async () => {
    await request(app).post('/api/risk/fwi/compute').set(auth('sig')).send({ days: 2 }).expect(200);
    await request(app).post('/api/risk/danger/generate').set(auth('sig')).send({}).expect(201);
    const g = await request(app).post('/api/population/bulletins/generate').set(auth('operateur')).send({});
    expect(g.status).toBe(201);
    id = g.body.id;
    const b = (await request(app).get('/api/population/bulletins').set(auth('operateur'))).body[0];
    expect(b.status).toBe('attente_validation');
    expect(b.methode).toMatch(/pas une prévision/);
    const evaluated = b.niveaux.filter((z: any) => z.niveau !== null);
    expect(evaluated.length).toBeGreaterThan(30);
    expect(b.niveaux.find((z: any) => z.code === 15).cellules).toBeGreaterThan(20);
    expect((await request(app).get('/api/public/danger')).body.bulletin).toBeNull();
    expect((await request(app).post(`/api/population/bulletins/${id}/approve`).set(auth('operateur'))).status).toBe(403); // pas notices.approve
  });

  it('validé : messages par wilaya au niveau ≥ seuil, ciblage des téléphones abonnés', async () => {
    // niveaux forcés pour le test (Tizi Ouzou très élevé, Oran faible)
    await pool.query(`UPDATE risk_bulletins SET niveaux = (SELECT jsonb_agg(CASE WHEN (z->>'code')::int = 15 THEN z || '{"niveau":4}' WHEN (z->>'code')::int = 31 THEN z || '{"niveau":1}' ELSE z || '{"niveau":0}' END) FROM jsonb_array_elements(niveaux) z) WHERE id = $1`, [id]);
    const r = await request(app).post(`/api/population/bulletins/${id}/approve`).set(auth('admin'));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.delivery.messages).toBe(1);
    expect(r.body.delivery.destinataires).toBe(2); // abonné Tizi Ouzou + abonné « tout » ; pas l'abonné d'Oran
    expect(r.body.delivery.push).toBe('non_configure'); // aucun envoi simulé sans EXPO_PUSH_ENABLED
    const pub = (await request(app).get('/api/public/danger?wilayas=15,31')).body;
    expect(pub.niveaux.map((z: any) => [z.code, z.libelle_fr])).toEqual([[15, 'Très élevé'], [31, 'Faible']]);
    expect(pub.niveaux[0].libelle_ar).toBe('مرتفع جدا');
    const notices = (await request(app).get('/api/public/notices?wilaya=15')).body;
    expect(notices.some((n: any) => /Danger d'incendie très élevé – Tizi Ouzou/.test(n.title))).toBe(true);
    const guidance = (await request(app).get('/api/public/guidance')).body;
    expect(guidance.niveaux).toHaveLength(5);
    expect(guidance.instructions.evacuer.ar.length).toBeGreaterThan(0);
  });
});

describe('ordres de mise en sécurité', () => {
  let apIn: number, apOut: number, orderId: number;

  it('points de rassemblement', async () => {
    apIn = (await request(app).post('/api/population/assembly-points').set(auth('operateur')).send({ nom: 'Place dans la zone', lon: 4.44, lat: 36.73 })).body.id;
    apOut = (await request(app).post('/api/population/assembly-points').set(auth('operateur')).send({ nom: 'Stade hors zone', nom_ar: 'الملعب', lon: 4.44, lat: 36.80, capacite: 2000, type: 'centre_accueil' })).body.id;
    expect(apOut).toBeGreaterThan(0);
    expect((await request(app).post('/api/population/assembly-points').set(auth('agent')).send({ nom: 'x', lon: 4, lat: 36 })).status).toBe(403);
  });

  it('contrôles bloquants : point de rassemblement dans la zone, itinéraire qui finit dans la zone', async () => {
    const r = await request(app).post('/api/population/orders').set(auth('operateur')).send({
      instruction: 'evacuer', zone: ZONE, assembly_point_ids: [apIn],
      routes: [{ nom: 'Mauvais itinéraire', geometry: { type: 'LineString', coordinates: [[4.42, 36.72], [4.45, 36.74]] } }],
    });
    expect(r.status).toBe(201);
    expect(r.body.title).toBe('Préparez-vous à évacuer'.replace('Préparez-vous à évacuer', 'ÉVACUEZ MAINTENANT'));
    expect(r.body.wilaya_codes).toEqual([15]);
    expect(r.body.communes.length).toBeGreaterThan(0);
    const codes = r.body.checks.filter((c: any) => c.gravite === 'bloquant').map((c: any) => c.code).sort();
    expect(codes).toEqual(['itineraire_finit_dans_zone', 'point_dans_zone']);
    const s = await request(app).post(`/api/population/orders/${r.body.id}/submit`).set(auth('operateur'));
    expect(s.status).toBe(422);
    orderId = r.body.id;
  });

  it('itinéraire qui traverse le périmètre observé d\'un feu en cours : bloquant', async () => {
    const fire = (await pool.query(`INSERT INTO fires (code, status, ignition_geom, first_detected_at, wilaya_code) VALUES ('TEST-F1','actif',ST_SetSRID(ST_MakePoint(4.47,36.775),4326),now(),15) RETURNING id`)).rows[0];
    await pool.query(`INSERT INTO fire_perimeters (fire_id, observed_at, source, geom) VALUES ($1, now(), 'gps_terrain', ST_Multi(ST_Buffer(ST_SetSRID(ST_MakePoint(4.47,36.775),4326)::geography, 600)::geometry))`, [fire.id]);
    const put = await request(app).put(`/api/population/orders/${orderId}`).set(auth('operateur')).send({
      instruction: 'evacuer', zone: ZONE, fire_id: undefined, assembly_point_ids: [apOut],
      routes: [{ nom: 'RN vers le stade par l\'est', geometry: { type: 'LineString', coordinates: [[4.46, 36.75], [4.47, 36.775], [4.44, 36.80]] }, assembly_point_id: apOut }],
    });
    expect(put.status).toBe(200);
    expect(put.body.checks.find((c: any) => c.code === 'itineraire_traverse_feu')?.gravite).toBe('bloquant');
    await pool.query(`UPDATE fires SET status = 'eteint' WHERE code = 'TEST-F1'`);
  });

  it('ordre correct : soumission, double validation, diffusion ciblée, visible dans l\'application', async () => {
    const put = await request(app).put(`/api/population/orders/${orderId}`).set(auth('operateur')).send({
      instruction: 'evacuer', zone: ZONE, assembly_point_ids: [apOut],
      routes: [{ nom: 'Route du stade (nord)', nom_ar: 'طريق الملعب', consignes: 'Rouler au pas, feux allumés', geometry: { type: 'LineString', coordinates: [[4.44, 36.755], [4.44, 36.78], [4.44, 36.80]] }, assembly_point_id: apOut }],
    });
    expect(put.body.checks.filter((c: any) => c.gravite === 'bloquant')).toEqual([]);
    // pas encore publié
    expect((await request(app).get('/api/public/safety?wilayas=15')).body.ordres).toEqual([]);
    expect((await request(app).post(`/api/population/orders/${orderId}/submit`).set(auth('operateur'))).status).toBe(200);
    expect((await request(app).post(`/api/population/orders/${orderId}/approve`).set(auth('operateur'))).status).toBe(403); // pas notices.approve
    const ap = await request(app).post(`/api/population/orders/${orderId}/approve`).set(auth('wilaya15'));
    expect(ap.status).toBe(200);
    expect(ap.body.delivery.push_destinataires).toBe(2); // abonné 15 + abonné « tout »
    const pub = (await request(app).get('/api/public/safety?wilayas=15')).body.ordres;
    expect(pub).toHaveLength(1);
    expect(pub[0]).toMatchObject({ instruction: 'evacuer', status: 'publiee' });
    expect(pub[0].routes[0].coordinates).toHaveLength(3);
    expect(pub[0].points[0].nom).toBe('Stade hors zone');
    expect((await request(app).get('/api/public/safety?wilayas=31')).body.ordres).toEqual([]);
    // le téléphone détermine seul s'il est concerné
    expect(pointInZone({ lon: 4.45, lat: 36.72 }, pub[0].zone)).toBe(true);
    const notices = (await request(app).get('/api/public/notices?wilaya=15')).body;
    expect(notices[0].level).toBe('consigne_officielle');
  });

  it('le rédacteur ne peut pas valider son propre ordre', async () => {
    const r = await request(app).post('/api/population/orders').set(auth('wilaya15')).send({ instruction: 'se_preparer', zone: ZONE });
    await request(app).post(`/api/population/orders/${r.body.id}/submit`).set(auth('wilaya15')).expect(200);
    const a = await request(app).post(`/api/population/orders/${r.body.id}/approve`).set(auth('wilaya15'));
    expect(a.status).toBe(403);
    expect(a.body.error).toMatch(/Double validation/);
  });

  it('proposition de zone depuis une alerte', async () => {
    const alert = (await pool.query(`SELECT id FROM alerts LIMIT 1`)).rows[0];
    const z = await request(app).post('/api/population/orders/propose-zone').set(auth('operateur')).send({ alert_id: alert.id, buffer_m: 2000 });
    expect(z.status).toBe(200);
    expect(z.body.zone.type).toBe('MultiPolygon');
    expect(z.body.avertissement).toMatch(/PROPOSÉE/);
  });

  it('levée : fin d\'alerte diffusée, ordre affiché comme levé pendant 24 h', async () => {
    const r = await request(app).post(`/api/population/orders/${orderId}/lift`).set(auth('admin'));
    expect(r.status).toBe(200);
    const pub = (await request(app).get('/api/public/safety?wilayas=15')).body.ordres;
    expect(pub.find((o: any) => o.id === orderId).status).toBe('levee');
    const notices = (await request(app).get('/api/public/notices?wilaya=15')).body;
    expect(notices.some((n: any) => /Fin d'alerte/.test(n.title))).toBe(true);
    expect(notices.some((n: any) => /ÉVACUEZ/.test(n.title))).toBe(false);
  });

  it('localisation ponctuelle (commune) sans conservation', async () => {
    const r = await request(app).post('/api/public/locate').send({ lon: 4.30, lat: 36.75 });
    expect(r.body.wilaya_code).toBe(15);
    expect(r.body.commune).toBeTruthy();
    expect(r.headers['cache-control']).toBe('no-store');
  });
});
