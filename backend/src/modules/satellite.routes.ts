import { geomCond, scopeOf } from '../services/territory';
import { Router } from 'express';
import multer from 'multer';
import { ah, HttpError } from '../api/http';
import { query } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { ingestDetections, parseFirmsCsv } from '../integrations/firms';

export const satelliteRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

satelliteRouter.get(
  '/',
  requirePerm('alerts.read'),
  ah(async (req, res) => {
    const hours = Math.min(24 * 14, Number(req.query.hours ?? 48));
    const sp: unknown[] = [hours];
    const sc = geomCond(await scopeOf(req), 'geom', sp);
    res.json(await query(
      `SELECT id, source, satellite, sensor, observed_at, received_at, ST_X(geom) lon, ST_Y(geom) lat, confidence, confidence_norm,
              brightness_k, frp_mw, pixel_size_m, in_forest, alert_id, is_demo
         FROM satellite_detections WHERE observed_at > now() - make_interval(hours => $1) AND ${sc} ORDER BY observed_at DESC LIMIT 2000`,
      sp));
  }),
);

/** Import d'un fichier CSV au format FIRMS (téléchargé manuellement depuis le site FIRMS par exemple). */
satelliteRouter.post(
  '/import-firms-csv',
  requirePerm('imports.run'),
  upload.single('file'),
  ah(async (req, res) => {
    if (!req.file) throw new HttpError(400, 'Fichier CSV manquant (champ "file")');
    const dets = parseFirmsCsv(req.file.buffer.toString('utf8'), `FICHIER_${(req.body.source || 'FIRMS').toString().slice(0, 40)}`);
    if (!dets.length) throw new HttpError(400, 'Aucune détection lisible : vérifier le format FIRMS (colonnes latitude, longitude, acq_date, acq_time…)');
    const report = await ingestDetections(dets, req.body.demo === 'true');
    await audit(req, 'satellite.import_csv', 'satellite', null, report);
    res.json(report);
  }),
);
