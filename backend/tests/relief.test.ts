/**
 * v0.16 – Relief fourni par les wilayas (MNT, pente, exposition) et responsabilité territoriale des données :
 * import par le responsable de wilaya limité à son territoire, couches de facteurs par thème, facteurs de relief
 * calculés wilaya par wilaya, rasters transmis au moteur de propagation, pente dans l'indice de prévention.
 * Les rasters sont SYNTHÉTIQUES (générés par le service scientifique pour les tests).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const url = process.env.DATABASE_URL!;
if (!/_test(\?|$)/.test(url)) throw new Error('Base de test requise');
let app: any, pool: any, science = false;
const tokens: Record<string, string> = {};
const auth = (w: string) => ({ Authorization: `Bearer ${tokens[w]}` });
let fire: any;          // incendie de démonstration de la wilaya 15
let far: { lon: number; lat: number }; // point dans une wilaya lointaine (31)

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
  for (const w of ['admin', 'wilaya15', 'operateur']) {
    tokens[w] = (await request(app).post('/api/auth/login').send({ email: `${w}@demo.dz`, password: 'Demo!2026' })).body.token;
  }
  // point à l'intérieur de la wilaya 15, loin de ses limites
  const p = (await pool.query(`SELECT ST_X(c) lon, ST_Y(c) lat FROM (SELECT ST_PointOnSurface(geom) c FROM wilaya_territories WHERE code = 15) x`)).rows[0];
  fire = (await pool.query(
    `SELECT f.id, ST_X(f.ignition_geom) lon, ST_Y(f.ignition_geom) lat FROM fires f WHERE f.wilaya_code = 15 ORDER BY f.created_at DESC LIMIT 1`)).rows[0];
  if (!fire) fire = { lon: p.lon, lat: p.lat };
  far = (await pool.query(`SELECT ST_X(c) lon, ST_Y(c) lat FROM (SELECT ST_PointOnSurface(geom) c FROM wilaya_territories WHERE code = 31) x`)).rows[0];
}, 120_000);
afterAll(async () => { await pool?.end(); });

const pointFC = (pts: { lon: number; lat: number; nom: string }[]) => Buffer.from(JSON.stringify({
  type: 'FeatureCollection',
  features: pts.map((p) => ({ type: 'Feature', properties: { nom: p.nom, categorie: 'test' }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } })),
}));
const lineFC = (lines: [number, number][][]) => Buffer.from(JSON.stringify({
  type: 'FeatureCollection', features: lines.map((c, i) => ({ type: 'Feature', properties: { nom: `route ${i}` }, geometry: { type: 'LineString', coordinates: c } })),
}));

describe('référentiels fournis par la wilaya', () => {
  it('le responsable de wilaya importe dans sa wilaya ; les objets hors wilaya sont refusés', async () => {
    const r = await request(app).post('/api/referentiels/import').set(auth('wilaya15'))
      .field('layer', 'water').field('mode', 'ajout').field('dry_run', 'false')
      .attach('file', pointFC([{ ...fire, nom: 'Bassin local' }, { ...far, nom: 'Bassin ailleurs' }]), 'eau.geojson');
    expect(r.status).toBeLessThan(300);
    expect(r.body.resume).toMatchObject({ lues: 2, valides: 1, erreurs: 1 });
    expect(JSON.stringify(r.body)).toMatch(/hors de votre wilaya \(15\)/);
    expect((await pool.query(`SELECT count(*)::int n FROM water_points WHERE nom = 'Bassin ailleurs'`)).rows[0].n).toBe(0);
  });
  it('limites administratives et espace aérien : réservés au niveau national', async () => {
    const r = await request(app).post('/api/referentiels/import').set(auth('wilaya15'))
      .field('layer', 'communes').field('mode', 'ajout').attach('file', pointFC([{ ...fire, nom: 'x' }]), 'c.geojson');
    expect(r.status).toBe(403);
  });
  it('« remplacer » ne supprime que les objets de la wilaya', async () => {
    const before = (await pool.query(`SELECT count(*)::int n FROM water_points wp WHERE NOT ST_Intersects(wp.geom, (SELECT geom FROM wilaya_territories WHERE code = 15))`)).rows[0].n;
    const r = await request(app).post('/api/referentiels/import').set(auth('wilaya15'))
      .field('layer', 'water').field('mode', 'remplacer_tout').field('dry_run', 'false')
      .attach('file', pointFC([{ ...fire, nom: 'Bassin unique' }]), 'eau.geojson');
    expect(r.status).toBeLessThan(300);
    const after = (await pool.query(`SELECT count(*)::int n FROM water_points wp WHERE NOT ST_Intersects(wp.geom, (SELECT geom FROM wilaya_territories WHERE code = 15))`)).rows[0].n;
    expect(after).toBe(before);
    expect(before).toBeGreaterThan(0);
  });
  it('un opérateur sans responsabilité de données ne peut rien importer', async () => {
    const r = await request(app).post('/api/referentiels/import').set(auth('operateur'))
      .field('layer', 'water').field('mode', 'ajout').attach('file', pointFC([{ ...fire, nom: 'x' }]), 'e.geojson');
    expect(r.status).toBe(403);
  });
});

describe('couches des facteurs par thème', () => {
  it('import par la wilaya (objets hors wilaya écartés), facteur par thème calculé', async () => {
    const d = 0.01;
    const r = await request(app).post('/api/eclosion/couches').set(auth('wilaya15'))
      .field('nom', 'Routes W15').field('theme', 'routes').field('remplacer', 'true')
      .attach('file', lineFC([[[fire.lon - d, fire.lat], [fire.lon + d, fire.lat + d]], [[far.lon, far.lat], [far.lon + d, far.lat]]]), 'routes.geojson');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ objets: 1, hors_wilaya: 1, wilaya_code: 15 });
    // un second import du même thème remplace le premier
    const r2 = await request(app).post('/api/eclosion/couches').set(auth('wilaya15'))
      .field('nom', 'Routes W15 v2').field('theme', 'routes').field('remplacer', 'true')
      .attach('file', lineFC([[[fire.lon - d, fire.lat - d], [fire.lon + d, fire.lat]]]), 'routes.geojson');
    expect(r2.body.remplacees).toBe(1);
    expect((await pool.query(`SELECT count(*)::int n FROM factor_layers WHERE theme = 'routes' AND wilaya_code = 15`)).rows[0].n).toBe(1);
    // une autre wilaya imposée : refus
    const bad = await request(app).post('/api/eclosion/couches').set(auth('wilaya15'))
      .field('nom', 'Routes W31').field('theme', 'routes').field('wilaya_code', '31').attach('file', lineFC([[[far.lon, far.lat], [far.lon + d, far.lat]]]), 'r.geojson');
    expect(bad.status).toBe(403);

    const f = (await pool.query(`SELECT id, source FROM risk_factors WHERE code = 'distance_routes_km'`)).rows[0];
    expect(f.source).toMatchObject({ type: 'theme', theme: 'routes' });
    const c = await request(app).post(`/api/eclosion/facteurs/${f.id}/calculer?attendre=1`).set(auth('admin')).send({});
    expect(c.status).toBeLessThan(300);
    const g = (await pool.query(`SELECT stats FROM factor_grids WHERE factor_id = $1`, [f.id])).rows[0];
    expect(g.stats.min).toBeLessThan(2); // la cellule de la route est à moins de 2 km
  });
});

describe('rasters de relief de la wilaya', () => {
  let tmp: string;
  const synth = async (lon: number, lat: number) => {
    const p = path.join(os.tmpdir(), `relief_${Date.now()}_${Math.random().toString(36).slice(2)}.tif`);
    const { science: sci } = await import('../src/services/science');
    // ~0,22° de côté (801 × 0,00027°) avec une crête à l'est du point
    await sci('/terrain/synthetic-dem', { path: p, lon0: lon, lat0: lat, size: 801, ridge_lon: lon + 0.05 });
    return p;
  };

  it('MNT de la wilaya importé ; autre wilaya et raster hors territoire refusés', async () => {
    if (!science) return;
    tmp = await synth(fire.lon, fire.lat);
    const up = await request(app).post('/api/referentiels/mnt').set(auth('wilaya15'))
      .field('kind', 'mnt').field('source', 'SYNTHÉTIQUE (test)').attach('file', fs.readFileSync(tmp), 'mnt_w15.tif');
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ kind: 'mnt', wilaya_code: 15 });
    expect(up.body.couverture_wilaya).toBeGreaterThan(0);

    const other = await request(app).post('/api/referentiels/mnt').set(auth('wilaya15'))
      .field('kind', 'mnt').field('wilaya_code', '31').attach('file', fs.readFileSync(tmp), 'mnt.tif');
    expect(other.status).toBe(403);
    const out = await request(app).post('/api/referentiels/mnt').set(auth('wilaya15'))
      .field('kind', 'mnt').attach('file', fs.readFileSync(await synth(far.lon, far.lat)), 'mnt_loin.tif');
    expect(out.status).toBe(400);
    expect(out.body.error ?? out.body.message ?? JSON.stringify(out.body)).toMatch(/ne recouvre pas la wilaya 15/);
    const pente = await request(app).post('/api/referentiels/mnt').set(auth('wilaya15'))
      .field('kind', 'pente').attach('file', fs.readFileSync(tmp), 'pente.tif');
    expect(pente.status).toBe(400); // unité obligatoire

    // quota : au-delà, import refusé avec un message explicite, rien n'est écrit
    await pool.query(`UPDATE app_settings SET value = '{"quota_mo": 0.01}' WHERE key = 'stockage_rasters'`);
    (await import('../src/services/settings')).invalidateSettings();
    const n0 = (await pool.query(`SELECT count(*)::int n FROM dem_sources`)).rows[0].n;
    const big = await request(app).post('/api/referentiels/mnt').set(auth('wilaya15')).field('kind', 'mnt').attach('file', fs.readFileSync(tmp), 'trop.tif');
    expect(big.status).toBe(413);
    expect(JSON.stringify(big.body)).toMatch(/quota/);
    expect((await pool.query(`SELECT count(*)::int n FROM dem_sources`)).rows[0].n).toBe(n0);
    // refus EN COURS d'import (quota atteint entre deux lots) : transaction annulée, ni raster ni tuile
    const { rasterUsage } = await import('../src/services/rasterStore');
    const used = (await rasterUsage()).rasters_mo;
    await pool.query(`UPDATE app_settings SET value = $1 WHERE key = 'stockage_rasters'`, [{ quota_mo: used + 0.5 }]);
    (await import('../src/services/settings')).invalidateSettings();
    const t0 = (await pool.query(`SELECT count(*)::int n FROM dem_tiles`)).rows[0].n;
    const mid = await request(app).post('/api/referentiels/mnt').set(auth('wilaya15')).field('kind', 'mnt').attach('file', fs.readFileSync(tmp), 'presque.tif');
    expect(mid.status).toBe(413);
    expect(JSON.stringify(mid.body)).toMatch(/pendant l'import/);
    expect((await pool.query(`SELECT count(*)::int n FROM dem_sources`)).rows[0].n).toBe(n0);
    expect((await pool.query(`SELECT count(*)::int n FROM dem_tiles`)).rows[0].n).toBe(t0);
    await pool.query(`UPDATE app_settings SET value = '{"quota_mo": 300}' WHERE key = 'stockage_rasters'`);
    (await import('../src/services/settings')).invalidateSettings();

    const list = await request(app).get('/api/referentiels').set(auth('wilaya15'));
    expect(list.body.mnt.find((m: any) => m.wilaya_code === 15)).toMatchObject({ kind: 'mnt', stockage: 'base' });
    expect(list.body.stockage_rasters.rasters_mo).toBeGreaterThan(0);
    // rangé dans la base, aucun fichier conservé ; altitude retrouvée à 0,1 m près
    const d = (await pool.query(`SELECT id, path, stockage, nb_tuiles, echelle FROM dem_sources WHERE id = $1`, [up.body.id])).rows[0];
    expect(d).toMatchObject({ path: null, stockage: 'base', echelle: 0.1 });
    expect((await pool.query(`SELECT count(*)::int n FROM dem_tiles WHERE dem_id = $1`, [d.id])).rows[0].n).toBe(d.nb_tuiles);
    const v = (await pool.query(
      `SELECT ST_Value(rast, ST_SetSRID(ST_MakePoint($2, $3), 4326)) * 0.1 z FROM dem_tiles WHERE dem_id = $1 AND ST_Intersects(rast, ST_SetSRID(ST_MakePoint($2, $3), 4326))`,
      [d.id, fire.lon + 0.01, fire.lat + 0.01])).rows[0];
    expect(Number(v.z)).toBeGreaterThan(0);
  });

  it('facteurs pente et exposition calculés avec les rasters de la wilaya', async () => {
    if (!science) return;
    for (const code of ['pente_deg', 'exposition_est']) {
      const f = (await pool.query(`SELECT id FROM risk_factors WHERE code = $1`, [code])).rows[0];
      const c = await request(app).post(`/api/eclosion/facteurs/${f.id}/calculer?attendre=1`).set(auth('admin')).send({});
      expect(c.status).toBeLessThan(300);
      const g = (await pool.query(`SELECT stats FROM factor_grids WHERE factor_id = $1`, [f.id])).rows[0];
      expect(g.stats.note).toMatch(/wilaya 15 : \d+ cellule/);
      expect(g.stats.valeurs).toBeGreaterThan(0);
      if (code === 'pente_deg') expect(g.stats.max).toBeGreaterThan(1);
    }
  });

  it('prévention : la pente entre dans l\'indice de priorisation', async () => {
    if (!science) return;
    const ov = await request(app).get('/api/prevention/overview').set(auth('admin'));
    expect(ov.body.carte).toBeTruthy();
    expect(ov.body.pente).toMatch(/rasters fournis par les wilayas/);
    expect(ov.body.methode).toMatch(/poids_pente/);
    const { priorityCells } = await import('../src/prevention/analysis');
    const pc = await priorityCells({ minClass: 0, limit: 100000 });
    const withSlope = pc!.cells.filter((c) => c.pente_deg !== null);
    expect(withSlope.length).toBeGreaterThan(0);
    expect(withSlope.every((c) => c.facteurs.pente >= 1 && c.facteurs.pente <= 1.5)).toBe(true);
    expect(pc!.cells.filter((c) => c.pente_deg === null).every((c) => c.facteurs.pente === undefined)).toBe(true);
  });

  it('propagation : les rasters couvrant le feu sont transmis au moteur', async () => {
    if (!science) return;
    expect(fire.id).toBeTruthy();
    const { buildInputs } = await import('../src/modules/simulations.routes');
    const req = { horizons_min: [60], models: ['rothermel_mtt'], ensemble_members: 1, start_from: 'eclosion', backtest: false,
      weather: {}, moisture: {}, resolution_m: 60, ensemble: {} } as any;
    const b = await buildInputs(fire.id, req);
    expect((b.engineInputs.terrain as any).rasters.length).toBeGreaterThan(0);
    expect((b.engineInputs.terrain as any).rasters[0]).toMatchObject({ kind: 'mnt', wilaya: 15 });
    // rasters rangés dans la base : seules les tuiles proches du feu sont transmises, aucun chemin de fichier
    const rs = (b.engineInputs.terrain as any).rasters[0];
    expect(rs.path).toBeUndefined();
    expect(rs.tuiles.length).toBeGreaterThan(0);
    const total = (await pool.query(`SELECT count(*)::int n FROM dem_tiles t JOIN dem_sources d ON d.id = t.dem_id WHERE d.nom = 'mnt_w15.tif'`)).rows[0].n;
    expect(rs.tuiles.length).toBeLessThanOrEqual(total);
    expect(b.summary.relief).toMatch(/mnt_w15/);
    // le moteur lit le raster et applique la pente par cellule
    const { science: sci } = await import('../src/services/science');
    const full = await buildInputs(fire.id, { ...req, weather: { wind_speed_kmh: 20, wind_from_deg: 270, temp_c: 32, rh_pct: 25 },
      moisture: { d1: 6, d10: 7, d100: 8, herb: 60, woody: 90 } });
    const r = await sci<any>('/simulate', { model_id: 'rothermel_mtt', ...full.engineInputs, horizons_min: [30] }, 600_000).catch((e: any) => { throw new Error(`${e.message} ${JSON.stringify(e.body ?? e.details ?? '')}`); });
    expect(r.relief.rasters.map((x: any) => x.nom ?? x)).toEqual(expect.arrayContaining([expect.stringMatching(/mnt_w15/)]));
    expect(JSON.stringify(r.assumptions ?? r.hypotheses ?? r)).toMatch(/par cellule/);
    // pente uniforme saisie par l'opérateur : prioritaire
    const b2 = await buildInputs(fire.id, { ...req, terrain: { slope_pct: 10, aspect_deg: 90 } });
    expect(b2.engineInputs.terrain).toMatchObject({ slope_pct: 10, source: 'saisie opérateur' });
  });

  it('sauvegarde puis restauration : les tuiles reviennent à l\'identique', async () => {
    if (!science) return;
    const sig = async () => (await pool.query(`SELECT count(*)::int n, md5(string_agg(md5(ST_AsBinary(rast)), '' ORDER BY id)) h FROM dem_tiles`)).rows[0];
    const before = await sig();
    expect(before.n).toBeGreaterThan(0);
    const { createBackup, restoreFile } = await import('../src/services/dataAdmin');
    const adminId = (await pool.query(`SELECT id FROM users WHERE email = 'admin@demo.dz'`)).rows[0].id;
    const bk: any = await createBackup(adminId, 'manuelle');
    await pool.query(`DELETE FROM dem_tiles`);
    const { config } = await import('../src/config');
    await restoreFile(path.join(config.backupDir, bk.fichier ?? bk.file ?? bk.filename));
    expect(await sig()).toEqual(before);
  });

  it('suppression : seul le responsable de la wilaya (ou le national) peut retirer le raster', async () => {
    if (!science) return;
    const id = (await pool.query(`SELECT id FROM dem_sources WHERE wilaya_code = 15 LIMIT 1`)).rows[0].id;
    await pool.query(`UPDATE dem_sources SET wilaya_code = 31 WHERE id = $1`, [id]);
    expect((await request(app).delete(`/api/referentiels/mnt/${id}`).set(auth('wilaya15'))).status).toBe(403);
    await pool.query(`UPDATE dem_sources SET wilaya_code = 15 WHERE id = $1`, [id]);
    expect((await request(app).delete(`/api/referentiels/mnt/${id}`).set(auth('wilaya15'))).status).toBeLessThan(300);
    expect((await pool.query(`SELECT count(*)::int n FROM dem_tiles WHERE dem_id = $1`, [id])).rows[0].n).toBe(0); // tuiles supprimées avec le raster
  });
});

describe('« Recalculer ma wilaya »', () => {
  it('une nouvelle couche de la wilaya ne bloque pas les cartes : la wilaya est notée « à mettre à jour »', async () => {
    const d = 0.02;
    const r = await request(app).post('/api/eclosion/couches').set(auth('wilaya15'))
      .field('nom', 'Routes W15 v3').field('theme', 'routes').field('remplacer', 'true')
      .attach('file', lineFC([[[fire.lon - d, fire.lat + d], [fire.lon + d, fire.lat + d]]]), 'routes.geojson');
    expect(r.status).toBe(201);
    const f = (await pool.query(`SELECT statut, wilayas_a_recalculer FROM risk_factors WHERE code = 'distance_routes_km'`)).rows[0];
    expect(f.statut).toBe('calcule');
    expect(f.wilayas_a_recalculer).toContain(15);
  });

  it('seules les cellules de la wilaya sont recalculées ; le reste de la grille est conservé', async () => {
    const fid = (await pool.query(`SELECT id FROM risk_factors WHERE code = 'distance_routes_km'`)).rows[0].id;
    const before = (await pool.query(`SELECT grid, "values" FROM factor_grids WHERE factor_id = $1`, [fid])).rows[0];
    const wil = (await pool.query(`SELECT wilayas FROM model_grid_wilayas LIMIT 1`)).rows[0].wilayas as number[];
    const others = before.values.map((v: any, i: number) => [v, i]).filter(([v, i]: any) => v != null && wil[i] !== 15 && wil[i] > 0).slice(0, 2000);

    const st = await request(app).get('/api/eclosion/recalcul-wilaya').set(auth('wilaya15'));
    expect(st.body.wilaya).toBe(15);
    expect(st.body.facteurs.find((x: any) => x.code === 'distance_routes_km').en_attente).toBe(true);

    const r = await request(app).post('/api/eclosion/recalcul-wilaya').set(auth('wilaya15')).send({ attendre: true });
    expect(r.status).toBe(200);
    expect(['termine', 'partiel']).toContain(r.body.statut);
    const fac = r.body.etapes.find((e: any) => e.nom === 'facteurs');
    expect(fac.detail.find((x: any) => x.facteur === 'Distance aux routes et pistes').statut).toBe('mis_a_jour');
    expect(r.body.etapes.find((e: any) => e.nom === 'carte_danger').statut).toBe('ok');

    const after = (await pool.query(`SELECT "values", stats FROM factor_grids WHERE factor_id = $1`, [fid])).rows[0];
    expect(others.every(([v, i]: any) => after.values[i] === v)).toBe(true); // autres wilayas intactes
    expect(after.stats.note).toMatch(/mise à jour de la wilaya 15/);
    const g = before.grid;
    const cell = (lon: number, lat: number) => (g.nrows - 1 - Math.floor((lat - g.south) / g.step)) * g.ncols + Math.floor((lon - g.west) / g.step);
    expect(after.values[cell(fire.lon, fire.lat + 0.02)]).toBeLessThan(2); // nouvelle route prise en compte
    const f = (await pool.query(`SELECT statut, wilayas_a_recalculer FROM risk_factors WHERE id = $1`, [fid])).rows[0];
    expect(f.statut).toBe('calcule');
    expect(f.wilayas_a_recalculer).not.toContain(15);
    const job = (await pool.query(`SELECT statut, demande_par_nom FROM wilaya_recalculs ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(job.statut).toBe(r.body.statut);
  });

  it('délai minimal entre deux recalculs ; droits', async () => {
    const again = await request(app).post('/api/eclosion/recalcul-wilaya').set(auth('wilaya15')).send({});
    expect(again.status).toBe(429);
    expect((await request(app).post('/api/eclosion/recalcul-wilaya').set(auth('wilaya15')).send({ wilaya_code: 31 })).status).toBe(403);
    expect((await request(app).post('/api/eclosion/recalcul-wilaya').set(auth('operateur')).send({})).status).toBe(403);
    // profil national : doit préciser la wilaya
    expect((await request(app).post('/api/eclosion/recalcul-wilaya').set(auth('admin')).send({})).status).toBe(400);
  });

  it('relief : nouveau raster de la wilaya → pente mise à jour sur ses cellules uniquement', async () => {
    if (!science) return;
    await pool.query(`UPDATE app_settings SET value = '{"intervalle_min": 0}' WHERE key = 'recalcul_wilaya'`);
    (await import('../src/services/settings')).invalidateSettings();
    const fid = (await pool.query(`SELECT id FROM risk_factors WHERE code = 'pente_deg'`)).rows[0].id;
    const before = (await pool.query(`SELECT "values" FROM factor_grids WHERE factor_id = $1`, [fid])).rows[0].values;
    const p = path.join(os.tmpdir(), `relief_recalc_${Date.now()}.tif`);
    const { science: sci } = await import('../src/services/science');
    // crête plus raide et décalée : les pentes de la wilaya changent
    await sci('/terrain/synthetic-dem', { path: p, lon0: fire.lon, lat0: fire.lat, size: 801, ridge_lon: fire.lon - 0.04 });
    const up = await request(app).post('/api/referentiels/mnt').set(auth('wilaya15')).field('kind', 'mnt').attach('file', fs.readFileSync(p), 'mnt_w15_v2.tif');
    expect(up.status).toBe(201);
    const pend = (await pool.query(`SELECT statut, wilayas_a_recalculer w FROM risk_factors WHERE id = $1`, [fid])).rows[0];
    expect(pend.statut).toBe('calcule');
    expect(pend.w).toContain(15);
    const r = await request(app).post('/api/eclosion/recalcul-wilaya').set(auth('wilaya15')).send({ attendre: true });
    const fac = r.body.etapes.find((e: any) => e.nom === 'facteurs').detail.find((x: any) => x.facteur.match(/Pente/));
    expect(fac.statut).toBe('mis_a_jour');
    const after = (await pool.query(`SELECT "values" FROM factor_grids WHERE factor_id = $1`, [fid])).rows[0].values;
    const wil = (await pool.query(`SELECT wilayas FROM model_grid_wilayas LIMIT 1`)).rows[0].wilayas as number[];
    const changed = after.map((v: any, i: number) => (v !== before[i] ? i : -1)).filter((i: number) => i >= 0);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.every((i: number) => wil[i] === 15)).toBe(true);
  });
});
