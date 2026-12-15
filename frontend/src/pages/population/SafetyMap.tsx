/**
 * Carte d'édition d'un ordre de mise en sécurité : zone (polygone), itinéraires désignés (lignes),
 * points de rassemblement (sélection des points existants ou création). Contexte : alertes, périmètres observés et simulés.
 */
import { useEffect, useRef } from 'react';
import OlMap from 'ol/Map';
import View from 'ol/View';
import TileLayer from 'ol/layer/Tile';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';
import OSM from 'ol/source/OSM';
import GeoJSON from 'ol/format/GeoJSON';
import Feature from 'ol/Feature';
import Point from 'ol/geom/Point';
import { fromLonLat, toLonLat } from 'ol/proj';
import { Draw, Modify } from 'ol/interaction';
import { Circle as CircleStyle, Fill, RegularShape, Stroke, Style, Text } from 'ol/style';
import { api } from '../../services/api';

export type EditMode = 'aucun' | 'zone' | 'itineraire' | 'point';
export interface RouteDraft { nom: string; nom_ar?: string; consignes?: string; geometry: any; assembly_point_id?: number | null }

const fmt = new GeoJSON({ dataProjection: 'EPSG:4326', featureProjection: 'EPSG:3857' });
const ROUTE_COLORS = ['#1d4ed8', '#047857', '#7c3aed', '#be185d', '#0e7490'];

export default function SafetyMap(p: {
  zone: any | null; routes: RouteDraft[]; points: any[]; selected: number[]; mode: EditMode; instruction: string; readOnly?: boolean;
  onZone?: (g: any) => void; onRoute?: (g: any) => void; onRouteGeom?: (i: number, g: any) => void; onTogglePoint?: (id: number) => void; onNewPoint?: (lon: number, lat: number) => void;
  fitKey?: string | number;
}) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<OlMap | null>(null);
  const zoneSrc = useRef(new VectorSource());
  const routeSrc = useRef(new VectorSource());
  const pointSrc = useRef(new VectorSource());
  const ctxSrc = useRef(new VectorSource());
  const cb = useRef(p);
  cb.current = p;

  useEffect(() => {
    const zoneColor = () => (cb.current.instruction === 'evacuer' ? '#dc2626' : cb.current.instruction === 'se_confiner' ? '#7c2d12' : cb.current.instruction === 'fin_alerte' ? '#15803d' : '#d97706');
    const m = new OlMap({
      target: el.current!,
      layers: [
        new TileLayer({ source: new OSM() }),
        new VectorLayer({ source: ctxSrc.current, style: (f) => {
          const k = f.get('_k');
          if (k === 'perimetre') return new Style({ fill: new Fill({ color: 'rgba(185,28,28,0.35)' }), stroke: new Stroke({ color: '#7f1d1d', width: 2 }) });
          if (k === 'simule') return new Style({ fill: new Fill({ color: 'rgba(124,58,237,0.12)' }), stroke: new Stroke({ color: '#7c3aed', width: 1, lineDash: [4, 4] }) });
          return new Style({ image: new RegularShape({ points: 3, radius: 8, fill: new Fill({ color: '#ea580c' }), stroke: new Stroke({ color: '#fff', width: 1.5 }) }) });
        } }),
        new VectorLayer({ source: zoneSrc.current, style: () => new Style({ fill: new Fill({ color: `${zoneColor()}33` }), stroke: new Stroke({ color: zoneColor(), width: 2.5 }) }) }),
        new VectorLayer({ source: routeSrc.current, style: (f) => new Style({ stroke: new Stroke({ color: ROUTE_COLORS[(f.get('i') ?? 0) % ROUTE_COLORS.length], width: 5 }),
          text: new Text({ text: f.get('nom'), placement: 'line', font: 'bold 12px sans-serif', fill: new Fill({ color: '#111827' }), stroke: new Stroke({ color: '#fff', width: 3 }) }) }) }),
        new VectorLayer({ source: pointSrc.current, style: (f) => {
          const sel = cb.current.selected.includes(f.get('id'));
          return new Style({ image: new CircleStyle({ radius: sel ? 9 : 6, fill: new Fill({ color: sel ? '#15803d' : '#9ca3af' }), stroke: new Stroke({ color: '#fff', width: 2 }) }),
            text: sel ? new Text({ text: f.get('nom'), offsetY: -16, font: '12px sans-serif', fill: new Fill({ color: '#14532d' }), stroke: new Stroke({ color: '#fff', width: 3 }) }) : undefined });
        } }),
      ],
      view: new View({ center: fromLonLat([4.4, 36.7]), zoom: 10 }),
    });
    m.on('singleclick', (e) => {
      const c = cb.current;
      if (c.readOnly) return;
      if (c.mode === 'point') {
        const f = m.forEachFeatureAtPixel(e.pixel, (x) => x, { layerFilter: (l) => (l as any).getSource() === pointSrc.current, hitTolerance: 6 });
        if (f) c.onTogglePoint?.(f.get('id'));
        else { const [lon, lat] = toLonLat(e.coordinate); c.onNewPoint?.(lon, lat); }
      }
    });
    map.current = m;
    // contexte : alertes actives, périmètres observés et simulés récents
    (async () => {
      const add = async (layer: string, k: string) => {
        try {
          const fc = await api(`/layers/${layer}`);
          const fs = fmt.readFeatures(fc);
          fs.forEach((f) => f.set('_k', k));
          ctxSrc.current.addFeatures(fs);
        } catch { /* couche indisponible */ }
      };
      await Promise.all([add('alerts', 'alerte'), add('perimeters', 'perimetre'), add('simulated', 'simule')]);
    })();
    return () => m.setTarget(undefined);
  }, []);

  // Données → sources
  useEffect(() => {
    zoneSrc.current.clear();
    if (p.zone) zoneSrc.current.addFeature(new Feature(fmt.readGeometry(p.zone) ?? undefined));
  }, [p.zone]);
  useEffect(() => {
    routeSrc.current.clear();
    p.routes.forEach((r, i) => { const f = new Feature(fmt.readGeometry(r.geometry) ?? undefined); f.setProperties({ nom: r.nom, i }); routeSrc.current.addFeature(f); });
  }, [p.routes]);
  useEffect(() => {
    pointSrc.current.clear();
    for (const q of p.points) { const f = new Feature(new Point(fromLonLat([Number(q.lon), Number(q.lat)]))); f.setProperties({ id: q.id, nom: q.nom }); pointSrc.current.addFeature(f); }
  }, [p.points]);
  useEffect(() => { pointSrc.current.changed(); zoneSrc.current.changed(); }, [p.selected, p.instruction]);
  useEffect(() => {
    // emprise commune : zone + itinéraires + points sélectionnés
    const fs = [...zoneSrc.current.getFeatures(), ...routeSrc.current.getFeatures(),
      ...pointSrc.current.getFeatures().filter((f) => cb.current.selected.includes(f.get('id')))];
    const ext = fs.length ? new VectorSource({ features: fs.map((f) => f.clone()) }).getExtent() : null;
    if (ext && map.current) map.current.getView().fit(ext, { padding: [60, 60, 60, 60], maxZoom: 14, duration: 300 });
  }, [p.fitKey]);

  // Interactions de dessin
  useEffect(() => {
    const m = map.current;
    if (!m || p.readOnly) return;
    const inter: any[] = [];
    if (p.mode === 'zone') {
      const d = new Draw({ source: new VectorSource(), type: 'Polygon' });
      d.on('drawend', (e) => cb.current.onZone?.(fmt.writeGeometryObject(e.feature.getGeometry()!)));
      inter.push(d);
    }
    if (p.mode === 'itineraire') {
      const d = new Draw({ source: new VectorSource(), type: 'LineString' });
      d.on('drawend', (e) => cb.current.onRoute?.(fmt.writeGeometryObject(e.feature.getGeometry()!)));
      inter.push(d);
    }
    if (p.mode === 'aucun') {
      const mz = new Modify({ source: zoneSrc.current });
      mz.on('modifyend', (e) => cb.current.onZone?.(fmt.writeGeometryObject(e.features.item(0).getGeometry()!)));
      const mr = new Modify({ source: routeSrc.current });
      mr.on('modifyend', (e) => e.features.forEach((f) => cb.current.onRouteGeom?.(f.get('i'), fmt.writeGeometryObject(f.getGeometry()!))));
      inter.push(mz, mr);
    }
    inter.forEach((i) => m.addInteraction(i));
    return () => inter.forEach((i) => m.removeInteraction(i));
  }, [p.mode, p.readOnly]);

  return <div ref={el} className="h-[460px] w-full rounded-md border" />;
}
