/**
 * Volet prévention (zones prioritaires, registre des moyens, plans de prépositionnement)
 * et volet suivi des incendies en cours (situation, enjeux menacés par la prévision, engagement des moyens).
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
  for (const w of ['admin', 'operateur', 'wilaya15', 'agent', 'sig']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
}, 120_000);
afterAll(async () => { await pool?.end(); });

describe('prévention : carte de référence et zones prioritaires', () => {
  it('synthèse, classement des communes et cellules en GeoJSON', async () => {
    const r = await request(app).get('/api/prevention/overview?min_class=3&foret=non').set(auth('operateur'));
    expect(r.status).toBe(200);
    expect(r.body.carte.kind).toBe('danger'); // pas de carte de risque dans le jeu de démo : repli explicité
    expect(r.body.carte.raison).toMatch(/danger/);
    expect(r.body.synthese.cellules).toBeGreaterThan(0);
    expect(r.body.communes.length).toBeGreaterThan(0);
    const c0 = r.body.communes[0];
    expect(c0).toHaveProperty('score'); expect(c0).toHaveProperty('non_surveillees'); expect(c0).toHaveProperty('delai_max_min');
    expect(r.body.methode).toMatch(/NON calibrées/);
    const forest = await request(app).get('/api/prevention/overview?min_class=3&foret=oui').set(auth('operateur'));
    expect(forest.body.synthese.cellules).toBeLessThan(r.body.synthese.cellules);
    expect(forest.body.synthese.en_foret_pct).toBe(100);
    const g = await request(app).get('/api/prevention/cells?min_class=3&foret=oui').set(auth('operateur'));
    expect(g.body.features.length).toBe(forest.body.synthese.cellules);
    expect(g.body.features[0].geometry.type).toBe('Polygon');
    expect(g.body.features[0].properties).toHaveProperty('moyen_le_plus_rapide');
  });
  it('statistiques par wilaya (nationales pour un opérateur national, limitées au territoire pour un agent de wilaya)', async () => {
    const r = await request(app).get('/api/prevention/wilayas').set(auth('operateur'));
    expect(r.status).toBe(200);
    expect(r.body.zones.length).toBeGreaterThan(10);
    const a = await request(app).get('/api/prevention/wilayas').set(auth('agent'));
    expect(a.body.zones.map((z: any) => Number(z.id)).sort((x: number, y: number) => x - y)).toEqual([6, 10, 15, 35]);
  });
});

describe('registre des moyens de lutte', () => {
  let id = '';
  it('création réservée aux habilités, code unique', async () => {
    const body = { code: 'TEST-CCF-01', nom: 'CCF test', type: 'ccf', organisme: 'Protection civile', base_lon: 4.05, base_lat: 36.71, effectif: 4 };
    expect((await request(app).post('/api/prevention/units').set(auth('operateur')).send(body)).status).toBe(403);
    const r = await request(app).post('/api/prevention/units').set(auth('wilaya15')).send(body);
    expect(r.status).toBe(201); id = r.body.id;
    expect((await request(app).post('/api/prevention/units').set(auth('admin')).send(body)).status).toBe(409);
    const list = await request(app).get('/api/prevention/units').set(auth('agent'));
    const u = list.body.find((x: any) => x.code === 'TEST-CCF-01');
    expect(u).toMatchObject({ statut: 'disponible', wilaya_code: 15, type_label: expect.stringMatching(/CCF/) });
  });
  it('statut indisponible puis suppression', async () => {
    expect((await request(app).patch(`/api/prevention/units/${id}`).set(auth('admin')).send({ statut: 'indisponible' })).status).toBe(200);
    expect((await pool.query(`SELECT statut FROM intervention_units WHERE id = $1`, [id])).rows[0].statut).toBe('indisponible');
    expect((await request(app).patch(`/api/prevention/units/${id}`).set(auth('admin')).send({ statut: 'engage' })).status).toBe(400); // engagé : seulement via le suivi
    expect((await request(app).delete(`/api/prevention/units/${id}`).set(auth('admin'))).status).toBe(200);
  });
});

describe('plans de prépositionnement', () => {
  let planA = '', planB = '';
  it('proposition calculée : la couverture dans le délai cible augmente, rien n\'est encore déplacé', async () => {
    const before = (await pool.query(`SELECT count(*)::int n FROM intervention_units WHERE statut = 'prepositionne'`)).rows[0].n;
    const r = await request(app).post('/api/prevention/plans').set(auth('operateur')).send({ min_class: 3, foret: 'oui' });
    expect(r.status).toBe(201);
    planA = r.body.id;
    expect(r.body.reference).toMatch(/^PREP-\d{8}-\d{2}$/);
    const s = r.body.summary;
    expect(s.couverture_apres_pct).toBeGreaterThanOrEqual(s.couverture_avant_pct);
    expect(s.moyens_prepositionnes).toBeGreaterThan(0);
    expect(s.avertissements.join(' ')).toMatch(/valider/);
    expect((await pool.query(`SELECT count(*)::int n FROM intervention_units WHERE statut = 'prepositionne'`)).rows[0].n).toBe(before);
    const d = await request(app).get(`/api/prevention/plans/${planA}`).set(auth('operateur'));
    const moves = d.body.items.filter((i: any) => i.action === 'prepositionner');
    expect(moves.length).toBe(s.moyens_prepositionnes);
    for (const m of moves) {
      expect(m.distance_km).toBeLessThanOrEqual(60.5); // déplacement maximal respecté
      expect(m.details.cellules_couvertes).toBeGreaterThan(0);
      expect(m.zone.type).toBe('Polygon');
    }
    // un moyen engagé sur un incendie n'est jamais proposé
    expect(d.body.items.some((i: any) => ['DEMO-CCF-05', 'DEMO-EPI-03'].includes(i.resource_code))).toBe(false);
  });
  it('validation réservée, puis application : les moyens passent « prépositionné » à la position proposée', async () => {
    expect((await request(app).post(`/api/prevention/plans/${planA}/validate`).set(auth('operateur')).send({})).status).toBe(403);
    // plan national : invisible pour un responsable de wilaya (compétence territoriale)
    expect((await request(app).post(`/api/prevention/plans/${planA}/validate`).set(auth('wilaya15')).send({})).status).toBe(404);
    const v = await request(app).post(`/api/prevention/plans/${planA}/validate`).set(auth('admin')).send({ comment: 'OK pour la journée' });
    expect(v.status).toBe(200);
    expect(v.body.moved).toBeGreaterThan(0);
    const rows = (await pool.query(
      `SELECT u.code, u.statut, ST_Distance(u.position_geom::geography, i.target_geom::geography) d FROM deployment_items i JOIN intervention_units u ON u.id::text = i.resource_id
        WHERE i.plan_id = $1 AND i.action = 'prepositionner'`, [planA])).rows;
    for (const r of rows) { expect(r.statut).toBe('prepositionne'); expect(Number(r.d)).toBeLessThan(1); }
    expect((await request(app).post(`/api/prevention/plans/${planA}/validate`).set(auth('admin')).send({})).status).toBe(409);
    const layer = await request(app).get('/api/layers/deployment_zones').set(auth('operateur'));
    expect(layer.body.features.length).toBeGreaterThan(0);
  });
  it('un nouveau plan validé clôt le précédent ; la clôture renvoie les moyens à leur base', async () => {
    planB = (await request(app).post('/api/prevention/plans').set(auth('admin')).send({ min_class: 3, foret: 'oui', delai_cible_min: 30 })).body.id;
    expect((await request(app).post(`/api/prevention/plans/${planB}/reject`).set(auth('admin')).send({})).status).toBe(400); // motif requis
    expect((await request(app).post(`/api/prevention/plans/${planB}/validate`).set(auth('admin')).send({})).status).toBe(200);
    expect((await pool.query(`SELECT status FROM deployment_plans WHERE id = $1`, [planA])).rows[0].status).toBe('clos');
    expect((await request(app).post(`/api/prevention/plans/${planB}/close`).set(auth('admin')).send({})).status).toBe(200);
    const left = (await pool.query(`SELECT count(*)::int n FROM intervention_units WHERE statut = 'prepositionne'`)).rows[0].n;
    expect(left).toBe(0);
    const atBase = (await pool.query(`SELECT bool_and(ST_Equals(position_geom, base_geom)) ok FROM intervention_units WHERE statut = 'disponible'`)).rows[0].ok;
    expect(atBase).toBe(true);
  });
});

describe('suivi des incendies en cours', () => {
  let fireId = '';
  it('liste des incendies actifs avec moyens engagés', async () => {
    // L'agent de Tizi Ouzou ne voit pas l'incendie d'Annaba (hors de son territoire)
    const ag = await request(app).get('/api/suivi/fires').set(auth('agent'));
    expect(ag.body.find((x: any) => x.code === 'INC-DEMO-0001')).toBeUndefined();
    const r = await request(app).get('/api/suivi/fires').set(auth('operateur'));
    const f = r.body.find((x: any) => x.code === 'INC-DEMO-0001');
    expect(f).toBeTruthy();
    expect(f.moyens_engages).toBe(2);
    fireId = f.id;
  });
  it('situation : aléa, enjeux, eau, moyens ; sans simulation la propagation est signalée absente', async () => {
    expect((await request(app).get(`/api/suivi/fires/${fireId}`).set(auth('agent'))).status).toBe(404);
    const r = await request(app).get(`/api/suivi/fires/${fireId}`).set(auth('operateur'));
    expect(r.status).toBe(200);
    expect(r.body.alea.meteo).toBeTruthy();
    expect(r.body.alea.danger.classe).toBeTruthy();
    expect(r.body.alea.vegetation.massif.nom).toMatch(/Edough/);
    expect(r.body.propagation.simulation).toBeNull();
    expect(r.body.propagation.note).toMatch(/Aucune simulation/);
    expect(r.body.moyens.engages.map((u: any) => u.code).sort()).toEqual(['DEMO-CCF-05', 'DEMO-EPI-03']);
    expect(r.body.moyens.disponibles_proches[0].delai_min).toBeLessThanOrEqual(r.body.moyens.disponibles_proches.at(-1).delai_min);
    expect(r.body.perimetre.surface_ha).toBeGreaterThan(0);
  });
  it('un enjeu couvert par le périmètre prévu est « atteint par la prévision » avec son horizon', async () => {
    const f = (await pool.query(`SELECT ST_X(ignition_geom) lon, ST_Y(ignition_geom) lat FROM fires WHERE id = $1`, [fireId])).rows[0];
    const site = (await pool.query(`INSERT INTO sensitive_sites (nom, categorie, geom, is_demo) VALUES ('Hameau test', 'habitations', ST_SetSRID(ST_MakePoint($1, $2), 4326), true) RETURNING id`,
      [f.lon + 0.03, f.lat + 0.01])).rows[0].id;
    const sim = (await pool.query(
      `INSERT INTO simulations (fire_id, model_id, status, start_time, horizons_min, params, inputs_summary, assumptions)
       VALUES ($1, 'test', 'terminee', now(), '{60,180}', '{}', '{}', '[]') RETURNING id`, [fireId])).rows[0].id;
    await pool.query(`INSERT INTO simulated_perimeters (simulation_id, horizon_min, valid_at, kind, geom)
                      VALUES ($1, 60, now() + interval '1 hour', 'prevu', ST_Multi(ST_Buffer(ST_SetSRID(ST_MakePoint($2,$3),4326)::geography, 800)::geometry)),
                             ($1, 180, now() + interval '3 hours', 'prevu', ST_Multi(ST_Buffer(ST_SetSRID(ST_MakePoint($2,$3),4326)::geography, 4000)::geometry))`, [sim, f.lon, f.lat]);
    const r = await request(app).get(`/api/suivi/fires/${fireId}`).set(auth('operateur'));
    const e = r.body.enjeux.liste.find((x: any) => x.id === site);
    expect(e.niveau_label).toBe('atteint par la prévision');
    expect(e.delai_min).toBe(180);
    expect(r.body.propagation.note).toMatch(/PRÉVISIONS/);
    expect(r.body.propagation.horizons.map((h: any) => h.horizon_min)).toEqual([60, 180]);
    const geo = await request(app).get(`/api/suivi/fires/${fireId}/geo`).set(auth('operateur'));
    expect(geo.body.features.filter((x: any) => x.properties.kind === 'prevision').length).toBe(2);
    const list = await request(app).get('/api/suivi/fires').set(auth('operateur'));
    expect(list.body.find((x: any) => x.id === fireId).enjeux_menaces).toBeGreaterThanOrEqual(1);
  });
  it('engagement puis désengagement d\'un moyen ; double engagement refusé', async () => {
    const s = await request(app).get(`/api/suivi/fires/${fireId}`).set(auth('operateur'));
    const unit = s.body.moyens.disponibles_proches[0];
    expect((await request(app).post(`/api/suivi/fires/${fireId}/engagements`).set(auth('agent')).send({ unit_id: unit.id })).status).toBe(404);
    const e = await request(app).post(`/api/suivi/fires/${fireId}/engagements`).set(auth('operateur')).send({ unit_id: unit.id, mission: 'Protection du hameau' });
    expect(e.status).toBe(201);
    expect((await request(app).post(`/api/suivi/fires/${fireId}/engagements`).set(auth('operateur')).send({ unit_id: unit.id })).status).toBe(409);
    expect((await request(app).delete(`/api/prevention/units/${unit.id}`).set(auth('admin'))).status).toBe(409);
    const s2 = await request(app).get(`/api/suivi/fires/${fireId}`).set(auth('operateur'));
    const eng = s2.body.moyens.engages.find((u: any) => u.code === unit.code);
    expect(eng.mission).toBe('Protection du hameau');
    expect((await request(app).post(`/api/suivi/engagements/${eng.engagement_id}/release`).set(auth('operateur')).send({})).status).toBe(200);
    const u = (await pool.query(`SELECT statut, fire_id, ST_Equals(position_geom, base_geom) a_la_base FROM intervention_units WHERE id = $1`, [unit.id])).rows[0];
    expect(u).toEqual({ statut: 'disponible', fire_id: null, a_la_base: true });
  });
});
