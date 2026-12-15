/**
 * Surveillance satellitaire quasi temps réel – tests de bout en bout contre des SERVEURS SIMULÉS
 * reproduisant les API EUMETSAT Data Store, LSA SAF et NASA FIRMS (formats documentés),
 * avec des fichiers SYNTHÉTIQUES générés par le service scientifique.
 * Ces tests ne prouvent pas la compatibilité avec les services réels (non joignables ici).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');

let app: any, pool: any, science = false, mock: http.Server;
const tokens: Record<string, string> = {};
const auth = (w: string) => ({ Authorization: `Bearer ${tokens[w]}` });
const calls: string[] = [];
const files: Record<string, { data: Buffer; name: string }> = {};
const now = Date.now();
const slot = (minAgo: number) => new Date(Math.floor((now - minAgo * 60_000) / 600_000) * 600_000);
// Produits FIR simulés : acquisition (début/fin) et publication par le fournisseur
const P = [
  { id: 'FIR_A', start: slot(50), pub: 0, fires: [[36.6586, 4.5461, 85], [31.9, 5.9, 95], [36.2, 1.3, 40]] },
  { id: 'FIR_B', start: slot(40), pub: 0, fires: [[36.6586, 4.5461, 90]] },
  { id: 'FIR_C', start: slot(30), pub: 0, fires: [] },
].map((p) => ({ ...p, end: new Date(p.start.getTime() + 600_000), published: new Date(p.start.getTime() + 600_000 + 17 * 60_000) }));
let failOnce = true;
const FIRMS_CSV = () => {
  const t = new Date(now - 35 * 60_000);
  const d = t.toISOString().slice(0, 10), hm = t.toISOString().slice(11, 16).replace(':', '');
  return 'latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight\n'
    + `36.6600,4.5480,345.2,0.39,0.36,${d},${hm},N20,VIIRS,h,2.0NRT,300.1,25.3,D\n`
    + `31.9010,5.9020,360.0,0.40,0.37,${d},${hm},N20,VIIRS,n,2.0NRT,305.0,80.0,D\n`;
};

function startMock(): Promise<number> {
  mock = http.createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x');
    calls.push(`${req.method} ${u.pathname}${u.search}`);
    const basic = (k: string) => req.headers.authorization === 'Basic ' + Buffer.from(k).toString('base64');
    // ---- EUMETSAT
    if (u.pathname === '/token' && req.method === 'POST') {
      if (!basic('cle-test:secret-test')) { res.writeHead(401); return res.end('{"error":"invalid_client"}'); }
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"access_token":"jeton-ok","expires_in":3600}');
    }
    if (u.pathname.startsWith('/data/')) {
      if (req.headers.authorization !== 'Bearer jeton-ok') { res.writeHead(401); return res.end(); }
      if (u.pathname === '/data/search-products/1.0.0/os') {
        const pubAfter = new Date((u.searchParams.get('publication') ?? '[1970-01-01').slice(1));
        const desc = u.searchParams.get('sort') === 'publicationDate,,0';
        let feats = P.filter((p) => p.published >= pubAfter && p.published.getTime() <= Date.now() + 3600_000)
          .map((p) => ({ type: 'Feature', id: p.id, properties: { date: `${p.start.toISOString()}/${p.end.toISOString()}`, updated: p.published.toISOString() } }));
        if (desc) feats = feats.reverse();
        feats = feats.slice(0, Number(u.searchParams.get('c') ?? 10));
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ type: 'FeatureCollection', totalResults: feats.length, features: feats }));
      }
      const m = /^\/data\/download\/1\.0\.0\/collections\/([^/]+)\/products\/([^/]+)$/.exec(u.pathname);
      if (m) {
        const id = decodeURIComponent(m[2]);
        if (id === 'FIR_C') { res.writeHead(404); return res.end('not found'); }
        if (id === 'FIR_B' && failOnce) { failOnce = false; res.writeHead(503); return res.end('busy'); }
        const f = files[id];
        res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${f.name}"` });
        return res.end(f.data);
      }
    }
    // ---- LSA SAF
    if (u.pathname.startsWith('/PRODUCTS/MTG/MTFRPPixel/')) {
      if (!basic('lsa-user:lsa-pass')) { res.writeHead(401); return res.end(); }
      const f = files.LSA;
      if (u.pathname.endsWith('/')) {
        const lm = new Date(now - 20 * 60_000).toISOString().slice(0, 16).replace('T', ' ');
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(`<html><body><pre><a href="../">../</a>\n<a href="${f.name}">${f.name}</a>   ${lm}   7.0K\n<a href="readme.txt">readme.txt</a> ${lm} 1K\n</pre></body></html>`);
      }
      if (u.pathname.endsWith(f.name)) { res.writeHead(200); return res.end(f.data); }
      res.writeHead(404); return res.end();
    }
    // ---- FIRMS
    if (u.pathname.startsWith('/api/area/csv/')) {
      const [, , , , key, src] = u.pathname.split('/');
      if (key !== 'MAPKEYTEST') { res.writeHead(200); return res.end('Invalid MAP_KEY.'); }
      res.writeHead(200, { 'content-type': 'text/csv' });
      return res.end(src === 'VIIRS_NOAA20_NRT' ? FIRMS_CSV() : 'latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight\n');
    }
    if (u.pathname === '/mapserver/mapkey_status/') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ transaction_limit: 5000, current_transactions: 12, transaction_interval: '10 minutes' }));
    }
    if (u.pathname.startsWith('/api/data_availability/csv/')) {
      res.writeHead(200); return res.end(`data_id,min_date,max_date\nVIIRS_NOAA20_NRT,2026-09-01,${new Date().toISOString().slice(0, 10)}\n`);
    }
    res.writeHead(404); res.end();
  });
  return new Promise((r) => mock.listen(0, '127.0.0.1', () => r((mock.address() as AddressInfo).port)));
}

beforeAll(async () => {
  const port = await startMock();
  Object.assign(process.env, {
    EUMETSAT_API_URL: `http://127.0.0.1:${port}`, LSASAF_BASE_URL: `http://127.0.0.1:${port}`, FIRMS_API_URL: `http://127.0.0.1:${port}`,
    EUMETSAT_MIN_SPACING_MS: '0', CREDENTIALS_KEY: 'cle-de-chiffrement-des-tests-0123456789',
    EUMETSAT_CONSUMER_KEY: '', EUMETSAT_CONSUMER_SECRET: '', LSASAF_USERNAME: '', LSASAF_PASSWORD: '', FIRMS_MAP_KEY: '',
  });
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  const name = url.split('/').pop()!.split('?')[0];
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  await (await import('../src/database/cli')).reset();
  app = (await import('../src/app')).createApp();
  pool = (await import('../src/database/pool')).pool;
  // Les alertes de démonstration (tirées au hasard près des massifs) fausseraient les rattachements vérifiés ici.
  await pool.query('TRUNCATE alerts CASCADE');
  const sci = await import('../src/services/science');
  science = await sci.scienceAvailable();
  for (const w of ['admin', 'operateur']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
  if (science) {
    for (const p of P) {
      const r: any = await sci.science('/satellite/synthetic', { kind: 'mtg_fir', fires: p.fires, start: p.start.toISOString() });
      files[p.id] = { data: Buffer.from(r.content_b64, 'base64'), name: r.file_name };
    }
    const l: any = await sci.science('/satellite/synthetic', { kind: 'lsasaf_frp', pixels: [[36.6586, 4.5461, 42, 6, 0.9], [36.42, 2.885, 12, 3, 0.3]], start: slot(30).toISOString() });
    files.LSA = { data: Buffer.from(l.content_b64, 'base64'), name: l.file_name };
  }
});
afterAll(async () => { await pool?.end(); mock?.close(); });

describe('identifiants des fournisseurs', () => {
  it('sans identifiants, la source est signalée non configurée et n\'est pas interrogée', async () => {
    const r = await request(app).post('/api/satellite-nrt/sources/EUMETSAT_MTG_FIR/poll').set(auth('admin'));
    expect(r.body.status).toBe('non_configure');
    const s = await request(app).get('/api/satellite-nrt/sources').set(auth('operateur'));
    expect(s.body.sources.find((x: any) => x.name === 'EUMETSAT_MTG_FIR').etat).toBe('non_configuree');
    expect(s.body.avertissement).toMatch(/n'est pas un délai de détection/);
    expect(calls.length).toBe(0);
  });

  it('stockage chiffré, jamais renvoyé en clair ; réservé aux administrateurs', async () => {
    expect((await request(app).put('/api/satellite-nrt/credentials/EUMETSAT').set(auth('operateur')).send({ consumerKey: 'a', consumerSecret: 'b' })).status).toBe(403);
    const bad = await request(app).put('/api/satellite-nrt/credentials/EUMETSAT').set(auth('admin')).send({ consumerKey: 'cle-test' });
    expect(bad.status).toBe(400);
    const r = await request(app).put('/api/satellite-nrt/credentials/EUMETSAT').set(auth('admin')).send({ consumerKey: 'cle-test', consumerSecret: 'secret-test' });
    expect(r.status).toBe(200);
    expect(r.body.origine).toBe('base_chiffree');
    expect(JSON.stringify(r.body)).not.toContain('secret-test');
    const row = (await pool.query(`SELECT secret::text FROM api_credentials WHERE provider='EUMETSAT'`)).rows[0];
    expect(row.secret).not.toContain('secret-test');
    const list = await request(app).get('/api/satellite-nrt/credentials').set(auth('admin'));
    expect(JSON.stringify(list.body)).not.toMatch(/secret-test|cle-test/);
    const audit = await pool.query(`SELECT details::text FROM audit_log WHERE action = 'satellite.credentials_set'`).catch(() => ({ rows: [] }));
    for (const a of audit.rows) expect(a.details ?? '').not.toContain('secret-test');
  });

  it('test des identifiants contre le service (simulé)', async () => {
    const ok = await request(app).post('/api/satellite-nrt/credentials/EUMETSAT/test').set(auth('admin'));
    expect(ok.body).toMatchObject({ ok: true });
    await request(app).put('/api/satellite-nrt/credentials/LSA_SAF').set(auth('admin')).send({ username: 'lsa-user', password: 'mauvais' });
    const ko = await request(app).post('/api/satellite-nrt/credentials/LSA_SAF/test').set(auth('admin'));
    expect(ko.body.ok).toBe(false);
    expect(ko.body.message).toMatch(/401/);
    await request(app).put('/api/satellite-nrt/credentials/LSA_SAF').set(auth('admin')).send({ username: 'lsa-user', password: 'lsa-pass' });
    await request(app).put('/api/satellite-nrt/credentials/NASA_FIRMS').set(auth('admin')).send({ mapKey: 'MAPKEYTEST' });
    const f = await request(app).post('/api/satellite-nrt/credentials/NASA_FIRMS/test').set(auth('admin'));
    expect(f.body.message).toMatch(/5000/);
  });
});

describe('MTG FIR – EUMETSAT Data Store (serveur simulé)', () => {
  it('découverte par curseur de publication, téléchargement, décodage, filtrage, alertes', async () => {
    if (!science) return;
    const r = await request(app).post('/api/satellite-nrt/sources/EUMETSAT_MTG_FIR/poll').set(auth('admin'));
    expect(r.body, JSON.stringify(r.body)).toMatchObject({ status: 'ok' });
    expect(r.body.decouverts).toBe(3);
    expect(r.body.echecs).toBe(1); // FIR_C : 404 ; FIR_B : 503 puis succès (nouvelle tentative)
    const search = calls.find((c) => c.includes('/search-products/'))!;
    expect(search).toContain('sort=publicationDate%2C%2C1');
    expect(search).toContain('pi=EO%3AEUM%3ADAT%3A0682');

    const prods = (await pool.query(`SELECT product_id, status, attempts, published_at, downloaded_at, processed_at FROM satellite_products WHERE source='EUMETSAT_MTG_FIR' ORDER BY product_id`)).rows;
    expect(prods.map((p: any) => p.status)).toEqual(['traite', 'traite', 'echec']);
    expect(prods[2].attempts).toBe(1);

    const dets = (await pool.query(`SELECT external_id, observed_at, published_at, received_at, processed_at, alert_decision, alert_id, in_forest,
                                         delay_publication_s, delay_reception_s, delay_processing_s, fire_probability, pixel_count
                                    FROM satellite_detections WHERE source_name='EUMETSAT_MTG_FIR' ORDER BY observed_at, fire_probability DESC`)).rows;
    const dec = dets.map((d: any) => d.alert_decision).sort();
    expect(dec).toEqual(['alerte', 'alerte', 'confiance_faible', 'hors_foret']);
    // Horodatage : acquisition = fin de scène ; publication − acquisition = 17 min (fournisseur) ; réception postérieure
    const a = dets.find((d: any) => d.alert_decision === 'alerte')!;
    expect(new Date(a.observed_at).getTime()).toBe(P[0].end.getTime());
    expect(a.delay_publication_s).toBe(17 * 60);
    expect(a.delay_reception_s).toBeGreaterThan(a.delay_publication_s);
    expect(a.delay_processing_s).toBeGreaterThanOrEqual(a.delay_reception_s);
    expect(a.delay_reception_s).not.toBe(600); // le délai n'est pas la fréquence d'acquisition
    // Les deux scènes successives sur le même massif rejoignent la même alerte, jamais confirmée automatiquement
    const al = dets.filter((d: any) => d.alert_decision === 'alerte');
    expect(al[0].alert_id).toBe(al[1].alert_id);
    const alert = (await pool.query(`SELECT status, observation_count FROM alerts WHERE id=$1`, [al[0].alert_id])).rows[0];
    expect(['confirmee', 'incendie_actif']).not.toContain(alert.status);
    const obs = (await pool.query(`SELECT source_type FROM alert_observations WHERE alert_id=$1`, [al[0].alert_id])).rows;
    expect(obs.every((o: any) => o.source_type === 'satellite_mtg')).toBe(true);
  });

  it('idempotence : une nouvelle interrogation ne retraite rien ; le produit en échec est retenté', async () => {
    if (!science) return;
    const before = Number((await pool.query(`SELECT count(*) FROM satellite_detections`)).rows[0].count);
    const r = await request(app).post('/api/satellite-nrt/sources/EUMETSAT_MTG_FIR/poll').set(auth('admin'));
    expect(r.body.nouvelles).toBe(0);
    expect(r.body.produits).toBe(1); // seul FIR_C (échec) est retenté
    expect(Number((await pool.query(`SELECT count(*) FROM satellite_detections`)).rows[0].count)).toBe(before);
    const last = calls.filter((c) => c.includes('/search-products/')).at(-1)!;
    expect(decodeURIComponent(last)).toContain(`publication=[${P[2].published.toISOString()}`);
  });

  it('contrôle de disponibilité : dernier produit, âge, délai de publication mesuré', async () => {
    const r = await request(app).post('/api/satellite-nrt/sources/EUMETSAT_MTG_FIR/availability').set(auth('operateur'));
    expect(r.body).toMatchObject({ disponible: true, dernier_produit: 'FIR_C', delai_publication_min: 17 });
    expect(r.body.age_min).toBeGreaterThanOrEqual(10);
  });
});

describe('MTG FRP-Pixel – LSA SAF (serveur simulé)', () => {
  it('liste du répertoire, date de publication de l\'index, FRP et incertitude', async () => {
    if (!science) return;
    const r = await request(app).post('/api/satellite-nrt/sources/LSASAF_MTG_FRP/poll').set(auth('admin'));
    expect(r.body.status).toBe('ok');
    expect(r.body.fichiers_listes).toBe(1);
    const d = (await pool.query(`SELECT frp_mw, frp_uncertainty_mw, confidence_norm, alert_decision, published_at, delay_publication_s
                                   FROM satellite_detections WHERE source_name='LSASAF_MTG_FRP' ORDER BY frp_mw DESC`)).rows;
    expect(d.length).toBe(2);
    expect(Number(d[0].frp_mw)).toBeCloseTo(42, 3);
    expect(Number(d[0].frp_uncertainty_mw)).toBeCloseTo(6, 3);
    expect(d[0].alert_decision).toBe('alerte');
    expect(d[1].alert_decision).toBe('confiance_faible'); // confiance 0,3 < 0,5
    expect(d[0].published_at).not.toBeNull();
    const again = await request(app).post('/api/satellite-nrt/sources/LSASAF_MTG_FRP/poll').set(auth('admin'));
    expect(again.body.produits).toBe(0);
  });
});

describe('NASA FIRMS VIIRS / MODIS (serveur simulé)', () => {
  it('sources multiples, granules, filtrage forestier, règle géostationnaire + polaire', async () => {
    const r = await request(app).post('/api/satellite-nrt/sources/FIRMS_VIIRS_NOAA20_NRT/poll').set(auth('admin'));
    expect(r.body.status).toBe('ok');
    expect(r.body.granules).toBe(1);
    expect(r.body.decisions).toEqual({ alerte: 1, hors_foret: 1 });
    expect(calls.some((c) => /\/api\/area\/csv\/MAPKEYTEST\/VIIRS_NOAA20_NRT\/-8.7,18.9,12.0,37.2\/2$/.test(c))).toBe(true);
    const det = (await pool.query(`SELECT alert_id, published_at, delay_reception_s FROM satellite_detections WHERE source_name='FIRMS_VIIRS_NOAA20_NRT' AND alert_decision='alerte'`)).rows[0];
    expect(det.published_at).toBeNull(); // FIRMS ne fournit pas l'heure de publication : non inventée
    expect(det.delay_reception_s).toBeGreaterThan(30 * 60);
    if (science) {
      const srcs = (await pool.query(`SELECT DISTINCT source_type FROM alert_observations WHERE alert_id=$1`, [det.alert_id])).rows.map((x: any) => x.source_type).sort();
      expect(srcs).toEqual(['satellite_mtg', 'satellite_viirs']);
      const a = (await request(app).get(`/api/alerts/${det.alert_id}`).set(auth('operateur'))).body;
      expect(JSON.stringify(a)).toMatch(/Géostationnaire \+ polaire/);
      expect(['confirmee', 'incendie_actif']).not.toContain(a.status ?? a.alert?.status);
    }
  });

  it('MAP_KEY invalide : erreur explicite, compteur d\'erreurs', async () => {
    await request(app).put('/api/satellite-nrt/credentials/NASA_FIRMS').set(auth('admin')).send({ mapKey: 'FAUSSE' });
    const r = await request(app).post('/api/satellite-nrt/sources/FIRMS_MODIS_NRT/poll').set(auth('admin'));
    expect(r.body.status).toBe('erreur');
    expect(r.body.message).toMatch(/Invalid MAP_KEY/);
    const s = (await pool.query(`SELECT consecutive_errors FROM satellite_sources WHERE name='FIRMS_MODIS_NRT'`)).rows[0];
    expect(s.consecutive_errors).toBe(1);
    await request(app).put('/api/satellite-nrt/credentials/NASA_FIRMS').set(auth('admin')).send({ mapKey: 'MAPKEYTEST' });
  });

  it('intervalle minimal FIRMS (quota)', async () => {
    const r = await request(app).patch('/api/satellite-nrt/sources/FIRMS_MODIS_NRT').set(auth('admin')).send({ poll_interval_s: 60 });
    expect(r.status).toBe(400);
  });
});

describe('restitution : latences, couches, produits', () => {
  it('latences mesurées par source et par étape', async () => {
    if (!science) return;
    const r = await request(app).get('/api/satellite-nrt/latency?hours=6').set(auth('operateur'));
    const m = r.body.par_source.EUMETSAT_MTG_FIR;
    expect(m.acquisition_publication_s.mediane).toBe(17 * 60);
    expect(m.acquisition_reception_s.mediane).toBeGreaterThan(17 * 60);
    expect(m.acquisition_alerte_s.alertes).toBe(1);
    expect(r.body.par_source.FIRMS_VIIRS_NOAA20_NRT.acquisition_publication_s.n).toBe(0);
    const s = await request(app).get('/api/satellite-nrt/sources').set(auth('operateur'));
    const fir = s.body.sources.find((x: any) => x.name === 'EUMETSAT_MTG_FIR');
    expect(Number(fir.nominal_repeat_min)).toBe(10);
    expect(fir.latence_24h.acquisition_reception_s.mediane).toBeGreaterThan(600);
    expect(fir.attribution).toMatch(/EUMETSAT/);
  });

  it('couche cartographique des détections avec source, décision et délais', async () => {
    const r = await request(app).get('/api/layers/detections?hours=6').set(auth('operateur'));
    const f = r.body.features.find((x: any) => x.properties.source === 'FIRMS_VIIRS_NOAA20_NRT' && x.properties.decision === 'alerte');
    expect(f.properties.delay_reception_s).toBeGreaterThan(0);
    if (science) {
      const fp = await request(app).get('/api/layers/detection_footprints?hours=6').set(auth('operateur'));
      expect(fp.body.features.length).toBeGreaterThan(0);
      expect(fp.body.features[0].geometry.type).toBe('Polygon');
    }
  });

  it('import manuel et démonstration synthétique (marquée)', async () => {
    if (!science) return;
    const fs = await import('node:fs');
    const path = await import('node:path');
    const up = await request(app).post('/api/satellite-nrt/upload').set(auth('operateur'))
      .field('source', 'EUMETSAT_MTG_FIR').field('demo', 'true')
      .attach('file', fs.readFileSync(path.resolve(__dirname, 'fixtures/SYNTHETIQUE_mtg_fir.zip')), 'SYNTHETIQUE_mtg_fir.zip');
    expect(up.status).toBe(200);
    expect(up.body.decisions.alerte).toBeGreaterThanOrEqual(1);
    const demo = await request(app).post('/api/satellite-nrt/demo').set(auth('operateur')).send({});
    expect(demo.body.synthetique).toBe(true);
    const d = (await pool.query(`SELECT bool_and(is_demo) ok FROM satellite_products WHERE product_id LIKE 'demo:%' OR product_id LIKE 'import:%'`)).rows[0];
    expect(d.ok).toBe(true);
  });
});
