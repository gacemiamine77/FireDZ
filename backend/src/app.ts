import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import path from 'node:path';
import fs from 'node:fs';
import { ah, errorHandler, HttpError } from './api/http';
import { config } from './config';
import { one } from './database/pool';
import { requireAuth, requirePerm } from './middleware/auth';
import { authRouter } from './modules/auth.routes';
import { alertsRouter } from './modules/alerts.routes';
import { missionsRouter } from './modules/missions.routes';
import { resourcesRouter } from './modules/resources.routes';
import { satelliteRouter } from './modules/satellite.routes';
import { satelliteNrtRouter } from './modules/satelliteNrt.routes';
import { referentielsRouter } from './modules/referentiels.routes';
import { populationRouter } from './modules/population.routes';
import { apiKeysRouter, machineRouter, telemetryRouter } from './modules/telemetry.routes';
import { forecastsRouter } from './modules/forecasts.routes';
import { synopRouter } from './modules/synop.routes';
import { fuelsRouter } from './modules/fuels.routes';
import { occurrenceRouter } from './modules/occurrence.routes';
import { publicRouter } from './modules/public.routes';
import { firesRouter } from './modules/fires.routes';
import { layersRouter, LAYER_NAMES } from './modules/layers.routes';
import { dashboardRouter } from './modules/dashboard.routes';
import { adminRouter } from './modules/admin.routes';
import { demoRouter } from './modules/demo.routes';
import { runCycle } from './scheduler/cycle';
import { riskRouter } from './modules/risk.routes';
import { simulationsRouter } from './modules/simulations.routes';
import { historyRouter } from './modules/history.routes';
import { noticesRouter } from './modules/notices.routes';
import { mobileRouter } from './modules/mobile.routes';
import { preventionRouter, suiviRouter } from './modules/prevention.routes';
import { scienceAvailable, SCIENCE_URL } from './services/science';

export function createApp() {
  const app = express();
  // Derrière un hébergeur (Render, Nginx…) : TRUST_PROXY=1 pour que l'adresse IP réelle soit utilisée (limites de débit)
  const tp = process.env.TRUST_PROXY;
  app.set('trust proxy', tp === undefined ? 'loopback' : /^\d+$/.test(tp) ? Number(tp) : tp === 'true' ? true : tp);
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'same-site' },
    // Politique de sécurité adaptée à l'interface web servie par ce même serveur (fonds de carte externes, OpenLayers)
    contentSecurityPolicy: { directives: {
      'default-src': ["'self'"],
      'img-src': ["'self'", 'data:', 'blob:', 'https://*.tile.openstreetmap.org', 'https://tile.openstreetmap.org', 'https://*.tile.opentopomap.org', 'https://server.arcgisonline.com'],
      'style-src': ["'self'", "'unsafe-inline'"],
      'script-src': ["'self'"],
      'worker-src': ["'self'", 'blob:'],
      'connect-src': ["'self'", 'ws:', 'wss:'],
      'font-src': ["'self'", 'data:'],
      'object-src': ["'none'"],
      'frame-ancestors': ["'self'"],
    } },
  }));
  app.use(cors({ origin: config.corsOrigin }));
  app.use(compression()); // couches GeoJSON volumineuses (communes) : ÷ 5 à 10 en transfert
  app.use(express.json({ limit: '5mb' }));

  app.get('/api/health', ah(async (_req, res) => {
    const db = await one(`SELECT now() AS now, postgis_lib_version() AS postgis`).catch((e) => ({ error: e.message }));
    res.json({ status: 'ok', db, demoMode: config.demoMode, layers: LAYER_NAMES, science: { url: SCIENCE_URL, disponible: await scienceAvailable() } });
  }));

  app.use('/api/public', publicRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/mobile', mobileRouter); // jetons push publics, puis authentification interne au routeur

  // Tout ce qui suit nécessite une authentification
  app.use('/api/telemetry', machineRouter); // clés d'API machine (stations automatiques, passerelles drones)
  app.use('/api', requireAuth);
  app.use('/api/alerts', alertsRouter);
  app.use('/api/missions', missionsRouter);
  app.use('/api/resources', resourcesRouter);
  app.use('/api/satellite-nrt', satelliteNrtRouter);
  app.use('/api/referentiels', referentielsRouter);
  app.use('/api/population', populationRouter);
  app.use('/api/telemetry', telemetryRouter);
  app.use('/api/admin/api-keys', apiKeysRouter);
  app.use('/api/satellite', satelliteRouter);
  app.use('/api/fires', firesRouter);
  app.use('/api/layers', layersRouter);
  app.use('/api/dashboard', dashboardRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/demo', demoRouter);
  app.use('/api/risk', riskRouter);
  app.use('/api/prevention', preventionRouter);
  app.use('/api/suivi', suiviRouter);
  app.use('/api/previsions', forecastsRouter);
  app.use('/api/synop', synopRouter);
  app.use('/api/combustibles', fuelsRouter);
  app.use('/api/eclosion', occurrenceRouter);
  app.use('/api/simulations', simulationsRouter);
  app.use('/api/history', historyRouter);
  app.use('/api/notices', noticesRouter);

  app.post('/api/scheduler/run', requirePerm('settings.manage'), ah(async (_req, res) => {
    res.json(await runCycle(new Date(), true));
  }));

  // Photos des signalements : réservées au personnel authentifié
  app.get('/api/media/reports/:file', requirePerm('alerts.read'), (req, res, next) => {
    const f = path.basename(req.params.file);
    const p = path.join(config.uploadDir, 'reports', f);
    if (!fs.existsSync(p)) return next(new HttpError(404, 'Fichier introuvable'));
    res.sendFile(p);
  });

  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Route inconnue')));

  // Interface web compilée (frontend/dist) servie par le même serveur en production : une seule adresse,
  // pas de CORS, Socket.IO sur la même origine. WEB_DIR permet d'indiquer un autre dossier.
  const webDir = [process.env.WEB_DIR, path.resolve(process.cwd(), '../frontend/dist'), path.resolve(process.cwd(), 'frontend/dist')]
    .find((d) => d && fs.existsSync(path.join(d, 'index.html')));
  if (webDir) {
    app.use(express.static(webDir, { index: false, maxAge: '7d', setHeaders: (res, f) => { if (f.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); } }));
    app.get(/^\/(?!api\/|socket\.io\/).*/, (_req, res) => res.sendFile(path.join(webDir, 'index.html')));
  }
  app.use(errorHandler);
  return app;
}
