import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import MapView, { type Basemap, type MapHandle } from '../maps/MapView';
import { LAYERS, POPUP_LABELS, type LayerDef } from '../maps/catalog';
import { api } from '../services/api';
import { useRealtime } from '../services/realtime';
import { useAuth, useTerritoryFilter } from '../services/auth';
import { Button, cx, fmtDate, inputCls, useData } from '../components/ui';
import { RISK_CLASS_COLORS } from '@fdz/shared';

function LegendSwatch({ shape, color }: { shape?: string; color: string }) {
  if (shape === 'line') return <span className="inline-block h-0.5 w-4" style={{ background: color }} />;
  if (shape === 'fill') return <span className="inline-block h-3 w-4 rounded-sm border border-gray-500" style={{ background: color }} />;
  if (shape === 'triangle') return <span className="inline-block h-0 w-0 border-x-[6px] border-b-[10px] border-x-transparent" style={{ borderBottomColor: color }} />;
  if (shape === 'square' || shape === 'diamond') return <span className={cx('inline-block h-2.5 w-2.5', shape === 'diamond' && 'rotate-45')} style={{ background: color }} />;
  return <span className="inline-block h-3 w-3 rounded-full" style={{ background: color }} />;
}

const fmtBreak = (v: number) => (Math.abs(v) >= 1 ? v.toFixed(1) : v.toPrecision(2));

function formatValue(k: string, v: any) {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? 'oui' : 'non';
  if (/_at$/.test(k)) return fmtDate(v);
  if (k === 'probability') return `≥ ${Math.round(v * 100)} % des membres`;
  if (typeof v === 'number') return Math.abs(v) < 1 && v !== 0 ? v.toPrecision(3) : String(Math.round(v * 100) / 100);
  return String(v);
}

type Period = 'defaut' | '24h' | '72h' | '7j' | '30j' | 'saison' | 'perso';
const sinceJune = () => { const n = new Date(); const y = n.getMonth() >= 5 ? n.getFullYear() : n.getFullYear() - 1; return (n.getTime() - new Date(y, 5, 1).getTime()) / 3600_000; };
const PERIOD_HOURS: Record<Period, number | undefined> = { defaut: undefined, '24h': 24, '72h': 72, '7j': 168, '30j': 720, get saison() { return sinceJune(); }, perso: undefined } as any;
const TB = 'h-8 rounded-md border border-gray-300 bg-white px-1.5 text-xs';

export default function MapPage() {
  const { territory } = useAuth();
  const inTerritory = useTerritoryFilter();
  const mapRef = useRef<MapHandle>(null);
  const [params] = useSearchParams();
  const [visible, setVisible] = useState(() => new Set(LAYERS.filter((l) => l.defaultVisible).map((l) => l.id)));
  const [basemap, setBasemap] = useState<Basemap>('osm');
  const [wilaya, setWilaya] = useState('');
  const [period, setPeriod] = useState<Period>('defaut');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [headerEl, setHeaderEl] = useState<HTMLElement | null>(null);
  useEffect(() => { setHeaderEl(document.getElementById('header-tools')); }, []);
  const [measure, setMeasure] = useState<'none' | 'line' | 'area'>('none');
  const [measureText, setMeasureText] = useState('');
  const [search, setSearch] = useState('');
  const [rasterInfo, setRasterInfo] = useState<Record<string, any>>({});
  const [sel, setSel] = useState<{ layer: LayerDef; props: Record<string, any>; lonlat: [number, number] } | null>(null);
  const wilayas = useData(() => api('/public/wilayas'), []);
  const filters = useMemo(() => {
    if (period === 'perso') return { wilaya, from: from ? new Date(from).toISOString() : undefined, to: to ? new Date(to + 'T23:59:59').toISOString() : undefined };
    const h = PERIOD_HOURS[period];
    return { wilaya, from: h ? new Date(Date.now() - h * 3600_000).toISOString() : undefined, to: undefined };
  }, [wilaya, period, from, to]);

  // Choix d'une wilaya : filtre les couches ET recentre la carte sur ses limites
  const chooseWilaya = async (code: string) => {
    setWilaya(code);
    if (!code) { if (territory?.bbox) fitBbox(territory.bbox); else mapRef.current?.zoomTo(3.0, 33.5, 5); return; }
    const w = (wilayas.data ?? []).find((x: any) => String(x.code) === code);
    if (!w) return;
    setVisible((v) => new Set(v).add('wilayas'));
    try {
      const r = (await api<any[]>('/layers/search', { params: { q: w.nom_fr } })).find((x) => x.type === 'wilaya');
      if (r) goTo(r); else if (w.lon && w.lat) mapRef.current?.zoomTo(w.lon, w.lat, 9);
    } catch { if (w.lon && w.lat) mapRef.current?.zoomTo(w.lon, w.lat, 9); }
  };

  useEffect(() => {
    const alertId = params.get('alert');
    const lon = Number(params.get('lon')), lat = Number(params.get('lat'));
    if (alertId) api(`/alerts/${alertId}`).then((a) => mapRef.current?.zoomTo(a.lon, a.lat, 13)).catch(() => {});
    else if (lon && lat) setTimeout(() => mapRef.current?.zoomTo(lon, lat, Number(params.get('z') ?? 13)), 200);
    else if (territory?.bbox) setTimeout(() => fitBbox(territory.bbox!), 200); // ouverture centrée sur le territoire de l'utilisateur
  }, [params]);
  const fitBbox = ([w, s, e, n]: number[]) => mapRef.current?.fitGeoJSON({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } });

  useRealtime(['alert:upsert', 'fire:upsert', 'resource:update', 'layers:refresh', 'satellite:detections'], (_p, ev) => {
    const ids = ev === 'alert:upsert' ? ['alerts', 'detections', 'reports', 'missions'] : ev === 'fire:upsert' ? ['perimeters', 'ignitions', 'alerts', 'simulated'] : ev === 'resource:update' ? ['drones', 'stations', 'tracks'] : ev === 'satellite:detections' ? ['detections', 'detection_footprints', 'alerts'] : undefined;
    mapRef.current?.refresh(ids);
  });

  const toggle = (id: string) => setVisible((v) => { const n = new Set(v); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const groups = [...new Set(LAYERS.map((l) => l.group))];

  // Recherche : « lat, lon » ou nom de commune, wilaya, massif, enjeu, poste de vigie (serveur, sans accents)
  const [results, setResults] = useState<any[] | null>(null);
  useEffect(() => {
    const q = search.trim();
    if (q.length < 2 || /^-?\d+(\.\d+)?\s*[,; ]/.test(q)) { setResults(null); return; }
    const t = setTimeout(() => api('/layers/search', { params: { q } }).then(setResults).catch(() => setResults([])), 250);
    return () => clearTimeout(t);
  }, [search]);
  const goTo = (r: any) => {
    const [w, s, e, n] = r.bbox.map(Number);
    if (e - w < 1e-6 && n - s < 1e-6) mapRef.current?.zoomTo(r.lon, r.lat, 14);
    else mapRef.current?.fitGeoJSON({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } });
    if (r.type === 'commune') setVisible((v) => new Set(v).add('communes'));
    if (r.type === 'massif') setVisible((v) => new Set(v).add('forests'));
    if (r.type === 'enjeu') setVisible((v) => new Set(v).add('sensitive'));
    setResults(null);
  };
  const doSearch = () => {
    const m = search.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)$/);
    if (m) { mapRef.current?.zoomTo(Number(m[2]), Number(m[1]), 13); return; } // saisie « lat, lon »
    if (results?.length) goTo(results[0]);
  };
  const TYPE_LABEL: Record<string, string> = { commune: 'Commune', wilaya: 'Wilaya', massif: 'Massif forestier', enjeu: 'Enjeu', vigie: 'Poste de vigie' };

  const toolbar = (
    <div className="flex items-center gap-2 text-xs">
      <label className="flex items-center gap-1" title="Fond de carte">
        <span className="text-gray-500">Fond</span>
        <select className={TB} value={basemap} onChange={(e) => setBasemap(e.target.value as Basemap)}>
          <option value="osm">Plan (OpenStreetMap)</option><option value="topo">Relief (OpenTopoMap)</option>
          <option value="imagery">Satellite (Esri)</option><option value="none">Aucun (hors connexion)</option>
        </select>
      </label>
      <span className="h-6 w-px bg-gray-200" />
      <div className="flex items-center gap-1" title="Mesures géodésiques : cliquez sur la carte, double-clic pour terminer">
        {([['line', '📏 Distance'], ['area', '⬠ Surface']] as const).map(([m, l]) => (
          <button key={m} onClick={() => { setMeasure(measure === m ? 'none' : m); setMeasureText(''); }}
            className={cx('h-8 whitespace-nowrap rounded-md border px-2', measure === m ? 'border-forest-700 bg-forest-700 text-white' : 'border-gray-300 bg-white hover:bg-gray-50')}>{l}</button>
        ))}
        {measure !== 'none' && (
          <span className="flex h-8 items-center gap-1 whitespace-nowrap rounded-md bg-gray-100 px-2 font-mono">
            {measureText || 'cliquez sur la carte, double-clic pour finir'}
            <button className="ms-1 text-gray-500 hover:text-gray-800" title="Effacer la mesure" onClick={() => { setMeasure('none'); setMeasureText(''); }}>✕</button>
          </span>
        )}
      </div>
      <span className="h-6 w-px bg-gray-200" />
      <label className="flex items-center gap-1">
        <span className="text-gray-500">Wilaya</span>
        <select className={TB + ' min-w-[9rem] max-w-[11rem] shrink-0'} value={wilaya} onChange={(e) => chooseWilaya(e.target.value)}>
          <option value="">{territory?.wilayas ? 'Tout mon territoire' : 'National'}</option>
          {inTerritory(wilayas.data).map((w: any) => <option key={w.code} value={w.code}>{String(w.code).padStart(2, '0')} – {w.nom_fr}</option>)}
        </select>
      </label>
      <span className="h-6 w-px bg-gray-200" />
      <label className="flex items-center gap-1" title="Sans période : alertes 7 j, détections et signalements 72 h ; périmètres et éclosions : tout l'historique">
        <span className="text-gray-500">Période</span>
        <select className={TB + ' max-w-[12rem]'} value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
          <option value="defaut">Par défaut</option><option value="24h">24 dernières heures</option><option value="72h">72 dernières heures</option>
          <option value="7j">7 derniers jours</option><option value="30j">30 derniers jours</option><option value="saison">Depuis le 1er juin</option><option value="perso">{from || to ? `${from || '…'} → ${to || '…'}` : 'Dates personnalisées…'}</option>
        </select>
      </label>
    </div>
  );

  return (
    <div className="flex h-full">
      {headerEl && createPortal(toolbar, headerEl)}
      <aside className="w-80 shrink-0 space-y-3 overflow-y-auto border-e bg-white p-3 text-sm">
        <div>
          <div className="mb-1 text-xs font-semibold uppercase text-gray-500">Recherche</div>
          <div className="flex gap-1">
            <input className={inputCls} placeholder="Commune, wilaya, massif… ou « lat, lon »" value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && doSearch()} />
            <Button size="sm" onClick={doSearch}>OK</Button>
          </div>
          {results && (
            <ul className="mt-1 max-h-64 overflow-y-auto rounded-md border bg-white shadow-sm">
              {!results.length && <li className="px-2 py-1.5 text-xs text-gray-500">Aucun résultat</li>}
              {results.map((r, i) => (
                <li key={i}><button className="w-full px-2 py-1.5 text-left hover:bg-gray-50" onClick={() => goTo(r)}>
                  <span className="font-medium">{r.nom}</span>
                  <span className="ms-1 text-xs text-gray-500">{TYPE_LABEL[r.type] ?? r.type}{r.contexte ? ` · ${r.contexte}` : ''}</span>
                </button></li>
              ))}
            </ul>
          )}
        </div>
        <p className="text-[11px] text-gray-500">Fond de carte, mesures, wilaya et période : barre d'outils en haut de l'écran.</p>
        {groups.map((g) => (
          <div key={g}>
            <div className="mb-1 text-xs font-semibold uppercase text-gray-500">{g}</div>
            {LAYERS.filter((l) => l.group === g).map((l) => (
              <div key={l.id} className={cx('py-0.5', !l.available && 'opacity-50')}>
                <label className="flex items-start gap-2">
                  <input type="checkbox" className="mt-0.5 accent-forest-700" disabled={!l.available} checked={visible.has(l.id)} onChange={() => toggle(l.id)} />
                  <span>{l.label}{l.note && <span className="block text-[11px] text-gray-500">{l.available ? l.note : `Non disponible – ${l.note}`}</span>}</span>
                </label>
                {visible.has(l.id) && l.raster && (
                  <div className="ms-6 mt-0.5 space-y-0.5">
                    {rasterInfo[l.id] === null && <div className="text-[11px] text-amber-700">Aucune carte produite (voir page Risque &amp; IA)</div>}
                    {rasterInfo[l.id] && <>
                      <div className="text-[11px] text-gray-600">{rasterInfo[l.id].metadata?.titre}{rasterInfo[l.id].is_demo && <span className="ms-1 text-purple-700">[démo]</span>}</div>
                      {rasterInfo[l.id].classes.labels.map((lab: string, i: number) => (
                        <div key={lab} className="flex items-center gap-2 text-[11px] text-gray-600"><LegendSwatch shape="square" color={RISK_CLASS_COLORS[i]} />{lab}
                          <span className="text-gray-400">{i === 0 ? `< ${fmtBreak(rasterInfo[l.id].classes.breaks[0])}` : i < 4 ? `${fmtBreak(rasterInfo[l.id].classes.breaks[i - 1])} – ${fmtBreak(rasterInfo[l.id].classes.breaks[i])}` : `≥ ${fmtBreak(rasterInfo[l.id].classes.breaks[3])}`}</span></div>
                      ))}
                      <div className="text-[10px] text-gray-500">{rasterInfo[l.id].classes.method} – non calibré</div>
                    </>}
                  </div>
                )}
                {visible.has(l.id) && l.legend && (
                  <div className="ms-6 mt-0.5 space-y-0.5">
                    {l.legend.map((x) => <div key={x.label} className="flex items-center gap-2 text-[11px] text-gray-600"><LegendSwatch shape={x.shape} color={x.color} />{x.label}</div>)}
                  </div>
                )}
              </div>
            ))}
          </div>
        ))}
        <p className="border-t pt-2 text-[11px] text-gray-500">Symboles à bord pointillé violet : données de démonstration fictives.</p>
      </aside>
      <div className="relative min-w-0 flex-1">
        {period === 'perso' && (
          <div className="absolute start-14 top-3 z-10 flex items-center gap-2 rounded-lg border bg-white px-3 py-2 text-xs shadow">
            <span className="font-medium">Période</span>
            <label className="flex items-center gap-1">du <input type="date" className={TB} value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} /></label>
            <label className="flex items-center gap-1">au <input type="date" className={TB} value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></label>
            <button className="text-gray-500 hover:text-gray-800" title="Revenir à la période par défaut" onClick={() => { setPeriod('defaut'); setFrom(''); setTo(''); }}>✕</button>
          </div>
        )}
        <MapView ref={mapRef} visible={visible} filters={filters} basemap={basemap} measure={measure} onMeasure={setMeasureText} onSelect={setSel}
          onRasterInfo={(id, info) => setRasterInfo((r) => ({ ...r, [id]: info }))} />
        {sel && (
          <div className="absolute end-3 top-3 z-10 w-80 rounded-lg border bg-white shadow-lg">
            <div className="flex items-center justify-between border-b px-3 py-2">
              <span className="text-sm font-semibold">{sel.layer.label}</span>
              <button onClick={() => setSel(null)} className="text-gray-500">✕</button>
            </div>
            <dl className="max-h-80 overflow-y-auto px-3 py-2 text-xs">
              {Object.entries(sel.props).filter(([k]) => POPUP_LABELS[k]).map(([k, v]) => (
                <div key={k} className="flex justify-between gap-2 border-b border-gray-50 py-0.5"><dt className="text-gray-500">{POPUP_LABELS[k]}</dt><dd className="text-end font-medium">{formatValue(k, v)}</dd></div>
              ))}
              <div className="flex justify-between py-0.5"><dt className="text-gray-500">Coordonnées</dt><dd className="font-mono">{sel.lonlat[1].toFixed(5)}, {sel.lonlat[0].toFixed(5)}</dd></div>
            </dl>
            <div className="flex gap-2 border-t px-3 py-2">
              {sel.layer.id === 'alerts' && <Link className="text-sm font-medium text-forest-700 hover:underline" to={`/alertes/${sel.props.id}`}>Ouvrir l'alerte →</Link>}
              {sel.props.alert_id && sel.layer.id !== 'alerts' && <Link className="text-sm font-medium text-forest-700 hover:underline" to={`/alertes/${sel.props.alert_id}`}>Alerte liée →</Link>}
              {sel.layer.id === 'simulated' && <span className="text-xs text-violet-700">Résultat de SIMULATION – pas une surface brûlée</span>}
              {(sel.layer.id === 'ignitions' || sel.layer.id === 'perimeters') && <Link className="text-sm font-medium text-forest-700 hover:underline" to={`/incendies/${sel.props.fire_id ?? sel.props.id}`}>Dossier incendie →</Link>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
