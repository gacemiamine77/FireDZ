// Démarre le moteur scientifique Python (FastAPI) s'il est installé ; sinon explique comment l'installer
// sans interrompre les autres services (la plateforme fonctionne sans, en mode dégradé).
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

const cwd = path.resolve('scientific');
const venvPy = process.platform === 'win32' ? path.join(cwd, '.venv', 'Scripts', 'python.exe') : path.join(cwd, '.venv', 'bin', 'python');
const candidates = [fs.existsSync(venvPy) ? venvPy : null, 'python3', 'python'].filter(Boolean);
const mode = process.argv[2] ?? 'run';

let py = null;
let pyVersion = '';
for (const c of candidates) {
  const r = spawnSync(c, ['--version'], { encoding: 'utf8' });
  // Sous Windows, « python3 » peut être un raccourci vers le Microsoft Store qui n'affiche pas de version
  const v = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  if (r.status === 0 && /^Python 3\.\d+/.test(v)) { py = c; pyVersion = v; break; }
}
if (!py) {
  console.log('[science] Python 3.11 à 3.13 introuvable : moteur scientifique non démarré (simulations et IA risque indisponibles).');
  console.log('[science] Installer Python depuis https://www.python.org/downloads/ (cocher « Add python.exe to PATH »), puis : npm run science:setup');
  process.exit(0);
}
const usingVenv = py === venvPy;
if (mode === 'setup') {
  console.log(`[science] ${pyVersion} (${py})`);
  if (!fs.existsSync(venvPy)) {
    const v = spawnSync(py, ['-m', 'venv', '.venv'], { cwd, stdio: 'inherit' });
    if (v.status !== 0 || !fs.existsSync(venvPy)) {
      console.log('[science] Échec de création de l\'environnement virtuel scientific/.venv');
      process.exit(1);
    }
  }
  spawnSync(venvPy, ['-m', 'pip', 'install', '--upgrade', 'pip'], { cwd, stdio: 'inherit' });
  const r = spawnSync(venvPy, ['-m', 'pip', 'install', '-r', 'requirements.txt'], { cwd, stdio: 'inherit' });
  if (r.status !== 0) {
    console.log('[science] Installation incomplète. Si une bibliothèque (rasterio, netCDF4, lightgbm…) n\'a pas de version pour votre Python,');
    console.log('[science] utiliser Python 3.11, 3.12 ou 3.13 : supprimer scientific/.venv puis relancer npm run science:setup.');
  } else {
    console.log('[science] Installation terminée. Vérification : npm run science:check');
  }
  process.exit(r.status ?? 1);
}
if (mode === 'check') {
  const r = spawnSync(py, ['service/check.py'], { cwd, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
if (mode === 'test') {
  const r = spawnSync(py, ['-m', 'pytest', '-q', 'tests'], { cwd, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
const REQUIRED = ['fastapi', 'uvicorn', 'multipart', 'numpy', 'scipy', 'shapely', 'sklearn', 'xgboost', 'lightgbm', 'shap', 'joblib', 'pyproj', 'netCDF4', 'h5py', 'rasterio'];
// « import importlib » ne charge pas toujours importlib.util (selon la version de Python) : import explicite
const check = spawnSync(py, ['-c', `import importlib.util, sys
m = [x for x in ${JSON.stringify(REQUIRED)} if importlib.util.find_spec(x) is None]
print(','.join(m)); sys.exit(2 if m else 0)`], { cwd, encoding: 'utf8' });
if (check.status !== 0) {
  if (check.status === 2) console.log(`[science] Bibliothèques Python manquantes (${pyVersion}, ${usingVenv ? 'environnement scientific/.venv' : 'Python du système'}) : ${check.stdout.trim()}`);
  else console.log(`[science] Vérification des bibliothèques impossible (${pyVersion}) : ${(check.stderr || check.stdout).trim().split(/\r?\n/).pop()}`);
  console.log('[science] Le moteur scientifique (propagation, IA risque, MTG, champ de vision) N\'EST PAS démarré. Installer avec : npm run science:setup');
  process.exit(0);
}
console.log(`[science] ${pyVersion} – ${usingVenv ? 'environnement scientific/.venv' : 'Python du système'}`);
const port = process.env.SCIENCE_PORT ?? '8001';
const child = spawn(py, ['-m', 'uvicorn', 'service.app:app', '--host', '127.0.0.1', '--port', port], { cwd, stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 0));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
