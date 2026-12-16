/**
 * Observations SYNOP : décodage (exemple du format OMM), pluie 24 h sans double compte, FWI à partir des messages,
 * import de bulletin, récupération automatique auprès d'un serveur LOCAL qui imite le format Ogimet.
 * Les messages de 60520 sont CONSTRUITS pour le test (format réel, valeurs inventées).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import pg from 'pg';
import { decodeSynop, parseBulletin, parseOgimet, rhFrom } from '../src/integrations/synop';

describe('décodage SYNOP', () => {
  it('exemple de référence (format OMM FM 12)', () => {
    const d = decodeSynop('AAXX 01124 72503 12566 63015 10106 20050 30003 40016 53048 60071 91151 333 10178 20106 70079 91021=')!;
    expect(d).toMatchObject({ station: '72503', jour_mois: 1, heure: 12, vent_unite: 'kt', temperature_c: 10.6, point_rosee_c: 5, wind_dir_deg: 300, pluie_24h_mm: 7.9, ir: 1 });
    expect(d.wind_speed_kmh).toBeCloseTo(15 * 1.852, 1);
    expect(d.humidity_pct).toBe(rhFrom(10.6, 5));
    expect(d.precipitations).toEqual([{ mm: 7, heures: 6, section: 1 }]);
  });
  it('m/s, températures négatives, humidité 29UUU, vent ≥ 99, calme, traces, rafale, NIL', () => {
    const a = decodeSynop('AAXX 16061 60520 32970 /2799 00105 11023 29085 333 91122=')!;
    expect(a).toMatchObject({ vent_unite: 'm/s', temperature_c: -2.3, humidity_pct: 85, wind_dir_deg: 270 });
    expect(a.wind_speed_kmh).toBeCloseTo(105 * 3.6, 1);
    expect(a.gust_kmh).toBeCloseTo(22 * 3.6, 1);
    expect(a.precipitations).toEqual([{ mm: 0, heures: null, section: 1, zero_omis: true }]); // iR = 3 : aucune précipitation
    expect(decodeSynop('AAXX 16061 60520 32970 00000 10150=')!).toMatchObject({ wind_dir_deg: null, wind_speed_kmh: 0 });
    expect(decodeSynop('AAXX 16061 60520 12970 81204 10150 69901=')!.precipitations[0]).toEqual({ mm: 0, heures: 6, section: 1 }); // 990 = traces
    expect(decodeSynop('AAXX 16061 60520 12970 81204 10150 69951=')!.precipitations[0].mm).toBeCloseTo(0.5);
    expect(decodeSynop('AAXX 16061 60520 NIL=')).toBeNull();
    // section 3 : rayonnement après 55SSS non confondu avec la pluie ; 6RRRtR de section 3 lu
    const c = decodeSynop('AAXX 16061 60520 02970 81204 10150 333 55300 01234 21456 60122 70125=')!;
    expect(c.precipitations).toEqual([{ mm: 12, heures: 12, section: 3 }]);
    expect(c.pluie_24h_mm).toBe(12.5);
  });
  it('lignes Ogimet et bulletin à en-tête commun', () => {
    const o = parseOgimet('60520,2026,12,16,12,00,AAXX 16121 60520 12970 81204 10150 20050=\n# commentaire\n');
    expect(o).toEqual([{ station: '60520', at: new Date('2026-12-16T12:00:00Z'), raw: 'AAXX 16121 60520 12970 81204 10150 20050=' }]);
    const b = parseBulletin('SMAL01 DAAA 161200\nAAXX 16121\n60520 12970 81204 10150 20050=\n60531 12970 82508\n 10180 20060=\n', 2026, 12);
    expect(b.map((x) => [x.station, x.at.toISOString()])).toEqual([['60520', '2026-12-16T12:00:00.000Z'], ['60531', '2026-12-16T12:00:00.000Z']]);
  });
});

const url = process.env.DATABASE_URL!;
let app: any, pool: any, token = '', sid = '';
const auth = () => ({ Authorization: `Bearer ${token}` });

// 15 → 18 novembre 2026, station 60520 (vent en m/s mesuré : iw = 1)
const BULLETIN = `
AAXX 15061
60520 11470 72304 10052 20031 60041=
AAXX 15121
60520 11470 72306 10182 20041 60021=
AAXX 15181
60520 31470 72304 10120 20061=
AAXX 16001
60520 11470 72302 10070 20050 60011=
AAXX 16061
60520 11470 72302 10050 20040 60031=
AAXX 16121
60520 31470 72708 10210 20020=
AAXX 17061
60520 21470 72302 10060 20050 333 70085=
AAXX 17121
60520 31470 72306 10195 20030=
AAXX 18061
60520 41470 72302 10040 20030=
AAXX 18121
60520 31470 72306 10190 20020=
`;

describe('observations SYNOP de la station 60520', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
    await admin.connect();
    const name = url.split('/').pop()!.split('?')[0];
    if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    await (await import('../src/database/cli')).reset();
    app = (await import('../src/app')).createApp();
    pool = (await import('../src/database/pool')).pool;
    token = (await request(app).post('/api/auth/login').send({ email: 'admin@demo.dz', password: 'Demo!2026' })).body.token;
    const r = await request(app).post('/api/resources/stations').set(auth()).send({
      code: 'SBA-ONM', nom: 'Sidi Bel Abbès', organisme: 'ONM', type: 'onm_fixe', lat: 35.2, lon: -0.61667, altitude_m: 476, wmo_id: '60520', acquisition_mode: 'service_web' });
    expect(r.status).toBe(201);
    sid = r.body.id;
  }, 120_000);
  afterAll(async () => { await pool?.end(); });

  it('import du bulletin : observations, messages bruts, pluie 24 h à 06 UTC', async () => {
    const r = await request(app).post('/api/synop/import').set(auth()).send({ texte: BULLETIN, annee: 2026, mois: 11 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ messages: 10, nouvelles: 10, deja_recues: 0 });
    const obs = (await pool.query(`SELECT observed_at, temperature_c::float t, humidity_pct::float h, wind_speed_kmh::float v, wind_dir_deg::float d, precip_mm::float p, source
                                    FROM weather_observations WHERE station_id = $1 ORDER BY observed_at`, [sid])).rows;
    const at = (iso: string) => obs.find((o: any) => o.observed_at.toISOString() === iso);
    expect(at('2026-11-16T12:00:00.000Z')).toMatchObject({ t: 21, d: 270, source: 'synop_import' });
    expect(at('2026-11-16T12:00:00.000Z').v).toBeCloseTo(8 * 3.6, 1);
    expect(at('2026-11-16T12:00:00.000Z').h).toBe(rhFrom(21, 2));
    // 16 : chaîne 06 h (3) + 00 h (1) + 18 h « sans pluie » + 12 h (2) = 6 mm ; 17 : groupe 24 h = 8,5 mm ; 18 : inconnue
    expect(at('2026-11-16T06:00:00.000Z').p).toBe(6);
    expect(at('2026-11-17T06:00:00.000Z').p).toBe(8.5);
    expect(at('2026-11-18T06:00:00.000Z').p).toBeNull();
    expect(r.body.pluie_inconnue.join(' ')).toMatch(/2026-11-18/);
    // aucune autre observation SYNOP ne porte de pluie : pas de double compte possible
    expect(obs.filter((o: any) => o.p != null).length).toBe(2);
    expect((await pool.query(`SELECT count(*)::int n FROM synop_reports WHERE station_id = $1`, [sid])).rows[0].n).toBe(10);
  });

  it('réimport : rien en double', async () => {
    const r = await request(app).post('/api/synop/import').set(auth()).send({ texte: BULLETIN, annee: 2026, mois: 11 });
    expect(r.body).toMatchObject({ nouvelles: 0, deja_recues: 10 });
  });

  it('le FWI du 16 novembre utilise le message de 12 UTC et la pluie 06 → 06 UTC', async () => {
    const { computeFwiForDay } = await import('../src/risk/maps');
    await computeFwiForDay('2026-11-15');
    await computeFwiForDay('2026-11-16');
    const f = (await pool.query(`SELECT temp_c::float t, wind_kmh::float w, rain_24h_mm::float r, fwi::float fwi FROM fwi_daily WHERE station_id = $1 AND day = '2026-11-16'`, [sid])).rows[0];
    expect(f).toMatchObject({ t: 21, r: 6 });
    expect(f.w).toBeCloseTo(28.8, 1);
    expect(f.fwi).toBeGreaterThanOrEqual(0);
  });

  it('diagnostic : FWI calculé, pluie inconnue signalée, station à prévisions seules expliquée', async () => {
    const { computeFwiForDay } = await import('../src/risk/maps');
    await computeFwiForDay('2026-11-17');
    await computeFwiForDay('2026-11-18'); // pluie du 18 inconnue (aucun message de 00 UTC)
    const om = await request(app).post('/api/resources/stations').set(auth()).send({ code: 'OM-TEST', nom: 'Point Open-Meteo', organisme: 'essai', type: 'locale', lat: 35.0, lon: -0.7 });
    await pool.query(`INSERT INTO weather_forecasts (station_id, source, issued_at, valid_at, pas_h, temperature_c, humidity_pct, wind_speed_kmh, quality_flag)
                      VALUES ($1, 'open_meteo', now(), now() + interval '5 hours', 1, 20, 40, 10, 'ok')`, [om.body.id]);
    const d16 = await request(app).get('/api/risk/fwi/diagnostic').query({ day: '2026-11-16' }).set(auth());
    const sba16 = d16.body.stations.find((x: any) => x.code === 'SBA-ONM');
    expect(sba16).toMatchObject({ pluie_24h: 6, wmo_id: '60520' });
    expect(sba16.raison).toMatch(/^FWI calculé/);
    expect(sba16.raison).not.toMatch(/inconnue/);
    const d18 = await request(app).get('/api/risk/fwi/diagnostic').query({ day: '2026-11-18' }).set(auth());
    expect(d18.body.stations.find((x: any) => x.code === 'SBA-ONM').raison).toMatch(/pluie des 24 h inconnue, comptée 0/);
    const o = d18.body.stations.find((x: any) => x.code === 'OM-TEST');
    expect(o.fwi).toBeNull();
    expect(o.raison).toMatch(/ne reçoit que des PRÉVISIONS/);
    const f18 = (await pool.query(`SELECT inputs FROM fwi_daily WHERE station_id = $1 AND day = '2026-11-18'`, [sid])).rows[0];
    expect(f18.inputs.pluie).toMatch(/inconnue/);
  });

  it('messages datés dans le futur refusés (année ou mois erronés)', async () => {
    const r = await request(app).post('/api/synop/import').set(auth()).send({ texte: 'AAXX 16121\n60520 31470 72306 10190 20020=', annee: 2030, mois: 12 });
    expect(r.status).toBe(400);
  });

  it('récupération automatique auprès d\'un serveur qui imite Ogimet (un bloc OMM, fenêtre de reprise)', async () => {
    let asked = '';
    const srv = http.createServer((req, res) => {
      asked = req.url ?? '';
      res.end('60520,2026,12,18,18,00,AAXX 18181 60520 31470 72304 10150 20050=\n60531,2026,12,18,18,00,AAXX 18181 60531 31470 72304 10150 20050=\n');
    });
    await new Promise<void>((r) => srv.listen(0, r));
    const port = (srv.address() as any).port;
    const put = await request(app).put('/api/synop/reglages').set(auth()).send({ actif: true, url: `http://127.0.0.1:${port}/cgi-bin/getsynop`, intervalle_h: 3, fenetre_h: 30 });
    expect(put.status).toBe(200);
    const { fetchSynop } = await import('../src/integrations/synop');
    const r = await fetchSynop(new Date('2026-12-18T19:00:00Z'));
    srv.close();
    expect(asked).toMatch(/block=60&begin=202612171300&end=202612181900/);
    expect(r).toMatchObject({ nouvelles: 1 });            // 60531 n'est pas enregistrée : ignorée
    const st = await request(app).get('/api/synop/etat').set(auth());
    expect(st.body.stations[0]).toMatchObject({ wmo_id: '60520' });
    expect(st.body.stations[0].dernier_brut).toMatch(/^AAXX 18181 60520/);
  });

  it('sans numéro OMM, une station n\'est pas reliée aux messages', async () => {
    await request(app).patch(`/api/resources/stations/${sid}/omm`).set(auth()).send({ wmo_id: null }).expect(200);
    const { fetchSynop } = await import('../src/integrations/synop');
    const demoWmo = (await pool.query(`SELECT count(*)::int n FROM weather_stations WHERE wmo_id IS NOT NULL`)).rows[0].n;
    if (demoWmo === 0) await expect(fetchSynop()).rejects.toThrow(/numéro OMM/);
    await request(app).patch(`/api/resources/stations/${sid}/omm`).set(auth()).send({ wmo_id: '60520' }).expect(200);
  });
});
