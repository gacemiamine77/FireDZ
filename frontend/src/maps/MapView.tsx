import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import 'ol/ol.css';
import { tr } from '../i18n/runtime';
import OlMap from 'ol/Map';
import View from 'ol/View';
import TileLayer from 'ol/layer/Tile';
import ImageLayer from 'ol/layer/Image';
import ImageStatic from 'ol/source/ImageStatic';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';
import OSM from 'ol/source/OSM';
import XYZ from 'ol/source/XYZ';
import GeoJSON from 'ol/format/GeoJSON';
import { fromLonLat, toLonLat } from 'ol/proj';
import { Draw } from 'ol/interaction';
import { getArea, getLength } from 'ol/sphere';
import { ScaleLine, defaults as defaultControls } from 'ol/control';
import { Stroke, Style, Fill, Circle as CircleStyle, Text } from 'ol/style';
import type Feature from 'ol/Feature';
import type { Geometry, Polygon } from 'ol/geom';
import { LineString, Point } from 'ol/geom';
import { api } from '../services/api';
import { RISK_CLASS_COLORS, RISK_CLASS_LABELS, classIndex } from '@fdz/shared';
import { LAYERS, type LayerDef } from './catalog';

export type Basemap = 'osm' | 'topo' | 'imagery' | 'none';
export interface MapFilters { wilaya?: string; from?: string; to?: string }
export interface MapHandle {
  zoomTo: (lon: number, lat: number, zoom?: number) => void;
  fitGeoJSON: (geojson: any) => void;
  refresh: (ids?: string[]) => void;
}

interface Props {
  visible: Set<string>;
  filters?: MapFilters;
  basemap?: Basemap;
  measure?: 'none' | 'line' | 'area';
  onMeasure?: (text: string) => void;
  onSelect?: (sel: { layer: LayerDef; props: Record<string, any>; lonlat: [number, number] } | null) => void;
  onClickMap?: (lonlat: [number, number]) => void;
  onRasterInfo?: (layerId: string, info: any | null) => void;
  /** Couches GeoJSON fournies directement (ex. détail d'un incendie). */
  overlays?: { id: string; geojson: any; style: Style | ((f: any) => Style | Style[]); fit?: boolean; label?: string; zIndex?: number }[];
  className?: string;
  initialView?: { lon: number; lat: number; zoom: number };
}

const BASEMAPS: Record<Exclude<Basemap, 'none'>, () => TileLayer<any>> = {
  osm: () => new TileLayer({ source: new OSM() }),
  topo: () => new TileLayer({ source: new XYZ({ url: 'https://{a-c}.tile.opentopomap.org/{z}/{x}/{y}.png', attributions: '© OpenTopoMap (CC-BY-SA), © OpenStreetMap', maxZoom: 17 }) }),
  imagery: () => new TileLayer({ source: new XYZ({ url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attributions: 'Imagerie © Esri, Maxar, Earthstar Geographics', maxZoom: 19 }) }),
};

const MapView = forwardRef<MapHandle, Props>(function MapView(p, ref) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<OlMap | null>(null);
  const vectors = useRef(new Map<string, VectorLayer<VectorSource>>());
  const overlayLayers = useRef(new Map<string, VectorLayer<VectorSource>>());
  const rasters = useRef(new Map<string, { layer: ImageLayer<ImageStatic>; map?: any }>());
  const base = useRef<TileLayer<any> | null>(null);
  const draw = useRef<Draw | null>(null);
  const measureLayer = useRef(new VectorLayer({ source: new VectorSource(), zIndex: 100,
    style: (f: any) => [
      new Style({ stroke: new Stroke({ color: '#0f172a', width: 2, lineDash: [6, 4] }), fill: new Fill({ color: 'rgba(15,23,42,0.08)' }), image: new CircleStyle({ radius: 4, fill: new Fill({ color: '#0f172a' }) }) }),
      ...(f.get('mesure') ? [new Style({
        // étiquette au dernier point (distance) ou au centre (surface)
        geometry: (ft: any) => { const g = ft.getGeometry(); return g.getType() === 'Polygon' ? g.getInteriorPoint() : new Point(g.getLastCoordinate()); },
        text: new Text({ text: f.get('mesure'), font: 'bold 12px sans-serif', offsetY: -14, fill: new Fill({ color: '#0f172a' }), stroke: new Stroke({ color: '#fff', width: 4 }), overflow: true }),
      })] : []),
    ] }));
  const propsRef = useRef(p);
  propsRef.current = p;
  const fmt = new GeoJSON({ featureProjection: 'EPSG:3857' });

  const loadLayer = async (def: LayerDef) => {
    const layer = vectors.current.get(def.id);
    if (!layer || !def.apiLayer) return;
    const f = propsRef.current.filters ?? {};
    try {
      const gj = await api(`/layers/${def.apiLayer}`, { params: { wilaya: f.wilaya, from: def.timeFiltered ? f.from : undefined, to: def.timeFiltered ? f.to : undefined } });
      const src = layer.getSource()!;
      src.clear();
      src.addFeatures(fmt.readFeatures(gj) as Feature<Geometry>[]);
    } catch (e) { console.warn('couche', def.id, e); }
  };

  /** Carte nationale (grille) rendue en image côté client, classes colorées. */
  const loadRaster = async (def: LayerDef) => {
    const r = rasters.current.get(def.id);
    if (!r || !def.raster) return;
    try {
      const latest = (await api('/risk/maps/latest')) as any[];
      const mm = /^(danger_prevu|eclosion)_(\d)$/.exec(def.raster);
      const meta = mm ? latest.find((m) => m.kind === mm[1] && m.lead_days === Number(mm[2])) : latest.find((m) => m.kind === def.raster);
      if (!meta) { r.map = null; r.layer.setSource(null); propsRef.current.onRasterInfo?.(def.id, null); return; }
      const m = await api(`/risk/maps/${meta.id}`);
      const g = m.grid;
      const canvas = document.createElement('canvas');
      canvas.width = g.ncols; canvas.height = g.nrows;
      const ctx = canvas.getContext('2d')!;
      const img = ctx.createImageData(g.ncols, g.nrows);
      const hex = RISK_CLASS_COLORS.map((c) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)]);
      m.values.forEach((v: number | null, i: number) => {
        if (v === null) return;
        const [cr, cg, cb] = hex[classIndex(v, m.classes.breaks)];
        img.data.set([cr, cg, cb, 200], i * 4);
      });
      ctx.putImageData(img, 0, 0);
      r.map = m;
      r.layer.setSource(new ImageStatic({ url: canvas.toDataURL(), projection: 'EPSG:4326', interpolate: false,
        imageExtent: [g.west, g.south, g.west + g.ncols * g.step, g.south + g.nrows * g.step] }));
      propsRef.current.onRasterInfo?.(def.id, { id: m.id, kind: m.kind, valid_date: m.valid_date, classes: m.classes, metadata: m.metadata, is_demo: m.is_demo });
    } catch (e) { console.warn('raster', def.id, e); }
  };

  useEffect(() => {
    const iv = p.initialView ?? { lon: 3.0, lat: 35.2, zoom: 6 };
    const m = new OlMap({
      target: el.current!,
      controls: defaultControls({
        zoomOptions: { zoomInTipLabel: tr('Zoom in'), zoomOutTipLabel: tr('Zoom out') },
        rotateOptions: { tipLabel: tr('Reset rotation') },
        attributionOptions: { tipLabel: tr('Attributions') },
      }).extend([new ScaleLine({ units: 'metric' })]),
      view: new View({ center: fromLonLat([iv.lon, iv.lat]), zoom: iv.zoom, minZoom: 4, maxZoom: 19 }),
    });
    for (const def of LAYERS.filter((d) => d.available && d.apiLayer)) {
      const vl = new VectorLayer({ source: new VectorSource(), style: def.style as any, zIndex: def.zIndex ?? 5, visible: false, properties: { def } });
      vectors.current.set(def.id, vl);
      m.addLayer(vl);
    }
    for (const def of LAYERS.filter((d) => d.available && d.raster)) {
      const il = new ImageLayer<ImageStatic>({ opacity: 0.65, visible: false, zIndex: 1, properties: { def } });
      rasters.current.set(def.id, { layer: il });
      m.addLayer(il);
    }
    m.addLayer(measureLayer.current);
    m.on('singleclick', (evt) => {
      const lonlat = toLonLat(evt.coordinate) as [number, number];
      propsRef.current.onClickMap?.(lonlat);
      if (draw.current) return;
      let found = false;
      m.forEachFeatureAtPixel(evt.pixel, (feat, layer) => {
        const def = layer?.get('def') as LayerDef | undefined;
        if (!def || found) return;
        found = true;
        const { geometry, ...props } = (feat as Feature).getProperties();
        propsRef.current.onSelect?.({ layer: def, props, lonlat });
        return true;
      }, { hitTolerance: 4 });
      if (!found) {
        // Valeur des cartes raster visibles (de la plus haute à la plus basse)
        for (const def of [...LAYERS].reverse()) {
          const r = rasters.current.get(def.id);
          if (!r?.map || !r.layer.getVisible()) continue;
          const g = r.map.grid;
          const col = Math.floor((lonlat[0] - g.west) / g.step);
          const row = g.nrows - 1 - Math.floor((lonlat[1] - g.south) / g.step);
          if (col < 0 || row < 0 || col >= g.ncols || row >= g.nrows) continue;
          const v = r.map.values[row * g.ncols + col];
          if (v === null || v === undefined) continue;
          propsRef.current.onSelect?.({ layer: def, lonlat, props: { valeur: v, classe: RISK_CLASS_LABELS[classIndex(v, r.map.classes.breaks)],
            unite: r.map.classes.unit, date_validite: r.map.valid_date, methode: r.map.classes.method, is_demo: r.map.is_demo } });
          found = true;
          break;
        }
      }
      if (!found) propsRef.current.onSelect?.(null);
    });
    m.on('pointermove', (evt) => {
      if (evt.dragging) return;
      const hit = m.hasFeatureAtPixel(evt.pixel, { layerFilter: (l) => !!l.get('def') });
      (m.getTargetElement() as HTMLElement).style.cursor = hit ? 'pointer' : '';
    });
    map.current = m;
    return () => m.setTarget(undefined);
  }, []);

  // Fond de carte
  useEffect(() => {
    const m = map.current!;
    if (base.current) m.removeLayer(base.current);
    base.current = null;
    if ((p.basemap ?? 'osm') !== 'none') {
      base.current = BASEMAPS[(p.basemap ?? 'osm') as Exclude<Basemap, 'none'>]();
      base.current.setZIndex(0);
      m.getLayers().insertAt(0, base.current);
    }
  }, [p.basemap]);

  // Visibilité + chargement des couches
  useEffect(() => {
    for (const def of LAYERS) {
      const l = vectors.current.get(def.id);
      if (!l) continue;
      const on = p.visible.has(def.id);
      if (on && !l.getVisible() && l.getSource()!.getFeatures().length === 0) loadLayer(def);
      l.setVisible(on);
    }
    for (const def of LAYERS) {
      const r = rasters.current.get(def.id);
      if (!r) continue;
      const on = p.visible.has(def.id);
      if (on && r.map === undefined) loadRaster(def);
      r.layer.setVisible(on);
    }
  }, [p.visible]);

  // Filtres : rechargement des couches visibles
  useEffect(() => {
    for (const def of LAYERS) if (p.visible.has(def.id) && vectors.current.has(def.id)) loadLayer(def);
  }, [p.filters?.wilaya, p.filters?.from, p.filters?.to]);

  // Outils de mesure (distances et surfaces géodésiques)
  useEffect(() => {
    const m = map.current!;
    if (draw.current) { m.removeInteraction(draw.current); draw.current = null; }
    measureLayer.current.getSource()!.clear();
    if (!p.measure || p.measure === 'none') return;
    const d = new Draw({ source: measureLayer.current.getSource()!, type: p.measure === 'line' ? 'LineString' : 'Polygon' });
    d.on('drawstart', (e) => {
      measureLayer.current.getSource()!.clear();
      const feat = e.feature;
      feat.getGeometry()!.on('change', (ev: any) => {
        const g = ev.target;
        let txt: string;
        if (p.measure === 'line') {
          const l = getLength(g as LineString);
          txt = l < 1000 ? `${Math.round(l)} ${tr('m')}` : `${(l / 1000).toFixed(2).replace('.', ',')} ${tr('km')}`;
        } else {
          const a = getArea(g as Polygon);
          const per = getLength(new LineString((g as Polygon).getCoordinates()[0]));
          txt = `${a < 1e6 ? `${(a / 10000).toFixed(2).replace('.', ',')} ${tr('ha')}` : `${(a / 1e6).toFixed(2).replace('.', ',')} ${tr('km²')} (${Math.round(a / 10000).toLocaleString()} ${tr('ha')})`} · ${tr('périmètre')} ${(per / 1000).toFixed(2).replace('.', ',')} ${tr('km')}`;
        }
        feat.set('mesure', txt);
        propsRef.current.onMeasure?.(txt);
      });
    });
    m.addInteraction(d);
    draw.current = d;
  }, [p.measure]);

  // Couches fournies (overlays)
  useEffect(() => {
    const m = map.current!;
    for (const l of overlayLayers.current.values()) m.removeLayer(l);
    overlayLayers.current.clear();
    for (const o of p.overlays ?? []) {
      const src = new VectorSource({ features: fmt.readFeatures(o.geojson) as Feature<Geometry>[] });
      const l = new VectorLayer({ source: src, style: o.style as any, zIndex: o.zIndex ?? 40 });
      if (o.label) l.set('def', { id: o.id, label: o.label, group: 'overlay', available: true }); // sélectionnable au clic
      overlayLayers.current.set(o.id, l);
      m.addLayer(l);
      if (o.fit && src.getFeatures().length) m.getView().fit(src.getExtent()!, { padding: [40, 40, 40, 40], maxZoom: 15, duration: 300 });
    }
  }, [p.overlays]);

  useImperativeHandle(ref, () => ({
    zoomTo: (lon, lat, zoom = 13) => map.current?.getView().animate({ center: fromLonLat([lon, lat]), zoom, duration: 500 }),
    fitGeoJSON: (gj) => {
      const src = new VectorSource({ features: fmt.readFeatures(gj) as Feature<Geometry>[] });
      if (src.getFeatures().length) map.current?.getView().fit(src.getExtent()!, { padding: [40, 40, 40, 40], maxZoom: 15, duration: 300 });
    },
    refresh: (ids) => {
      for (const def of LAYERS) {
        if ((ids && !ids.includes(def.id)) || !propsRef.current.visible.has(def.id)) continue;
        if (def.raster) loadRaster(def); else loadLayer(def);
      }
    },
  }));

  return <div ref={el} className={p.className ?? 'h-full w-full'} />;
});

export default MapView;
