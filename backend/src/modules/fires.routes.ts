import { geomCond, isUuid, scopeOf, territoryParam, wilayaCond, decisionWilaya, assertVisible } from '../services/territory';
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError, pagination, parse } from '../api/http';
import { one, query, tx } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { emit } from '../realtime/io';
import { setAlertStatus } from '../alerts/engine';

export const firesRouter = Router();
firesRouter.param('id', territoryParam(`SELECT wilaya_code w FROM fires WHERE id::text = $1`, 'Incendie'));

firesRouter.get(
  '/',
  requirePerm('fires.read'),
  ah(async (req, res) => {
    const { pageSize, offset, page } = pagination(req.query);
    const params: unknown[] = [];
    const where: string[] = [];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (req.query.status) add('f.status = ANY(?::fire_status[])', String(req.query.status).split(','));
    if (req.query.wilaya) add('f.wilaya_code = ?', Number(req.query.wilaya));
    if (req.query.year) add('EXTRACT(YEAR FROM f.first_detected_at) = ?', Number(req.query.year));
    if (req.query.historical) add('f.is_historical = ?', req.query.historical === 'true');
    if (req.query.cause) add('f.cause_probable ILIKE ?', `%${req.query.cause}%`);
    if (req.query.vegetation) add('f.vegetation_type ILIKE ?', `%${req.query.vegetation}%`);
    const scope = await scopeOf(req);
    if (scope) add('f.wilaya_code = ANY(?::int[])', scope);
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await query(
      `SELECT f.id, f.code, f.status, f.first_detected_at, f.controlled_at, f.extinguished_at, f.wilaya_code, w.nom_fr wilaya,
              f.commune, f.vegetation_type, f.cause_probable, f.is_historical, f.is_demo, ST_X(f.ignition_geom) lon, ST_Y(f.ignition_geom) lat,
              lp.area_ha AS last_area_ha, lp.observed_at AS last_perimeter_at, lp.is_final, COUNT(*) OVER() total
         FROM fires f LEFT JOIN wilayas w ON w.code = f.wilaya_code
         LEFT JOIN LATERAL (SELECT area_ha, observed_at, is_final FROM fire_perimeters p WHERE p.fire_id = f.id ORDER BY observed_at DESC LIMIT 1) lp ON true
         ${w} ORDER BY f.first_detected_at DESC LIMIT ${pageSize} OFFSET ${offset}`,
      params,
    );
    res.json({ items: rows.map(({ total, ...r }) => r), total: rows[0]?.total ?? 0, page, pageSize });
  }),
);

firesRouter.get(
  '/:id',
  requirePerm('fires.read'),
  ah(async (req, res) => {
    const f = await one(
      `SELECT f.*, ST_X(f.ignition_geom) lon, ST_Y(f.ignition_geom) lat, w.nom_fr wilaya, a.code alert_code, u.full_name responsible_name
         FROM fires f LEFT JOIN wilayas w ON w.code = f.wilaya_code LEFT JOIN alerts a ON a.id = f.alert_id
         LEFT JOIN users u ON u.id = f.responsible WHERE f.id = $1`, [req.params.id]);
    if (!f) throw new HttpError(404, 'Incendie introuvable');
    delete f.ignition_geom;
    res.json({ ...f, evolution: await perimeterEvolution(req.params.id) });
  }),
);

/**
 * Évolution entre périmètres successifs OBSERVÉS.
 * - area_ha : surface brûlée totale à la date du périmètre
 * - increment_ha : surface NOUVELLEMENT brûlée depuis le périmètre précédent (différence géométrique)
 *   à ne pas confondre avec la différence des surfaces totales (rectifications possibles du contour).
 * - expansion_ha_h : vitesse moyenne d'expansion sur l'intervalle
 * - direction_deg : azimut du centroïde du périmètre précédent vers le centroïde de la zone nouvellement brûlée
 */
export async function perimeterEvolution(fireId: string) {
  return query(
    `WITH p AS (
       SELECT id, observed_at, source, is_final, comment, geom, area_ha,
              LAG(geom) OVER w AS prev_geom, LAG(observed_at) OVER w AS prev_at, LAG(area_ha) OVER w AS prev_area
         FROM fire_perimeters WHERE fire_id = $1 WINDOW w AS (ORDER BY observed_at))
     SELECT id, observed_at, source, is_final, comment, round(area_ha::numeric, 2) area_ha,
            round((area_ha - prev_area)::numeric, 2) AS area_change_ha,
            round((ST_Area(ST_Difference(geom, prev_geom)::geography) / 10000)::numeric, 2) AS increment_ha,
            CASE WHEN prev_at IS NOT NULL AND observed_at > prev_at THEN
              round(((ST_Area(ST_Difference(geom, prev_geom)::geography) / 10000) / (EXTRACT(EPOCH FROM observed_at - prev_at) / 3600))::numeric, 2)
            END AS expansion_ha_h,
            CASE WHEN prev_geom IS NOT NULL AND NOT ST_IsEmpty(ST_Difference(geom, prev_geom)) THEN
              round(degrees(ST_Azimuth(ST_Centroid(prev_geom)::geography, ST_Centroid(ST_Difference(geom, prev_geom))::geography))::numeric, 0)
            END AS direction_deg,
            ST_AsGeoJSON(geom, 6)::json AS geometry,
            CASE WHEN prev_geom IS NOT NULL THEN ST_AsGeoJSON(ST_Difference(geom, prev_geom), 6)::json END AS new_burned_geometry
       FROM p ORDER BY observed_at`,
    [fireId],
  );
}

const geojsonPolygon = z.object({
  type: z.enum(['Polygon', 'MultiPolygon']),
  coordinates: z.array(z.any()).min(1),
});

/** Ajout d'un périmètre observé (GeoJSON en WGS84). Import SHP/KML : voir docs (conversion ogr2ogr). */
firesRouter.post(
  '/:id/perimeters',
  requirePerm('fires.manage'),
  ah(async (req, res) => {
    const b = parse(z.object({
      observed_at: z.coerce.date(),
      source: z.enum(['drone', 'satellite', 'gps_terrain', 'import_fichier', 'saisie_manuelle']),
      geometry: geojsonPolygon, is_final: z.boolean().default(false), comment: z.string().max(1000).optional(),
    }), req.body);
    const check = await one(
      `SELECT ST_IsValid(g) valid, ST_IsValidReason(g) reason, ST_Area(g::geography)/10000 area_ha FROM
         (SELECT ST_SetSRID(ST_GeomFromGeoJSON($1),4326) g) x`, [JSON.stringify(b.geometry)]);
    if (!check) throw new HttpError(400, 'Géométrie illisible');
    if (check.area_ha > 500000) throw new HttpError(400, 'Surface aberrante (> 500 000 ha) : vérifier le système de coordonnées (WGS84 attendu)');
    const r = await one(
      `INSERT INTO fire_perimeters (fire_id, observed_at, source, geom, is_final, comment, created_by, is_demo)
       VALUES ($1,$2,$3, ST_Multi(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($4),4326))), $5,$6,$7, (SELECT is_demo FROM fires WHERE id=$1))
       RETURNING id, area_ha`,
      [req.params.id, b.observed_at, b.source, JSON.stringify(b.geometry), b.is_final, b.comment ?? null, req.user!.id],
    );
    await audit(req, 'fire.perimeter_add', 'fire', req.params.id, { perimeter: r!.id, area_ha: r!.area_ha, corrected: !check.valid ? check.reason : undefined });
    await import('../services/propagationAuto').then((m) => m.onNewPerimeter(req.params.id, new Date(b.observed_at), b.source)).catch((e) => console.warn('propagation (périmètre)', e.message));
    emit('fire:upsert', { id: req.params.id });
    res.status(201).json({ ...r, geometryCorrected: !check.valid, reason: check.valid ? undefined : check.reason });
  }),
);

firesRouter.post(
  '/:id/status',
  requirePerm('fires.manage'),
  ah(async (req, res) => {
    const b = parse(z.object({ status: z.enum(['actif', 'maitrise', 'eteint']), comment: z.string().max(1000).optional() }), req.body);
    await tx(async (c) => {
      const f = await one('SELECT * FROM fires WHERE id = $1 FOR UPDATE', [req.params.id], c);
      if (!f) throw new HttpError(404, 'Incendie introuvable');
      await c.query(
        `UPDATE fires SET status = $2::fire_status,
            controlled_at = CASE WHEN $2::fire_status = 'maitrise' AND controlled_at IS NULL THEN now() ELSE controlled_at END,
            extinguished_at = CASE WHEN $2::fire_status = 'eteint' THEN now() ELSE extinguished_at END WHERE id = $1`,
        [f.id, b.status],
      );
      if (f.alert_id) {
        const a = await one('SELECT status FROM alerts WHERE id = $1', [f.alert_id], c);
        const target = b.status === 'actif' ? 'incendie_actif' : b.status === 'maitrise' ? 'incendie_maitrise' : 'cloturee';
        if (a && a.status !== target) {
          if (target === 'cloturee' && a.status === 'incendie_actif') await setAlertStatus(f.alert_id, 'incendie_maitrise', req.user!.id, 'Clôture incendie', c);
          await setAlertStatus(f.alert_id, target, req.user!.id, b.comment ?? `Incendie ${b.status}`, c);
        }
      }
      await audit(req, 'fire.status', 'fire', f.id, b, c);
    });
    emit('fire:upsert', { id: req.params.id });
    res.json({ ok: true });
  }),
);
