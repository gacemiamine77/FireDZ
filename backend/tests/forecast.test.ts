/**
 * Prévisions météo par station, FWI prévu (J+1…J+3), cartes de danger prévues, sources (saisie, ONM par clé,
 * Open-Meteo simulé), compétence territoriale, et utilisation par le modèle de propagation.
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');
let app: any, pool: any, F: typeof import('../src/risk/forecast'), fwiDay: typeof import('../src/risk/fwi').fwiDay;
const tokens: Record<string, string> = {};
const auth = (w: string) => ({ Authorization: `Bearer ${tokens[w]}` });
const st: Record<string, string> = {};
let today = '';

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  await (await import('../src/database/cli')).reset();
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  F = await import('../src/risk/forecast');
  fwiDay = (await import('../src/risk/fwi')).fwiDay;
  for (const w of ['admin', 'operateur', 'wilaya15']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
  for (const r of (await pool.query(`SELECT id, code FROM weather_stations`)).rows) st[r.code] = r.id;
  today = F.localDay();
  // ancrage connu : FWI OBSERVÉ d'aujourd'hui pour 4 stations, aucun FWI prévu préexistant
  await pool.query(`DELETE FROM fwi_forecast; DELETE FROM weather_forecasts`);
  for (const c of ['DEMO-FIX-15', 'DEMO-FIX-06', 'DEMO-FIX-09', 'DEMO-FIX-23']) {
    await pool.query(
      `INSERT INTO fwi_daily (station_id, day, temp_c, rh_pct, wind_kmh, rain_24h_mm, ffmc, dmc, dc, isi, bui, fwi, startup, is_demo)
       VALUES ($1, $2, 25, 40, 15, 0, 85, 20, 150, 5, 30, 10, false, true)
       ON CONFLICT (station_id, day) DO UPDATE SET ffmc = 85, dmc = 20, dc = 150`, [st[c], today]);
  }
}, 180_000);
afterAll(async () => { await pool?.end(); });

const day = (n: number) => F.addDays(today, n);
const jours = (t0: number) => [1, 2, 3].map((n) => ({ jour: day(n), temperature_c: t0 + n, humidity_pct: 30, wind_speed_kmh: 20, wind_dir_deg: 270, precip_24h_mm: n === 2 ? 4 : 0 }));

describe('FWI prévu à partir de la saisie manuelle', () => {
  it('chaîne J+1…J+3 depuis les codes observés, cartes prévues produites', async () => {
    for (const c of ['DEMO-FIX-06', 'DEMO-FIX-09', 'DEMO-FIX-23']) {
      const r = await request(app).put(`/api/previsions/stations/${st[c]}/jours`).set(auth('operateur')).send({ jours: jours(28) });
      expect(r.status).toBe(200);
      expect(r.body.enregistrees).toBe(3);
    }
    const fx = (await pool.query(`SELECT valid_day::text d, base_day::text b, lead_days, source, ffmc, dmc, dc, fwi FROM fwi_forecast WHERE station_id = $1 ORDER BY valid_day`, [st['DEMO-FIX-06']])).rows;
    expect(fx.map((x: any) => x.lead_days)).toEqual([1, 2, 3]);
    expect(fx.every((x: any) => x.b === today && x.source === 'manuel')).toBe(true);
    // recalcul indépendant de la chaîne
    let prev = { ffmc: 85, dmc: 20, dc: 150 };
    for (const [i, j] of jours(28).entries()) {
      const r = fwiDay({ temp: j.temperature_c, rh: j.humidity_pct, wind: j.wind_speed_kmh, rain: j.precip_24h_mm, month: Number(j.jour.slice(5, 7)) }, prev);
      expect(Number(fx[i].fwi)).toBeCloseTo(r.fwi, 6);
      expect(Number(fx[i].dc)).toBeCloseTo(r.dc, 6);
      prev = { ffmc: r.ffmc, dmc: r.dmc, dc: r.dc };
    }
    // 3 stations seulement → cartes prévues J+1, J+2, J+3
    const maps = (await pool.query(`SELECT lead_days, valid_date::text d, base_date::text b, metadata FROM risk_maps WHERE kind = 'danger_prevu' ORDER BY lead_days`)).rows;
    expect(maps.map((m: any) => m.lead_days)).toEqual([1, 2, 3]);
    expect(maps[0].b).toBe(today);
    expect(maps[0].metadata.prevision).toBe(true);
    expect(maps[0].metadata.titre).toMatch(/PRÉVU/);
    // recalcul sans changement : la carte est conservée (pas de doublon)
    const again = await request(app).post('/api/previsions/calculer').set(auth('operateur'));
    expect(again.status).toBe(200);
    expect(again.body.cartes.every((c: any) => c.inchangee)).toBe(true);
    expect((await pool.query(`SELECT count(*)::int n FROM risk_maps WHERE kind = 'danger_prevu'`)).rows[0].n).toBe(3);
    // la carte observée « danger » n'est pas touchée
    const obs = await request(app).get('/api/risk/maps/latest?kind=danger').set(auth('operateur'));
    expect(obs.body?.kind ?? 'danger').toBe('danger');
  });

  it('une donnée manquante arrête la chaîne : rien n\'est complété', async () => {
    const r = await request(app).put(`/api/previsions/stations/${st['DEMO-FIX-15']}/jours`).set(auth('operateur'))
      .send({ jours: [jours(30)[0], jours(30)[2]] }); // J+2 absent
    expect(r.status).toBe(200);
    const fx = (await pool.query(`SELECT lead_days FROM fwi_forecast WHERE station_id = $1 ORDER BY valid_day`, [st['DEMO-FIX-15']])).rows;
    expect(fx.map((x: any) => x.lead_days)).toEqual([1]);
    const rep = await F.computeFwiForecast();
    expect(rep.incompletes.some((x) => x.station === 'DEMO-FIX-15' && x.jour === day(2))).toBe(true);
  });

  it('saisie refusée hors bornes, hors horizon, et hors de sa wilaya', async () => {
    const bad = await request(app).put(`/api/previsions/stations/${st['DEMO-FIX-15']}/jours`).set(auth('operateur'))
      .send({ jours: [{ ...jours(28)[0], humidity_pct: 140 }] });
    expect(bad.status).toBe(400);
    const far = await request(app).put(`/api/previsions/stations/${st['DEMO-FIX-15']}/jours`).set(auth('operateur'))
      .send({ jours: [{ ...jours(28)[0], jour: day(9) }] });
    expect(far.status).toBe(400);
    // responsable de Tizi Ouzou (15) : voit Béjaïa (6, voisine) mais ne saisit pas pour elle
    const other = await request(app).put(`/api/previsions/stations/${st['DEMO-FIX-06']}/jours`).set(auth('wilaya15')).send({ jours: jours(28) });
    expect(other.status).toBe(403);
    // Annaba (23) : hors territoire → introuvable
    expect((await request(app).get(`/api/previsions/stations/${st['DEMO-FIX-23']}`).set(auth('wilaya15'))).status).toBe(404);
    const own = await request(app).put(`/api/previsions/stations/${st['DEMO-MOB-02']}/jours`).set(auth('wilaya15')).send({ jours: jours(28) });
    expect(own.status).toBe(200);
    const list = await request(app).get('/api/previsions/stations').set(auth('wilaya15'));
    expect(list.status).toBe(200);
    expect(list.body.stations.every((s: any) => [6, 10, 15, 35].includes(s.wilaya_code))).toBe(true);
    const fix15 = list.body.stations.find((s: any) => s.code === 'DEMO-FIX-15');
    expect(fix15.jours.find((j: any) => j.jour === day(2)).manque).toMatch(/manuel/);
  });
});

describe('sources automatiques', () => {
  it('ONM par clé d\'API : pas horaires, pluie sommée sur 24 h ; la saisie manuelle reste prioritaire', async () => {
    const k = await request(app).post('/api/admin/api-keys').set(auth('admin')).send({ nom: 'ONM prévisions', scopes: ['station_forecasts'] });
    expect(k.status).toBe(201);
    const noon = F.noonUtc(day(1)).getTime();
    const prev = [];
    for (let h = -23; h <= 0; h++) {
      prev.push({ station_code: 'DEMO-FIX-26', valid_at: new Date(noon + h * 3600_000).toISOString(), pas_h: 1, temperature_c: 30, humidity_pct: 25, wind_speed_kmh: 30, wind_dir_deg: 200, precip_mm: 0.5 });
    }
    prev.push({ station_code: 'DEMO-FIX-06', valid_at: new Date(noon).toISOString(), pas_h: 1, temperature_c: 10, humidity_pct: 90, wind_speed_kmh: 5, wind_dir_deg: 0, precip_mm: 0 });
    const r = await request(app).post('/api/telemetry/forecasts').set('X-API-Key', k.body.cle)
      .send({ source: 'onm', issued_at: new Date().toISOString(), modele: 'test', previsions: prev });
    expect(r.status).toBe(201);
    expect(r.body.enregistrees).toBe(25);
    const fix26 = await F.forecastNoonInputs(st['DEMO-FIX-26'], day(1), ['manuel', 'onm', 'open_meteo', 'api']);
    expect('ok' in fix26 && fix26.ok.source).toBe('onm');
    expect('ok' in fix26 && fix26.ok.rain).toBeCloseTo(12, 6); // 24 × 0,5 mm
    const fix06 = await F.forecastNoonInputs(st['DEMO-FIX-06'], day(1), ['manuel', 'onm', 'open_meteo', 'api']);
    expect('ok' in fix06 && fix06.ok.source).toBe('manuel'); // l'ONM n'a fourni qu'une heure de pluie, et le manuel passe d'abord
    // une émission plus ancienne ne remplace pas la plus récente
    const old = await request(app).post('/api/telemetry/forecasts').set('X-API-Key', k.body.cle)
      .send({ issued_at: '2020-01-01T00:00:00Z', previsions: [{ ...prev[23], temperature_c: 5 }] });
    expect(old.body.ignorees_plus_anciennes).toBe(1);
  });

  it('Open-Meteo (serveur simulé) : réponse multi-stations enregistrée en pas horaires', async () => {
    let asked = '';
    const srv = http.createServer((req, res) => {
      asked = req.url ?? '';
      const u = new URL(asked, 'http://x');
      const n = u.searchParams.get('latitude')!.split(',').length;
      const time: string[] = [];
      const t0 = Date.parse(`${F.addDays(today, -1)}T00:00:00Z`);
      for (let h = 0; h < 24 * 5; h++) time.push(new Date(t0 + h * 3600_000).toISOString().slice(0, 16));
      const one = { latitude: 0, longitude: 0, hourly: {
        time, temperature_2m: time.map(() => 27), relative_humidity_2m: time.map(() => 35), wind_speed_10m: time.map(() => 18),
        wind_direction_10m: time.map(() => 250), wind_gusts_10m: time.map(() => 30), precipitation: time.map(() => 0) } };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(n === 1 ? one : Array.from({ length: n }, () => one)));
    });
    await new Promise<void>((ok) => srv.listen(0, ok));
    const port = (srv.address() as any).port;
    const set = await request(app).put('/api/previsions/reglages').set(auth('admin')).send({
      priorite_sources: ['manuel', 'onm', 'open_meteo', 'api'], horizon_jours: 3,
      open_meteo: { actif: true, url: `http://127.0.0.1:${port}/v1/forecast`, modele: '', intervalle_h: 6 }, simulation: { rayon_km: 40 },
    });
    expect(set.status).toBe(200);
    const r = await request(app).post('/api/previsions/open-meteo').set(auth('admin'));
    srv.close();
    expect(r.status).toBe(200);
    expect(asked).toMatch(/hourly=temperature_2m%2Crelative_humidity_2m/);
    expect(asked).toMatch(/past_days=1/);
    const n = (await pool.query(`SELECT count(DISTINCT station_id)::int n FROM weather_forecasts WHERE source = 'open_meteo'`)).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(19);
    const fix09 = await F.forecastNoonInputs(st['DEMO-FIX-09'], day(1), ['open_meteo']);
    expect('ok' in fix09 && fix09.ok.rain).toBe(0);
    expect((await request(app).put('/api/previsions/reglages').set(auth('operateur')).send({})).status).toBe(403);
  });
});

describe('modèle de propagation', () => {
  it('le vent prévu horaire de la station la plus proche alimente la simulation, avec sa source', async () => {
    const { buildInputs } = await import('../src/modules/simulations.routes');
    const fire = (await pool.query(`SELECT id FROM fires WHERE code = 'INC-DEMO-0001'`)).rows[0];
    const b = await buildInputs(fire.id, { horizons_min: [60, 180], models: ['rothermel_mtt'], ensemble_members: 1, start_from: 'eclosion',
      start_time: new Date(), backtest: false, weather: {}, moisture: {}, resolution_m: 60, ensemble: {} } as any);
    const w = b.engineInputs.weather;
    expect(w.forecast?.length).toBeGreaterThan(0);
    expect(w.forecast_source).toMatch(/prévision .*station DEMO-/);
    // prévision saisie par l'opérateur : prioritaire, pas de remplacement
    const b2 = await buildInputs(fire.id, { horizons_min: [60], models: ['rothermel_mtt'], ensemble_members: 1, start_from: 'eclosion', backtest: false,
      weather: { forecast: [{ at: new Date(Date.now() + 1800_000).toISOString(), wind_speed_kmh: 50, wind_from_deg: 10 }] }, moisture: {}, resolution_m: 60, ensemble: {} } as any);
    expect(b2.engineInputs.weather.forecast).toHaveLength(1);
    expect(b2.engineInputs.weather.forecast_source).toBe('saisie opérateur');
  });
});
