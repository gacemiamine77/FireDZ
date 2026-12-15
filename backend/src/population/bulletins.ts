/**
 * Bulletins de danger d'incendie par wilaya, destinés à la population.
 *  - générés automatiquement à partir de la dernière carte de danger météorologique (FWI) ;
 *  - niveau d'une wilaya = classe du 90ᵉ centile du FWI de ses cellules (« au moins 10 % du territoire
 *    atteint ce niveau ») ; seuils de classes EFFIS non calibrés pour l'Algérie (indiqué au public) ;
 *  - JAMAIS diffusés sans validation par une personne habilitée (permission notices.approve) ;
 *  - après validation : un message public par wilaya au niveau ≥ seuil, poussé aux téléphones qui suivent la wilaya.
 * Ce n'est pas une prévision : le danger est calculé avec la météo observée du jour (aucune prévision ONM intégrée).
 */
import { inNationalMask, cellCenter, NATIONAL_GRID, zoneDangerLevel, DANGER_LEVELS_FR, DANGER_LEVELS_AR, type GridDef } from '@fdz/shared';
import { one, query, tx } from '../database/pool';
import { getSetting } from '../services/settings';
import { publishNotice } from '../modules/notices.routes';

interface BulletinSettings {
  generation_automatique: boolean;
  statistique: 'p90' | 'p75' | 'max' | 'moyenne';
  niveau_notification_min: number;
}

let cellIndexCache: { key: string; map: Map<number, number>; approx: boolean } | null = null;

/** Rattachement des cellules de la grille nationale aux wilayas (via les communes, sinon chef-lieu le plus proche). */
export async function cellWilayaIndex(g: GridDef = NATIONAL_GRID) {
  const n = await one(`SELECT count(*)::int n, max(id)::int m FROM communes WHERE geom IS NOT NULL`);
  const key = `${g.ncols}x${g.nrows}:${n.n}:${n.m}`;
  if (cellIndexCache?.key === key) return cellIndexCache;
  const idx: number[] = [], xs: number[] = [], ys: number[] = [];
  for (let r = 0; r < g.nrows; r++) for (let c = 0; c < g.ncols; c++) {
    const { lon, lat } = cellCenter(g, r, c);
    if (inNationalMask(lon, lat)) { idx.push(r * g.ncols + c); xs.push(lon); ys.push(lat); }
  }
  const approx = n.n === 0;
  const rows = await query(
    approx
      ? `SELECT t.i, (SELECT w.code FROM wilayas w ORDER BY w.chef_lieu <-> ST_SetSRID(ST_MakePoint(t.x,t.y),4326) LIMIT 1) AS code
           FROM unnest($1::int[], $2::float8[], $3::float8[]) AS t(i, x, y)`
      : `SELECT t.i, (SELECT c.wilaya_code FROM communes c WHERE c.geom IS NOT NULL AND ST_Intersects(c.geom, ST_SetSRID(ST_MakePoint(t.x,t.y),4326)) LIMIT 1) AS code
           FROM unnest($1::int[], $2::float8[], $3::float8[]) AS t(i, x, y)`,
    [idx, xs, ys]);
  const map = new Map<number, number>();
  for (const r of rows) if (r.code) map.set(r.i, r.code);
  cellIndexCache = { key, map, approx };
  return cellIndexCache;
}

const PCT: Record<string, number> = { p90: 0.9, p75: 0.75, max: 1 };

export async function generateBulletin(mapId?: number) {
  const s = await getSetting<BulletinSettings>('risk_bulletins');
  const m = mapId
    ? await one(`SELECT *, valid_date::text AS jour FROM risk_maps WHERE id = $1 AND kind = 'danger'`, [mapId])
    : await one(`SELECT *, valid_date::text AS jour FROM risk_maps WHERE kind = 'danger' ORDER BY valid_date DESC, id DESC LIMIT 1`);
  if (!m) throw new Error('Aucune carte de danger : calculer le FWI puis la carte de danger.');
  const exists = await one(`SELECT id, status FROM risk_bulletins WHERE map_id = $1`, [m.id]);
  if (exists) return { id: exists.id as number, deja: true };
  const { map: cells, approx } = await cellWilayaIndex(m.grid);
  const vals = m.values as (number | null)[];
  const breaks = m.classes.breaks as number[];
  const per = new Map<number, number[]>();
  for (const [i, code] of cells) {
    const v = vals[i];
    if (v === null || v === undefined) continue;
    if (!per.has(code)) per.set(code, []);
    per.get(code)!.push(v);
  }
  const wil = await query(`SELECT code, nom_fr, nom_ar FROM wilayas ORDER BY code`);
  const niveaux = wil.map((w) => {
    const v = per.get(w.code) ?? [];
    if (!v.length) return { code: w.code, nom: w.nom_fr, nom_ar: w.nom_ar, niveau: null, cellules: 0 };
    const r = s.statistique === 'moyenne'
      ? zoneDangerLevel([v.reduce((a, b) => a + b, 0) / v.length], breaks, 1)!
      : zoneDangerLevel(v, breaks, PCT[s.statistique] ?? 0.9)!;
    return { code: w.code, nom: w.nom_fr, nom_ar: w.nom_ar, niveau: r.level, fwi_stat: Math.round(r.stat * 10) / 10,
      fwi_max: Math.round(Math.max(...v) * 10) / 10, cellules: v.length };
  });
  const methode = `Indice FWI (météo observée du ${m.jour}), ${s.statistique === 'moyenne' ? 'moyenne' : `${Math.round((PCT[s.statistique] ?? 0.9) * 100)}ᵉ centile`} des cellules de ~5 km de chaque wilaya ; seuils de classes européens (EFFIS) non calibrés pour l'Algérie${approx ? ' ; wilayas approximées par le chef-lieu le plus proche (limites non chargées)' : ''}. Ce n'est pas une prévision.`;
  const r = await one(
    `INSERT INTO risk_bulletins (valid_date, map_id, niveaux, methode, is_demo) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [m.valid_date, m.id, JSON.stringify(niveaux), methode, m.is_demo]);
  return { id: r.id as number, deja: false };
}

export async function approveBulletin(id: number, userId: string) {
  const s = await getSetting<BulletinSettings & { niveaux_fr?: string[] }>('risk_bulletins');
  const guidance = await getSetting<any>('public_guidance');
  const b = await one(`SELECT *, valid_date::text AS jour FROM risk_bulletins WHERE id = $1`, [id]);
  if (!b) throw Object.assign(new Error('Bulletin introuvable'), { status: 404 });
  if (b.status !== 'attente_validation') throw Object.assign(new Error(`Bulletin ${b.status}`), { status: 409 });
  const noticeIds: number[] = [];
  await tx(async (c) => {
    // un seul bulletin publié par jour : le précédent est remplacé et ses messages retirés
    const old = await c.query(`UPDATE risk_bulletins SET status = 'remplacee' WHERE status = 'publiee' AND valid_date = $1 RETURNING id`, [b.valid_date]);
    for (const o of old.rows) await c.query(`UPDATE notifications SET status = 'retiree', expires_at = now() WHERE bulletin_id = $1 AND status = 'publiee'`, [o.id]);
    await c.query(`UPDATE risk_bulletins SET status = 'publiee', approved_by = $2, approved_at = now() WHERE id = $1`, [id, userId]);
    // Fin du jour du bulletin ; si celui-ci est validé après coup (le matin, avec la carte de la veille,
    // le FWI du jour n'existant qu'après l'observation de midi), le message reste visible jusqu'à la fin de la journée en cours.
    const todayDz = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Algiers' }).format(new Date());
    const expires = `${String(b.jour) > todayDz ? b.jour : todayDz}T23:59:00+01:00`;
    for (const z of b.niveaux as any[]) {
      if (z.niveau == null || z.niveau < s.niveau_notification_min) continue;
      const lvlFr = DANGER_LEVELS_FR[z.niveau], lvlAr = DANGER_LEVELS_AR[z.niveau];
      const adv = guidance.niveaux?.[z.niveau] ?? { fr: [], ar: [] };
      const r = await c.query(
        `INSERT INTO notifications (audience, status, level, title, body, title_ar, body_ar, wilaya_code, recommended_actions, expires_at,
                                    source, created_by, approved_by, approved_at, channels, bulletin_id, is_demo)
         VALUES ('public','publiee',$1,$2,$3,$4,$5,$6,$7,$8,'Bulletin de danger d''incendie (validé)',$9,$9,now(),ARRAY['in_app','push'],$10,$11) RETURNING id`,
        [z.niveau >= 4 ? 'alerte' : 'vigilance', `Danger d'incendie ${lvlFr.toLowerCase()} – ${z.nom}`,
         `Conditions favorables aux incendies aujourd'hui dans la wilaya de ${z.nom}. ${adv.fr.join(' ')}`,
         `خطر حرائق ${lvlAr} – ${z.nom_ar ?? z.nom}`, `ظروف مواتية لاندلاع الحرائق اليوم في ولاية ${z.nom_ar ?? z.nom}. ${adv.ar.join(' ')}`,
         z.code, adv.fr, expires, userId, id, b.is_demo]);
      noticeIds.push(r.rows[0].id);
    }
  });
  let destinataires = 0;
  const statuts = new Set<string>();
  for (const nid of noticeIds) {
    const d = await publishNotice(nid);
    destinataires += d.push_destinataires ?? 0;
    statuts.add(d.push);
  }
  const delivery = { messages: noticeIds.length, push: [...statuts].join(', ') || 'aucun', destinataires };
  await query(`UPDATE risk_bulletins SET delivery = $2 WHERE id = $1`, [id, JSON.stringify(delivery)]);
  return delivery;
}

/** Dernier bulletin publié (ou null) – vue publique. */
export async function publicBulletin(wilayas: number[] | null) {
  const b = await one(`SELECT id, valid_date::text AS jour, niveaux, methode, approved_at, is_demo FROM risk_bulletins WHERE status = 'publiee'
                        ORDER BY risk_bulletins.valid_date DESC, approved_at DESC LIMIT 1`);
  if (!b) return { bulletin: null, niveaux: [] };
  const niveaux = (b.niveaux as any[]).filter((z) => !wilayas?.length || wilayas.includes(z.code)).map((z) => ({
    code: z.code, nom: z.nom, nom_ar: z.nom_ar, niveau: z.niveau,
    libelle_fr: z.niveau == null ? 'Non évalué' : DANGER_LEVELS_FR[z.niveau], libelle_ar: z.niveau == null ? 'غير مقيم' : DANGER_LEVELS_AR[z.niveau],
  }));
  return { bulletin: { id: b.id, date: b.jour, valide_le: b.approved_at, methode: b.methode, is_demo: b.is_demo }, niveaux };
}
