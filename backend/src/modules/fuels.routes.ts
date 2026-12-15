/**
 * Carte des combustibles déduite de l'occupation du sol.
 *   GET  /api/combustibles          réglages, modèles de combustible disponibles, nomenclature
 *   PUT  /api/combustibles          réglages (source, correspondance classe → modèle, défaut)
 *   POST /api/combustibles/apercu   aperçu autour d'un point (lecture réelle de la source par le moteur)
 */
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError, parse } from '../api/http';
import { query } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { science, scienceAvailable, SCIENCE_REMOTE } from '../services/science';
import { getSetting, invalidateSettings } from '../services/settings';

export const fuelsRouter = Router();

const WORLDCOVER = {
  10: 'Couvert arboré', 20: 'Arbustes (maquis, garrigue)', 30: 'Prairies, herbacées', 40: 'Cultures', 50: 'Bâti',
  60: 'Sol nu, végétation clairsemée', 70: 'Neige et glace', 80: 'Eau permanente', 90: 'Zones humides herbacées', 95: 'Mangroves', 100: 'Mousses et lichens',
};

fuelsRouter.get('/', requirePerm('fires.read'), ah(async (_req, res) => {
  let modeles: any[] | null = null;
  if (await scienceAvailable(SCIENCE_REMOTE ? 75_000 : 3000)) modeles = (await science<any>('/models')).fuels;
  res.json({ reglages: await getSetting('combustibles'), nomenclature: WORLDCOVER, modeles });
}));

const Code = z.string().regex(/^[A-Z]{1,3}\d{0,2}$/, 'code de modèle invalide');
const Body = z.object({
  occupation_sol: z.object({
    actif: z.boolean(), nom: z.string().min(1).max(120),
    source: z.string().min(5).max(500).refine((s) => s.includes('{tuile}'), 'la source doit contenir « {tuile} »'),
    attribution: z.string().max(400), correspondance: z.record(z.string().regex(/^\d{1,3}$/), Code.or(z.literal(''))),
    justification: z.record(z.string(), z.string().max(300)).default({}),
  }),
  defaut_hors_donnees: Code,
});

fuelsRouter.put('/', requirePerm('referentiels.manage'), ah(async (req, res) => {
  const b = parse(Body, req.body);
  if (await scienceAvailable(SCIENCE_REMOTE ? 75_000 : 3000)) {
    const known = new Set(((await science<any>('/models')).fuels as any[]).map((f) => f.code));
    const bad = [...Object.values(b.occupation_sol.correspondance), b.defaut_hors_donnees].filter((c) => c && !known.has(c));
    if (bad.length) throw new HttpError(400, `Modèle(s) de combustible inconnu(s) : ${[...new Set(bad)].join(', ')}`);
  }
  await query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('combustibles', $1, now())
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(b)]);
  invalidateSettings();
  await audit(req, 'settings.update', 'app_settings', 'combustibles', b);
  res.json(b);
}));

fuelsRouter.post('/apercu', requirePerm('fires.read'), ah(async (req, res) => {
  const b = parse(z.object({ lon: z.number().min(-20).max(20), lat: z.number().min(15).max(40), demi_cote_km: z.number().min(1).max(25).default(5),
    pas_m: z.number().min(20).max(500).default(100), source: z.string().optional(), correspondance: z.record(z.string(), z.string()).optional() }), req.body);
  if (!(await scienceAvailable(SCIENCE_REMOTE ? 75_000 : 3000))) throw new HttpError(503, 'Moteur scientifique arrêté : aperçu impossible');
  const st = await getSetting<any>('combustibles');
  try {
    res.json(await science('/fuels/preview', {
      lon: b.lon, lat: b.lat, demi_cote_km: b.demi_cote_km, pas_m: b.pas_m,
      source: b.source ?? st.occupation_sol.source, correspondance: b.correspondance ?? st.occupation_sol.correspondance,
    }, 120_000));
  } catch (e: any) {
    throw new HttpError(422, String(e.message ?? e));
  }
}));
