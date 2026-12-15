/**
 * Propagation et temps réel : série de vent (mesures puis prévisions), relance sur changement de vent mesuré
 * ou nouveau périmètre, journal des décisions.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');
let app: any, pool: any, P: typeof import('../src/services/propagationAuto');
const tokens: Record<string, string> = {};
const auth = (w: string) => ({ Authorization: `Bearer ${tokens[w]}` });
let fire: any, refStation = '', refStationId = '';
const S = { relance_evenement: true, ecart_direction_deg: 45, ecart_vitesse_kmh: 15, vent_calme_kmh: 5, delai_min_minutes: 10, rayon_station_km: 50, recalage_automatique: true };

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  await (await import('../src/database/cli')).reset();
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  P = await import('../src/services/propagationAuto');
  for (const w of ['admin', 'operateur']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
  fire = (await pool.query(`SELECT id, code, ST_X(ignition_geom) lon, ST_Y(ignition_geom) lat FROM fires WHERE code = 'INC-DEMO-0001'`)).rows[0];
}, 180_000);
afterAll(async () => { await P?.settlePropagation(); await pool?.end(); });

describe('règles de décision', () => {
  it('écart angulaire, vent supposé à un instant, seuils', () => {
    expect(P.angleDiff(350, 10)).toBe(20);
    expect(P.angleDiff(90, 270)).toBe(180);
    const vent = { initial: { at: '2026-07-01T10:00:00Z', kmh: 10, from: 270 }, serie: [
      { at: '2026-07-01T11:00:00Z', kmh: 20, from: 300, origine: 'prevision' }, { at: '2026-07-01T12:00:00Z', kmh: 30, from: 320, origine: 'prevision' }] };
    expect(P.expectedWind(vent, new Date('2026-07-01T10:30:00Z'))).toMatchObject({ kmh: 10, from: 270, origine: 'état initial' });
    expect(P.expectedWind(vent, new Date('2026-07-01T11:40:00Z'))).toMatchObject({ kmh: 20, from: 300, origine: 'prévision' });
    expect(P.windShiftDecision({ kmh: 20, from: 300 }, { kmh: 25, from: 320 }, S).relancer).toBe(false);
    expect(P.windShiftDecision({ kmh: 20, from: 300 }, { kmh: 22, from: 30 }, S)).toMatchObject({ relancer: true });
    expect(P.windShiftDecision({ kmh: 20, from: 300 }, { kmh: 40, from: 300 }, S).raison).toMatch(/vitesse 20 → 40/);
    // vent calme : la direction ne compte pas
    expect(P.windShiftDecision({ kmh: 3, from: 0 }, { kmh: 4, from: 180 }, S).relancer).toBe(false);
  });
});

describe('vent utilisé par la simulation', () => {
  it('mesures de la station de référence depuis le départ, puis prévisions au-delà de la dernière mesure', async () => {
    const { buildInputs } = await import('../src/modules/simulations.routes');
    const req = { horizons_min: [60, 180], models: ['rothermel_mtt'], ensemble_members: 1, start_from: 'dernier_perimetre', backtest: false,
      weather: {}, moisture: {}, resolution_m: 60, ensemble: {} } as any;
    const b0 = await buildInputs(fire.id, req);
    refStation = b0.summary.vent.station_ref;
    expect(refStation).toMatch(/^DEMO-/);
    refStationId = (await pool.query(`SELECT id FROM weather_stations WHERE code = $1`, [refStation])).rows[0].id;
    // départ = dernier périmètre ; on ajoute deux mesures après le départ
    const start = new Date(b0.engineInputs.start_time);
    for (const [m, kmh, dir] of [[20, 33, 120], [40, 35, 125]] as const) {
      const at = new Date(Math.min(Date.now() - 60_000, start.getTime() + m * 60_000));
      await pool.query(`INSERT INTO weather_observations (station_id, observed_at, temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg, source, is_demo)
                        VALUES ($1,$2,30,30,$3,$4,'test',true) ON CONFLICT (station_id, observed_at) DO UPDATE SET wind_speed_kmh = $3, wind_dir_deg = $4`, [refStationId, at, kmh, dir]);
    }
    const b = await buildInputs(fire.id, req);
    const serie = b.summary.vent.serie;
    const obs = serie.filter((p: any) => p.origine === 'observation');
    const prev = serie.filter((p: any) => p.origine === 'prevision');
    expect(obs.length).toBeGreaterThanOrEqual(2);
    expect(obs.some((p: any) => p.kmh === 35 && p.from === 125)).toBe(true);
    const lastObs = Math.max(...obs.map((p: any) => Date.parse(p.at)));
    expect(prev.every((p: any) => Date.parse(p.at) > lastObs)).toBe(true);
    expect(b.engineInputs.weather.forecast_source).toMatch(/vent MESURÉ à la station/);
  });
});

describe('relance sur événement', () => {
  const fakeSim = async (minutesAgo: number, kmh: number, from: number) => {
    await pool.query(`DELETE FROM simulations WHERE fire_id = $1`, [fire.id]);
    await pool.query(
      `INSERT INTO simulations (fire_id, model_id, status, start_time, horizons_min, params, inputs_summary, assumptions, trigger, created_at, is_demo)
       VALUES ($1, 'rothermel_mtt', 'terminee', now() - interval '2 hours', '{60}', '{}', $2, '[]', 'automatique', now() - make_interval(mins => $3), true)`,
      [fire.id, { vent: { station_ref: refStation, initial: { at: new Date(Date.now() - 7200_000).toISOString(), kmh, from }, serie: [] } }, minutesAgo]);
  };
  const events = async () => (await pool.query(`SELECT kind, decision, detail FROM propagation_events WHERE fire_id = $1 ORDER BY id`, [fire.id])).rows;

  it('un vent mesuré nettement différent déclenche une relance (journalisée avec la raison)', async () => {
    await pool.query(`DELETE FROM propagation_events`);
    await fakeSim(30, 10, 270);
    const r = await request(app).post(`/api/resources/stations/${refStationId}/observations`).set(auth('operateur'))
      .send({ observed_at: new Date().toISOString(), temperature_c: 31, humidity_pct: 25, wind_speed_kmh: 38, wind_dir_deg: 90 });
    expect(r.status).toBe(201);
    await P.settlePropagation();
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0].kind).toBe('vent');
    // dans l'environnement de test le moteur Python est arrêté : la décision le dit, sans rien inventer
    expect(['relance', 'moteur_indisponible', 'echec']).toContain(ev[0].decision);
    expect(ev[0].detail.raison).toMatch(/vitesse 10 → 38 km\/h/);
    expect(ev[0].detail.raison).toMatch(/direction 270° → 90°/);
    expect(ev[0].detail.suppose.origine).toBe('état initial');
  });

  it('un écart sous les seuils ne relance rien ; une simulation trop récente non plus', async () => {
    await pool.query(`DELETE FROM propagation_events`);
    await fakeSim(30, 30, 100);
    await request(app).post(`/api/resources/stations/${refStationId}/observations`).set(auth('operateur'))
      .send({ observed_at: new Date(Date.now() - 30_000).toISOString(), temperature_c: 31, humidity_pct: 25, wind_speed_kmh: 36, wind_dir_deg: 110 });
    await P.settlePropagation();
    expect(await events()).toHaveLength(0);
    await fakeSim(3, 10, 270);
    await request(app).post(`/api/resources/stations/${refStationId}/observations`).set(auth('operateur'))
      .send({ observed_at: new Date(Date.now() - 20_000).toISOString(), temperature_c: 31, humidity_pct: 25, wind_speed_kmh: 45, wind_dir_deg: 90 });
    await P.settlePropagation();
    const ev = await events();
    expect(ev.map((e: any) => e.decision)).toEqual(['trop_recent']);
  });

  it('une station qui n\'est pas la référence du feu est ignorée', async () => {
    await pool.query(`DELETE FROM propagation_events`);
    await fakeSim(30, 10, 270);
    const other = (await pool.query(
      `SELECT s.id FROM weather_stations s, fires f WHERE f.id = $1 AND s.code <> $2 AND ST_DWithin(s.geom::geography, f.ignition_geom::geography, 50000) LIMIT 1`, [fire.id, refStation])).rows[0];
    if (other) {
      await request(app).post(`/api/resources/stations/${other.id}/observations`).set(auth('operateur'))
        .send({ observed_at: new Date(Date.now() - 10_000).toISOString(), temperature_c: 31, humidity_pct: 25, wind_speed_kmh: 60, wind_dir_deg: 90 });
      await P.settlePropagation();
      expect(await events()).toHaveLength(0);
    }
  });

  it('un nouveau périmètre observé déclenche une relance ; le journal est consultable', async () => {
    await pool.query(`DELETE FROM propagation_events`);
    await fakeSim(30, 10, 270);
    const lon = fire.lon - 0.005, lat = fire.lat - 0.005;
    const r = await request(app).post(`/api/fires/${fire.id}/perimeters`).set(auth('operateur')).send({
      observed_at: new Date().toISOString(), source: 'drone',
      geometry: { type: 'Polygon', coordinates: [[[lon, lat], [lon + 0.01, lat], [lon + 0.01, lat + 0.01], [lon, lat + 0.01], [lon, lat]]] },
    });
    expect(r.status).toBe(201);
    await P.settlePropagation();
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0].kind).toBe('perimetre');
    expect(ev[0].detail.raison).toMatch(/nouveau périmètre observé \(drone\)/);
    const j = await request(app).get(`/api/simulations/fires/${fire.id}/evenements`).set(auth('operateur'));
    expect(j.status).toBe(200);
    expect(j.body.evenements).toHaveLength(1);
    expect(j.body.reglages.ecart_direction_deg).toBe(45);
    expect((await request(app).put('/api/simulations/reglages-auto').set(auth('operateur')).send(S)).status).toBe(403);
    expect((await request(app).put('/api/simulations/reglages-auto').set(auth('admin')).send({ ...S, relance_evenement: false })).status).toBe(200);
    // désactivé : plus aucun examen
    await pool.query(`DELETE FROM propagation_events`);
    await request(app).post(`/api/resources/stations/${refStationId}/observations`).set(auth('operateur'))
      .send({ observed_at: new Date(Date.now() - 5_000).toISOString(), temperature_c: 31, humidity_pct: 25, wind_speed_kmh: 70, wind_dir_deg: 0 });
    await P.settlePropagation();
    expect(await events()).toHaveLength(0);
  });
});
