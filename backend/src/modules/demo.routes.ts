/**
 * Mode démonstration : injecte un scénario FICTIF de détection multi-sources afin de tester
 * la chaîne corrélation → qualification → vérification sans connexion externe.
 * Toutes les données produites portent is_demo = true.
 */
import { Router } from 'express';
import { z } from 'zod';
import { destinationPoint, lookoutLocationUncertaintyM } from '@fdz/shared';
import { ah, HttpError, parse } from '../api/http';
import { config } from '../config';
import { one } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { ingestObservation } from '../alerts/engine';
import { ingestDetections } from '../integrations/firms';

export const demoRouter = Router();

export async function runMultiSourceScenario(opts: { userId?: string | null; lookoutCode?: string } = {}) {
  const post = await one(
    `SELECT id, code, nom, ST_X(geom) lon, ST_Y(geom) lat FROM lookout_posts WHERE is_demo = true
      ${opts.lookoutCode ? 'AND code = $1' : ''} ORDER BY random() LIMIT 1`,
    opts.lookoutCode ? [opts.lookoutCode] : [],
  );
  if (!post) throw new HttpError(409, 'Aucun poste de vigie de démonstration : lancer « npm run db:seed »');
  const now = Date.now();
  const az = Math.round(Math.random() * 359);
  const distKm = 4 + Math.round(Math.random() * 5);
  const fire = destinationPoint({ lon: post.lon, lat: post.lat }, az, distKm * 1000);
  const jitter = (m: number) => destinationPoint(fire, Math.random() * 360, Math.random() * m);
  const steps: any[] = [];

  // 1. Vigie : fumée (T-18 min)
  const pVig = destinationPoint({ lon: post.lon, lat: post.lat }, az + 2, distKm * 1000 * 1.1);
  steps.push(await ingestObservation({
    sourceType: 'vigie', sourceRef: post.id, observedAt: new Date(now - 18 * 60000), lon: pVig.lon, lat: pVig.lat,
    uncertaintyM: lookoutLocationUncertaintyM(distKm * 1000), confidence: 0.8,
    description: `[DÉMO] ${post.nom} : fumée à ${az + 2}°, ~${(distKm * 1.1).toFixed(1)} km`, payload: { scenario: true },
    createdBy: opts.userId ?? null, isDemo: true,
  }));
  // 2. Citoyen (T-12 min)
  const pCit = jitter(1200);
  steps.push(await ingestObservation({
    sourceType: 'citoyen', observedAt: new Date(now - 12 * 60000), lon: pCit.lon, lat: pCit.lat, uncertaintyM: 2000, confidence: 0.5,
    description: '[DÉMO] Signalement public : fumée et flammes visibles depuis la route', payload: { scenario: true }, isDemo: true,
  }));
  // 3. Caméra thermique (T-8 min)
  const cam = await one(
    `SELECT id, nom FROM cameras WHERE is_demo = true AND camera_type <> 'visible'
        AND ST_DWithin(geom::geography, ST_SetSRID(ST_MakePoint($1,$2),4326)::geography, range_km * 1000)
      ORDER BY geom <-> ST_SetSRID(ST_MakePoint($1,$2),4326) LIMIT 1`, [fire.lon, fire.lat]);
  const pCam = jitter(300);
  steps.push(await ingestObservation({
    sourceType: 'camera_thermique', sourceRef: cam?.id ?? null, observedAt: new Date(now - 8 * 60000), lon: pCam.lon, lat: pCam.lat,
    uncertaintyM: 400, confidence: 0.85, description: `[DÉMO] ${cam?.nom ?? 'Caméra thermique'} : anomalie thermique`, payload: { scenario: true }, isDemo: true,
  }));
  // 4. VIIRS (T-3 min) – passe par l'adaptateur satellite réel
  const pSat = jitter(200);
  const d = new Date(now - 3 * 60000);
  const sat = await ingestDetections([{
    source: 'DEMO_VIIRS', externalId: `demo_${now}`, satellite: 'N20', sensor: 'VIIRS', observedAt: d, lon: pSat.lon, lat: pSat.lat,
    confidenceRaw: 'n', confidenceNorm: 0.6, brightnessK: 341.2, frpMw: 18.4, pixelSizeM: 375, daynight: 'D',
  }], true);
  const alert = await one('SELECT id, code, observation_count, priority_score, priority_level, status FROM alerts WHERE id = $1', [steps[0].alertId]);
  return { lookout: post.code, alert, steps, satellite: sat, distinctAlerts: new Set(steps.map((s) => s.alertId)).size };
}

demoRouter.post(
  '/scenario',
  requirePerm('demo.run'),
  ah(async (req, res) => {
    if (!config.demoMode) throw new HttpError(403, 'Mode démonstration désactivé (DEMO_MODE=false)');
    const b = parse(z.object({ lookoutCode: z.string().optional() }), req.body ?? {});
    const r = await runMultiSourceScenario({ userId: req.user!.id, lookoutCode: b.lookoutCode });
    await audit(req, 'demo.scenario', 'alert', r.alert?.id ?? null, { distinctAlerts: r.distinctAlerts });
    res.status(201).json(r);
  }),
);

demoRouter.get('/status', ah(async (_req, res) => {
  const r = await one(`SELECT (SELECT COUNT(*) FROM alerts WHERE is_demo) alerts, (SELECT COUNT(*) FROM weather_stations WHERE is_demo) stations,
                              (SELECT COUNT(*) FROM fires WHERE is_demo) fires`);
  res.json({ demoMode: config.demoMode, ...r });
}));

