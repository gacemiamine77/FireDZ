/**
 * Outil en ligne de commande de la base :
 *   migrate            applique les migrations SQL de database/migrations (une seule fois chacune)
 *   seed               référentiels + paramètres + jeu de DÉMONSTRATION
 *   reset              supprime tout, puis migrate + seed (développement uniquement)
 *   deploy             hébergement : migrate ; si la base est vide, seed (démo si SEED_DEMO=true) et
 *                      création du premier administrateur (ADMIN_EMAIL / ADMIN_PASSWORD)
 *   import-boundaries  <fichier.geojson> [wilayas|communes] : import des limites administratives officielles
 *   load-referentiels  [--force] : (re)charge communes, frontière et limites OSM fournies dans data/referentiels
 */
import fs from 'node:fs';
import path from 'node:path';
import { pool } from './pool';

function findDatabaseDir() {
  let dir = process.cwd();
  for (let i = 0; i < 5; i++) {
    const cand = path.join(dir, 'database');
    if (fs.existsSync(path.join(cand, 'migrations'))) return cand;
    dir = path.dirname(dir);
  }
  throw new Error('Dossier database/ introuvable');
}

export async function migrate() {
  const dir = path.join(findDatabaseDir(), 'migrations');
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(fs.readFileSync(path.join(dir, f), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      await client.query('COMMIT');
      console.log(`  ✔ migration ${f}`);
    } catch (e) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${f} : ${(e as Error).message}`);
    } finally {
      client.release();
    }
  }
}

export async function seed({ demo = true } = {}) {
  const dir = path.join(findDatabaseDir(), 'seed');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await pool.query(fs.readFileSync(path.join(dir, f), 'utf8'));
    console.log(`  ✔ seed ${f}`);
  }
  const { loadAdminBoundaries } = await import('../referentiels/admin');
  const ref = await loadAdminBoundaries();
  if (ref.charge) console.log(`  ✔ référentiels : ${ref.communes} communes, ${ref.wilayas_limites} limites de wilayas, frontière nationale (OpenStreetMap via geoBoundaries)`);
  await pool.query(`SELECT refresh_wilaya_territories()`);
  if (demo) {
    const { seedDemo } = await import('./demoSeed');
    await seedDemo();
  }
}

export async function reset() {
  // Garde-fou : « reset » efface tout. Refusé sur une base distante (Neon, Render…) sauf RESET_REMOTE_OK=oui.
  const host = (() => { try { return new URL(process.env.DATABASE_URL ?? '').hostname; } catch { return ''; } })();
  if (host && !['localhost', '127.0.0.1', '::1', 'postgres', 'db'].includes(host) && process.env.RESET_REMOTE_OK !== 'oui')
    throw new Error(`reset refusé sur la base distante « ${host} » (cela effacerait toutes les données). Pour forcer : RESET_REMOTE_OK=oui`);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  await seed();
}

async function importBoundaries(file: string, level: 'wilayas' | 'communes') {
  const fc = JSON.parse(fs.readFileSync(file, 'utf8'));
  let n = 0;
  for (const f of fc.features ?? []) {
    const p = f.properties ?? {};
    const g = JSON.stringify(f.geometry);
    if (level === 'wilayas') {
      const code = Number(p.code ?? p.CODE ?? p.wilaya_code ?? p.ADM1_PCODE?.replace(/\D/g, ''));
      if (!code) continue;
      const r = await pool.query(
        `UPDATE wilayas SET geom = ST_Multi(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($2),4326))), geom_source = $3 WHERE code = $1`,
        [code, g, path.basename(file)]);
      n += r.rowCount ?? 0;
    } else {
      await pool.query(
        `INSERT INTO communes (code, wilaya_code, nom_fr, nom_ar, geom) VALUES ($1,$2,$3,$4, ST_Multi(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($5),4326))))
         ON CONFLICT (code) DO UPDATE SET geom = EXCLUDED.geom, nom_fr = EXCLUDED.nom_fr`,
        [String(p.code ?? p.CODE), Number(p.wilaya_code ?? p.WILAYA) || null, p.nom_fr ?? p.nom ?? p.NAME ?? '?', p.nom_ar ?? null, g]);
      n++;
    }
  }
  await pool.query(`SELECT refresh_wilaya_territories()`);
  console.log(`  ✔ ${n} entité(s) importée(s) dans ${level} ; territoires et voisines recalculés`);
}

/** Démarrage sur un hébergeur sans console (ex. Render gratuit) : tout ce qui est nécessaire, sans jamais effacer. */
export async function deploy() {
  await migrate();
  const empty = !(await pool.query(`SELECT 1 FROM wilayas LIMIT 1`)).rowCount;
  if (empty) {
    console.log('  … base vide : chargement des référentiels' + (process.env.SEED_DEMO === 'true' ? ' et du jeu de DÉMONSTRATION' : ''));
    await seed({ demo: process.env.SEED_DEMO === 'true' });
  }
  if (!(await pool.query(`SELECT 1 FROM wilaya_territories LIMIT 1`)).rowCount) await pool.query(`SELECT refresh_wilaya_territories()`);
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase(), pwd = process.env.ADMIN_PASSWORD;
  if (email && pwd) {
    if (pwd.length < 12) throw new Error('ADMIN_PASSWORD : 12 caractères minimum');
    const exists = (await pool.query(`SELECT 1 FROM users WHERE email = $1`, [email])).rowCount;
    if (!exists) {
      const bcrypt = (await import('bcryptjs')).default;
      await pool.query(`INSERT INTO users (email, password_hash, full_name, role) VALUES ($1,$2,'Administrateur national','admin_national')`, [email, await bcrypt.hash(pwd, 11)]);
      console.log(`  ✔ administrateur créé : ${email} (retirer ADMIN_PASSWORD des variables d'environnement ensuite)`);
    }
  }
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    if (cmd === 'migrate') await migrate();
    else if (cmd === 'seed') await seed({ demo: !args.includes('--no-demo') });
    else if (cmd === 'reset') await reset();
    else if (cmd === 'deploy') await deploy();
    else if (cmd === 'load-referentiels') console.log(await (await import('../referentiels/admin')).loadAdminBoundaries({ force: args.includes('--force') }));
    else if (cmd === 'import-boundaries') {
      if (!args[0]) throw new Error('Usage : import-boundaries <fichier.geojson> [wilayas|communes]');
      await importBoundaries(args[0], (args[1] as any) ?? 'wilayas');
    } else {
      console.log('Commandes : migrate | seed [--no-demo] | reset | load-referentiels [--force] | import-boundaries <fichier> [wilayas|communes]');
    }
  } catch (e) {
    console.error('✖', (e as Error).message, (e as any).where ?? '', process.env.DEBUG ? (e as Error).stack : '');
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && /cli\.(ts|js)$/.test(process.argv[1])) main();
