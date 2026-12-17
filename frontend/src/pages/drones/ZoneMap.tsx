/**
 * Carte d'un ordre de mission drone : zone à survoler (dessin d'un polygone ou zone d'un massif), cible et
 * position d'un départ de feu repéré. Lecture seule si aucune fonction de rappel n'est fournie.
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
import { Circle as CircleStyle, Fill, RegularShape, Stroke, Style } from 'ol/style';

const fmt = new GeoJSON({ dataProjection: 'EPSG:4326', featureProjection: 'EPSG:3857' });

export default function ZoneMap(p: {
  zone: any | null;
  drawing?: boolean;
  onZone?: (g: any) => void;
  point?: { lon: number; lat: number } | null;
  onPoint?: (pt: { lon: number; lat: number }) => void;
  height?: number;
}) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<OlMap | null>(null);
  const zoneSrc = useRef(new VectorSource());
  const ptSrc = useRef(new VectorSource());
  const draw = useRef<Draw | null>(null);
  const cb = useRef(p);
  cb.current = p;

  useEffect(() => {
    const m = new OlMap({
      target: el.current!,
      layers: [
        new TileLayer({ source: new OSM() }),
        new VectorLayer({ source: zoneSrc.current, style: new Style({ fill: new Fill({ color: 'rgba(14,116,144,0.18)' }), stroke: new Stroke({ color: '#0e7490', width: 2.5 }) }) }),
        new VectorLayer({ source: ptSrc.current, style: new Style({ image: new RegularShape({ points: 3, radius: 10, fill: new Fill({ color: '#dc2626' }), stroke: new Stroke({ color: '#fff', width: 2 }) }) }) }),
      ],
      view: new View({ center: fromLonLat([3.5, 36.4]), zoom: 7 }),
    });
    const mod = new Modify({ source: zoneSrc.current });
    mod.on('modifyend', () => {
      const f = zoneSrc.current.getFeatures()[0];
      if (f) cb.current.onZone?.(fmt.writeGeometryObject(f.getGeometry()!));
    });
    if (cb.current.onZone) m.addInteraction(mod);
    m.on('singleclick', (e) => {
      if (draw.current || !cb.current.onPoint) return;
      const [lon, lat] = toLonLat(e.coordinate);
      cb.current.onPoint({ lon: Math.round(lon * 1e5) / 1e5, lat: Math.round(lat * 1e5) / 1e5 });
    });
    map.current = m;
    return () => m.setTarget(undefined);
  }, []);

  // zone affichée
  useEffect(() => {
    zoneSrc.current.clear();
    if (p.zone) {
      const g = fmt.readGeometry(p.zone);
      if (g) zoneSrc.current.addFeature(new Feature(g));
      const ext = zoneSrc.current.getExtent();
      if (g && ext) map.current?.getView().fit(ext, { padding: [30, 30, 30, 30], maxZoom: 15, duration: 300 });
    }
  }, [JSON.stringify(p.zone)]);

  // point (départ de feu repéré)
  useEffect(() => {
    ptSrc.current.clear();
    if (p.point) ptSrc.current.addFeature(new Feature(new Point(fromLonLat([p.point.lon, p.point.lat]))));
  }, [p.point?.lon, p.point?.lat]);

  // mode dessin
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (draw.current) { m.removeInteraction(draw.current); draw.current = null; }
    if (!p.drawing) return;
    const d = new Draw({ type: 'Polygon', style: new Style({ stroke: new Stroke({ color: '#0e7490', width: 2, lineDash: [6, 4] }), fill: new Fill({ color: 'rgba(14,116,144,0.1)' }), image: new CircleStyle({ radius: 4, fill: new Fill({ color: '#0e7490' }) }) }) });
    d.on('drawend', (e) => {
      const g = fmt.writeGeometryObject(e.feature.getGeometry()!);
      setTimeout(() => cb.current.onZone?.(g), 0);
    });
    m.addInteraction(d);
    draw.current = d;
  }, [p.drawing]);

  return <div ref={el} className="w-full overflow-hidden rounded border" style={{ height: p.height ?? 320 }} />;
}
