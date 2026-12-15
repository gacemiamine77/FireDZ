import { Router } from 'express';
import { ah } from '../api/http';
import { one, query } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { scopeOf } from '../services/territory';

export const dashboardRouter = Router();

/** Tous les indicateurs sont calculés à la volée depuis la base. ?demo=false exclut les données fictives. */
dashboardRouter.get(
  '/summary',
  requirePerm('alerts.read'),
  ah(async (req, res) => {
    const excludeDemo = req.query.demo === 'false';
    // Territoire : chaque indicateur est restreint aux wilayas visibles (codes entiers validés, insérés tels quels)
    const scope = await scopeOf(req);
    const list = scope ? scope.map((c) => Number(c)).filter(Number.isInteger).join(',') : '';
    const TERR: Record<string, string> = {
      f: `f.wilaya_code IN (${list})`, a: `a.wilaya_code IN (${list})`, m: `m.wilaya_code IN (${list})`,
      r: `r.wilaya_code IN (${list})`,
      s: `EXISTS (SELECT 1 FROM wilaya_territories tt WHERE tt.code IN (${list}) AND ST_Intersects(tt.geom, s.geom))`,
      o: `o.observed_at IS NOT NULL`, // remplacé ci-dessous selon la table
    };
    const d = (alias: string, table?: string) => {
      const parts: string[] = [];
      if (excludeDemo) parts.push(`${alias}.is_demo = false`);
      if (scope) {
        if (table === 'alert_observations') parts.push(`EXISTS (SELECT 1 FROM alerts ax WHERE ax.id = o.alert_id AND ax.wilaya_code IN (${list}))`);
        else if (table === 'weather_observations') parts.push(`EXISTS (SELECT 1 FROM weather_stations sx WHERE sx.id = o.station_id AND sx.wilaya_code IN (${list}))`);
        else if (table === 'simulations') parts.push(`f.wilaya_code IN (${list})`);
        else if (TERR[alias]) parts.push(TERR[alias]);
      }
      return parts.length ? `AND ${parts.join(' AND ')}` : '';
    };
    const seasonStart = `make_date(EXTRACT(YEAR FROM now())::int, 6, 1)`; // saison feux : 1er juin → 31 octobre

    const kpi = await one(`
      SELECT
        (SELECT COUNT(*) FROM fires f WHERE f.status = 'actif' AND f.is_historical = false ${d('f')}) AS active_fires,
        (SELECT COUNT(*) FROM alerts a WHERE a.status IN ('nouvelle','attente_verification','en_verification') ${d('a')}) AS pending_alerts,
        (SELECT COUNT(*) FROM alerts a WHERE a.status IN ('confirmee','incendie_actif','incendie_maitrise') ${d('a')}) AS confirmed_alerts,
        (SELECT COUNT(*) FROM fires f WHERE EXTRACT(YEAR FROM f.first_detected_at) = EXTRACT(YEAR FROM now()) ${d('f')}) AS fires_this_year,
        (SELECT COUNT(*) FROM satellite_detections s WHERE s.observed_at > now() - interval '24 hours' ${d('s')}) AS detections_24h,
        (SELECT COUNT(*) FROM verification_missions m WHERE m.status IN ('proposee','validee','en_cours') ${d('m')}) AS open_missions,
        (SELECT COUNT(*) FROM drones r WHERE r.status = 'disponible' ${d('r')}) AS drones_available,
        (SELECT COUNT(*) FROM drones r WHERE true ${d('r')}) AS drones_total,
        (SELECT COUNT(*) FROM weather_stations r WHERE r.status = 'operationnel' ${d('r')}) AS stations_operational,
        (SELECT COUNT(*) FROM weather_stations r WHERE true ${d('r')}) AS stations_total,
        (SELECT COALESCE(SUM(lp.area_ha),0) FROM fires f JOIN LATERAL (SELECT area_ha FROM fire_perimeters p WHERE p.fire_id=f.id ORDER BY observed_at DESC LIMIT 1) lp ON true
          WHERE f.first_detected_at >= ${seasonStart} ${d('f')}) AS burned_season_ha,
        (SELECT COALESCE(SUM(lp.area_ha),0) FROM fires f JOIN LATERAL (SELECT area_ha FROM fire_perimeters p WHERE p.fire_id=f.id ORDER BY observed_at DESC LIMIT 1) lp ON true
          WHERE true ${d('f')}) AS burned_total_ha,
        (SELECT ROUND(AVG(EXTRACT(EPOCH FROM (a.verified_at - a.first_observed_at))/60)::numeric,1) FROM alerts a
          WHERE a.verified_at IS NOT NULL ${d('a')}) AS avg_verification_min`);

    const observedVsSimulated = await query(
      `SELECT s.model_id, f.code, (m->>'delai_min')::int AS delai_min, (m->>'surface_observee_ha')::numeric AS observee_ha,
              (m->>'surface_prevue_ha')::numeric AS simulee_ha, (m->>'iou')::numeric AS iou
         FROM simulations s JOIN fires f ON f.id = s.fire_id CROSS JOIN LATERAL jsonb_array_elements(s.metrics) m
        WHERE s.status = 'terminee' AND jsonb_typeof(s.metrics) = 'array' AND (m->>'valide')::boolean ${d('s', 'simulations')}
        ORDER BY s.created_at DESC LIMIT 40`);
    const [alertsDaily, alertsBySource, alertsByStatus, firesByWilaya, firesByYear, firesByVegetation, weatherTrend] = await Promise.all([
      query(`SELECT to_char(g.d,'YYYY-MM-DD') AS day, COUNT(a.id)::int alerts, COUNT(a.id) FILTER (WHERE a.fire_id IS NOT NULL)::int fires
               FROM generate_series(current_date - 13, current_date, interval '1 day') AS g(d)
               LEFT JOIN alerts a ON a.first_observed_at::date = g.d::date ${d('a')}
              GROUP BY g.d ORDER BY g.d`),
      query(`SELECT o.source_type, COUNT(*)::int n FROM alert_observations o WHERE o.observed_at > now() - interval '30 days' ${d('o', 'alert_observations')}
              GROUP BY 1 ORDER BY 2 DESC`),
      query(`SELECT a.status, COUNT(*)::int n FROM alerts a WHERE true ${d('a')} GROUP BY 1`),
      query(`SELECT w.nom_fr wilaya, COUNT(f.id)::int fires, ROUND(COALESCE(SUM(lp.area_ha),0)::numeric,1) area_ha
               FROM fires f JOIN wilayas w ON w.code = f.wilaya_code
               LEFT JOIN LATERAL (SELECT area_ha FROM fire_perimeters p WHERE p.fire_id=f.id ORDER BY observed_at DESC LIMIT 1) lp ON true
              WHERE true ${d('f')} GROUP BY w.nom_fr ORDER BY area_ha DESC LIMIT 15`),
      query(`SELECT EXTRACT(YEAR FROM f.first_detected_at)::int AS year, COUNT(*)::int fires, ROUND(COALESCE(SUM(lp.area_ha),0)::numeric,1) area_ha
               FROM fires f LEFT JOIN LATERAL (SELECT area_ha FROM fire_perimeters p WHERE p.fire_id=f.id ORDER BY observed_at DESC LIMIT 1) lp ON true
              WHERE true ${d('f')} GROUP BY 1 ORDER BY 1`),
      query(`SELECT COALESCE(f.vegetation_type,'Non renseigné') vegetation, COUNT(*)::int fires,
                    ROUND(COALESCE(SUM(lp.area_ha),0)::numeric,1) area_ha
               FROM fires f LEFT JOIN LATERAL (SELECT area_ha FROM fire_perimeters p WHERE p.fire_id=f.id ORDER BY observed_at DESC LIMIT 1) lp ON true
              WHERE true ${d('f')} GROUP BY 1 ORDER BY 3 DESC`),
      query(`SELECT to_char(date_trunc('hour', o.observed_at),'YYYY-MM-DD"T"HH24:00') AS hour,
                    ROUND(AVG(o.temperature_c)::numeric,1) temperature, ROUND(AVG(o.humidity_pct)::numeric,1) humidity,
                    ROUND(AVG(o.wind_speed_kmh)::numeric,1) wind
               FROM weather_observations o WHERE o.observed_at > now() - interval '48 hours' AND o.quality_flag <> 'rejete' ${d('o', 'weather_observations')}
              GROUP BY 1 ORDER BY 1`),
    ]);
    res.json({ territoire: scope, kpi, observedVsSimulated, alertsDaily, alertsBySource, alertsByStatus, firesByWilaya, firesByYear, firesByVegetation, weatherTrend, generatedAt: new Date().toISOString() });
  }),
);
