// Sauvegarde PostgreSQL au format custom (pg_dump -Fc) dans backups/, horodatée.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const envFile = path.resolve('.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/fire_dz';
fs.mkdirSync('backups', { recursive: true });
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const name = new URL(url).pathname.slice(1);
const out = path.join('backups', `${name}_${stamp}.dump`);
try {
  execFileSync('pg_dump', ['-Fc', '-f', out, url], { stdio: 'inherit' });
  console.log(`Sauvegarde créée : ${out} (${(fs.statSync(out).size / 1024).toFixed(0)} Kio)`);
  console.log('Pensez à sauvegarder aussi le dossier des photos (UPLOAD_DIR).');
} catch {
  console.error('Échec : pg_dump doit être installé et accessible dans le PATH.');
  process.exit(1);
}
