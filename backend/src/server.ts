import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { createApp } from './app';
import { config } from './config';
import { initRealtime } from './realtime/io';
import { startScheduler, stopScheduler } from './scheduler/cycle';
import { startSatellitePoller, stopSatellitePoller } from './satellite/poller';
import { pool } from './database/pool';

const app = createApp();

// En production, le backend peut servir le frontend compilé (frontend/dist).
const staticDir = path.resolve(process.cwd(), '../frontend/dist');
if (process.env.NODE_ENV === 'production' && fs.existsSync(staticDir)) {
  app.use(express.static(staticDir));
  app.get(/^\/(?!api).*/, (_req, res) => res.sendFile(path.join(staticDir, 'index.html')));
}

const server = http.createServer(app);
initRealtime(server);

server.listen(config.port, async () => {
  console.log(`[api] http://localhost:${config.port}  (démo : ${config.demoMode ? 'activée' : 'désactivée'})`);
  try {
    await pool.query('SELECT 1');
  } catch (e: any) {
    console.error(`[api] Base de données inaccessible (${e.message}). Voir docs/installation.md`);
  }
  startScheduler();
  startSatellitePoller();
});

const shutdown = () => {
  stopScheduler();
  stopSatellitePoller();
  server.close(() => pool.end().then(() => process.exit(0)));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
