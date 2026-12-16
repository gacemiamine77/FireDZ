/**
 * Observations SYNOP (stations synoptiques du réseau OMM, ex. ONM) – voir integrations/synop.ts.
 *   GET  /api/synop/etat          état : réglages, dernière récupération, stations reliées, derniers messages
 *   PUT  /api/synop/reglages      réglages (activation, service, fréquence)
 *   POST /api/synop/recuperer     récupération immédiate
 *   POST /api/synop/import        import d'un texte de messages (lignes Ogimet ou bulletin « AAXX … = »)
 */
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError, parse } from '../api/http';
import { requireAnyPerm, requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { one, query } from '../database/pool';
import { getSetting, invalidateSettings } from '../services/settings';
import { fetchSynop, ingestSynop, parseBulletin, parseOgimet, type SynopSettings } from '../integrations/synop';

export const synopRouter = Router();

synopRouter.get('/etat', requirePerm('resources.read'), ah(async (_req, res) => {
  res.json({
    reglages: await getSetting<SynopSettings>('observations_synop'),
    connecteur: await one(`SELECT * FROM connector_status WHERE name = 'SYNOP'`),
    stations: await query(
      `SELECT s.id, s.code, s.nom, s.wmo_id, s.wilaya_code, r.observed_at dernier_message, r.raw dernier_brut,
              (SELECT count(*)::int FROM synop_reports x WHERE x.station_id = s.id AND x.observed_at > now() - interval '24 hours') messages_24h
         FROM weather_stations s
         LEFT JOIN LATERAL (SELECT observed_at, raw FROM synop_reports WHERE station_id = s.id ORDER BY observed_at DESC LIMIT 1) r ON true
        WHERE s.wmo_id IS NOT NULL ORDER BY s.wmo_id`),
  });
}));

synopRouter.put('/reglages', requirePerm('settings.manage'), ah(async (req, res) => {
  const b = parse(z.object({ actif: z.boolean(), url: z.string().url(), intervalle_h: z.number().int().min(1).max(24), fenetre_h: z.number().int().min(6).max(72) }), req.body);
  await query(`INSERT INTO app_settings (key, value) VALUES ('observations_synop', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [b]);
  invalidateSettings();
  await audit(req, 'synop.settings', 'app_settings', 'observations_synop', b);
  res.json(b);
}));

synopRouter.post('/recuperer', requirePerm('settings.manage'), ah(async (req, res) => {
  const { connector } = await import('../scheduler/cycle');
  const r = await connector('SYNOP', true, () => fetchSynop(new Date()));
  await audit(req, 'synop.fetch', 'synop_reports', null, r);
  if (r.status === 'error') throw new HttpError(502, `Récupération SYNOP impossible : ${r.detail}`);
  res.json(r.detail);
}));

synopRouter.post('/import', requireAnyPerm('observations.create', 'imports.run'), ah(async (req, res) => {
  const now = new Date();
  const b = parse(z.object({ texte: z.string().min(10).max(2_000_000), annee: z.number().int().min(2000).max(2100).default(now.getUTCFullYear()),
    mois: z.number().int().min(1).max(12).default(now.getUTCMonth() + 1) }), req.body);
  const items = /^\d{5},\d{4},/m.test(b.texte) ? parseOgimet(b.texte) : parseBulletin(b.texte, b.annee, b.mois);
  if (!items.length) throw new HttpError(400, 'Aucun message SYNOP reconnu (lignes Ogimet « 60520,2026,12,16,12,00,AAXX … » ou bulletin « AAXX 16121 60520 … = »)');
  const future = items.filter((x) => x.at.getTime() > now.getTime() + 3600_000);
  if (future.length) throw new HttpError(400, `${future.length} message(s) datés dans le futur : vérifier l'année et le mois indiqués`);
  const r = await ingestSynop(items, 'import');
  await audit(req, 'synop.import', 'synop_reports', null, { ...r, messages: items.length });
  res.json(r);
}));
