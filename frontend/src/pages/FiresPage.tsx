import { useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Bar, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Fill, Stroke, Style, Text, RegularShape } from 'ol/style';
import { api } from '../services/api';
import { useAuth, useTerritoryFilter } from '../services/auth';
import { useRealtime } from '../services/realtime';
import MapView, { type MapHandle } from '../maps/MapView';
import SimulationsPanel from '../fires/SimulationsPanel';
import { FireEditModal, HistoryImport, HistoryStats } from '../fires/HistoryTools';
import { Button, Card, cx, DemoTag, Empty, ErrorMsg, Field, dateLocale, fmtDate, inputCls, Modal, useData } from '../components/ui';

const FIRE_STATUS: Record<string, string> = { actif: 'bg-red-100 text-red-800', maitrise: 'bg-amber-100 text-amber-800', eteint: 'bg-gray-100 text-gray-600' };

export default function FiresPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const [f, setF] = useState({ status: '', year: '', wilaya: '', historical: '', cause: '', vegetation: '' });
  const [page, setPage] = useState(1);
  const [tab, setTab] = useState<'liste' | 'stats' | 'import'>('liste');
  const { can } = useAuth();
  const list = useData(() => api('/fires', { params: { ...f, page, pageSize: 50 } }), [JSON.stringify(f), page]);
  const wilayas = useData(() => api('/public/wilayas'), []);
  const inTerritory = useTerritoryFilter();
  useRealtime('fire:upsert', () => list.reload());
  if (id) return <FireDetail id={id} onBack={() => nav('/incendies')} />;
  const years = Array.from({ length: 8 }, (_, i) => new Date().getFullYear() - i);
  return (
    <div className="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold">Incendies – base nationale {list.data && <span className="text-sm font-normal text-gray-500">({list.data.total})</span>}</h1>
        <div className="flex gap-2">
          <Button size="sm" variant={tab === 'liste' ? 'primary' : 'secondary'} onClick={() => setTab('liste')}>Liste</Button>
          <Button size="sm" variant={tab === 'stats' ? 'primary' : 'secondary'} onClick={() => setTab('stats')}>Statistiques</Button>
          {can('imports.run') && <Button size="sm" variant={tab === 'import' ? 'primary' : 'secondary'} onClick={() => setTab('import')}>Importer des données historiques</Button>}
        </div>
      </div>
      {tab === 'stats' && <HistoryStats />}
      {tab === 'import' && <HistoryImport onDone={() => list.reload()} />}
      {tab === 'liste' && <>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-6">
        <select className={inputCls} value={f.status} onChange={(e) => { setPage(1); setF({ ...f, status: e.target.value }); }}><option value="">Tous statuts</option><option value="actif">Actifs</option><option value="maitrise">Maîtrisés</option><option value="eteint">Éteints</option></select>
        <select className={inputCls} value={f.year} onChange={(e) => { setPage(1); setF({ ...f, year: e.target.value }); }}><option value="">Toutes années</option>{years.map((y) => <option key={y}>{y}</option>)}</select>
        <select className={inputCls} value={f.wilaya} onChange={(e) => { setPage(1); setF({ ...f, wilaya: e.target.value }); }}><option value="">Toutes wilayas</option>{inTerritory(wilayas.data).map((w: any) => <option key={w.code} value={w.code}>{w.code} – {w.nom_fr}</option>)}</select>
        <select className={inputCls} value={f.historical} onChange={(e) => { setPage(1); setF({ ...f, historical: e.target.value }); }}><option value="">Opérationnels et historiques</option><option value="false">Opérationnels</option><option value="true">Historiques</option></select>
        <input className={inputCls} placeholder="Cause" value={f.cause} onChange={(e) => setF({ ...f, cause: e.target.value })} />
        <input className={inputCls} placeholder="Végétation / essence" value={f.vegetation} onChange={(e) => setF({ ...f, vegetation: e.target.value })} />
      </div>
      <ErrorMsg error={list.error} />
      <Card>
        <table className="w-full text-sm">
          <thead><tr className="border-b text-xs text-gray-500"><th className="py-1 text-start">Code</th><th className="text-start">Statut</th><th className="text-start">Détection</th><th className="text-start">Wilaya</th><th className="text-start">Végétation</th><th className="text-start">Cause</th><th className="text-end">Surface (dernier périmètre)</th></tr></thead>
          <tbody>
            {list.data?.items.map((x: any) => (
              <tr key={x.id} onClick={() => nav(`/incendies/${x.id}`)} className="cursor-pointer border-b last:border-0 hover:bg-gray-50">
                <td className="py-1.5 font-mono text-xs">{x.code} <DemoTag show={x.is_demo} /></td>
                <td><span className={cx('rounded px-1.5 text-xs', FIRE_STATUS[x.status])}>{FIRE_LABEL[x.status]}</span>{x.is_historical && <span className="ms-1 text-[10px] text-gray-500">historique</span>}</td>
                <td className="text-xs">{fmtDate(x.first_detected_at)}</td><td className="text-xs">{x.wilaya}</td><td className="text-xs">{x.vegetation_type ?? '—'}</td><td className="text-xs">{x.cause_probable ?? '—'}</td>
                <td className="text-end tabular-nums">{x.last_area_ha != null ? `${Number(x.last_area_ha).toFixed(1)} ha` : '—'}{x.is_final && <span className="ms-1 text-[10px] text-gray-500">final</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.items.length === 0 && <Empty>Aucun incendie</Empty>}
        {list.data && list.data.total > 50 && (
          <div className="mt-2 flex justify-between text-sm">
            <Button size="sm" variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Précédent</Button><span>Page {page}</span>
            <Button size="sm" variant="secondary" disabled={page * 50 >= list.data.total} onClick={() => setPage(page + 1)}>Suivant</Button>
          </div>
        )}
      </Card>
      </>}
    </div>
  );
}

const FIRE_LABEL: Record<string, string> = { actif: 'Actif', maitrise: 'Maîtrisé', eteint: 'Éteint' };
const FIRE_MAP_LAYERS = new Set(['forests', 'sensitive']);
const PALETTE = ['#fde68a', '#fdba74', '#fb923c', '#f97316', '#ea580c', '#c2410c', '#9a3412'];

function FireDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const { can } = useAuth();
  const nav = useNavigate();
  const mapRef = useRef<MapHandle>(null);
  const d = useData(() => api(`/fires/${id}`), [id]);
  const [addOpen, setAddOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useRealtime('fire:upsert', (p) => p.id === id && d.reload());

  const overlays = useMemo(() => {
    if (!d.data) return [];
    const ev = d.data.evolution as any[];
    const perims = {
      type: 'FeatureCollection',
      features: ev.map((p, i) => ({ type: 'Feature', geometry: p.geometry, properties: { i, n: ev.length, label: new Date(p.observed_at).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' }) } })).reverse(),
    };
    const fresh = { type: 'FeatureCollection', features: ev.filter((p) => p.new_burned_geometry).slice(-1).map((p) => ({ type: 'Feature', geometry: p.new_burned_geometry, properties: {} })) };
    const ign = { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [d.data.lon, d.data.lat] }, properties: {} }] };
    return [
      { id: 'perims', geojson: perims, fit: true, style: (f: any) => { const c = PALETTE[Math.min(PALETTE.length - 1, Math.round((f.get('i') / Math.max(1, f.get('n') - 1)) * (PALETTE.length - 1)))]; return new Style({ fill: new Fill({ color: c + '99' }), stroke: new Stroke({ color: '#7c2d12', width: 1.5 }), text: new Text({ text: f.get('label'), font: '11px sans-serif', overflow: true, fill: new Fill({ color: '#431407' }) }) }); } },
      { id: 'fresh', geojson: fresh, style: new Style({ stroke: new Stroke({ color: '#dc2626', width: 3, lineDash: [6, 4] }) }) },
      { id: 'ign', geojson: ign, style: new Style({ image: new RegularShape({ points: 3, radius: 10, fill: new Fill({ color: '#b91c1c' }), stroke: new Stroke({ color: '#fff', width: 2 }) }) }) },
    ];
  }, [d.data]);

  if (d.error) return <div className="p-4"><ErrorMsg error={d.error} /></div>;
  if (!d.data) return <Empty>Chargement…</Empty>;
  const f = d.data;
  const ev = f.evolution as any[];
  const last = ev[ev.length - 1];

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <button onClick={onBack} className="text-xs text-gray-500 hover:underline">← Incendies</button>
          <h1 className="flex items-center gap-2 text-xl font-semibold"><span className="font-mono">{f.code}</span><span className={cx('rounded px-2 text-sm', FIRE_STATUS[f.status])}>{FIRE_LABEL[f.status]}</span><DemoTag show={f.is_demo} />{f.is_historical && <span className="text-sm font-normal text-gray-500">(historique)</span>}</h1>
          <div className="text-sm text-gray-600">{f.wilaya}{f.commune && ` · ${f.commune}`} · éclosion {f.lat.toFixed(5)}, {f.lon.toFixed(5)} · {f.vegetation_type ?? 'végétation non renseignée'}</div>
          <div className="text-xs text-gray-500">Détecté {fmtDate(f.first_detected_at)}{f.estimated_ignition_at && ` · éclosion estimée ${fmtDate(f.estimated_ignition_at)}`}{f.controlled_at && ` · maîtrisé ${fmtDate(f.controlled_at)}`}{f.responsible_name && ` · suivi : ${f.responsible_name}`}</div>
        </div>
        <div className="flex flex-wrap gap-2">
          {f.alert_id && <Button variant="secondary" onClick={() => nav(`/alertes/${f.alert_id}`)}>Alerte {f.alert_code}</Button>}
          {can('history.edit') && <Button variant="secondary" onClick={() => setEditOpen(true)}>Modifier la fiche</Button>}
          {can('fires.manage') && !f.is_historical && <>
            <Button onClick={() => setAddOpen(true)}>Ajouter un périmètre observé</Button>
            {['actif', 'maitrise', 'eteint'].filter((s) => s !== f.status).map((s) => <Button key={s} variant="secondary" onClick={async () => { try { await api(`/fires/${id}/status`, { body: { status: s } }); d.reload(); } catch (e) { setErr(e); } }}>→ {FIRE_LABEL[s]}</Button>)}
          </>}
        </div>
      </div>
      <ErrorMsg error={err} />
      <div className="grid gap-4 xl:grid-cols-5">
        <Card title="Périmètres observés (du plus ancien au plus récent : jaune → brun ; tireté rouge = zone nouvellement brûlée)" className="xl:col-span-3">
          <div className="h-[420px] overflow-hidden rounded"><MapView ref={mapRef} visible={FIRE_MAP_LAYERS} overlays={overlays} initialView={{ lon: f.lon, lat: f.lat, zoom: 13 }} /></div>
          <p className="mt-2 text-xs text-gray-500">Périmètres OBSERVÉS uniquement. Les périmètres simulés sont présentés séparément ci-dessous.</p>
        </Card>
        <Card title="Indicateurs" className="xl:col-span-2">
          {last ? (
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div><dt className="text-xs text-gray-500">Surface brûlée (dernier périmètre)</dt><dd className="text-xl font-semibold tabular-nums">{last.area_ha} ha</dd><dd className="text-xs text-gray-500">{fmtDate(last.observed_at)}</dd></div>
              <div><dt className="text-xs text-gray-500">Surface nouvellement brûlée</dt><dd className="text-xl font-semibold tabular-nums">{last.increment_ha ?? '—'} ha</dd><dd className="text-xs text-gray-500">depuis le périmètre précédent</dd></div>
              <div><dt className="text-xs text-gray-500">Vitesse moyenne d'expansion</dt><dd className="text-xl font-semibold tabular-nums">{last.expansion_ha_h ?? '—'} ha/h</dd></div>
              <div><dt className="text-xs text-gray-500">Direction dominante</dt><dd className="text-xl font-semibold tabular-nums">{last.direction_deg != null ? `${last.direction_deg}°` : '—'}</dd><dd className="text-xs text-gray-500">centroïde précédent → zone nouvelle</dd></div>
            </dl>
          ) : <p className="text-sm text-gray-500">Aucun périmètre enregistré.</p>}
          {ev.length > 1 && (
            <div className="mt-4 h-48">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={ev.map((p) => ({ ...p, t: new Date(p.observed_at).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' }) }))}>
                  <CartesianGrid strokeDasharray="3 3" /><XAxis dataKey="t" fontSize={11} /><YAxis fontSize={11} /><Tooltip /><Legend />
                  <Bar dataKey="increment_ha" name="Nouvellement brûlé (ha)" fill="#fb923c" /><Line dataKey="area_ha" name="Surface totale (ha)" stroke="#9a3412" />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>
      </div>
      <Card title="Historique des périmètres">
        <table className="w-full text-sm">
          <thead><tr className="border-b text-xs text-gray-500"><th className="py-1 text-start">Date</th><th className="text-start">Source</th><th className="text-end">Surface totale</th><th className="text-end">Δ surfaces totales</th><th className="text-end">Nouvellement brûlé</th><th className="text-end">Expansion</th><th className="text-end">Direction</th><th className="text-start ps-3">Commentaire</th></tr></thead>
          <tbody>{ev.map((p) => (
            <tr key={p.id} className="border-b last:border-0"><td className="py-1 text-xs">{fmtDate(p.observed_at)}{p.is_final && ' (final)'}</td><td className="text-xs">{p.source}</td>
              <td className="text-end tabular-nums">{p.area_ha} ha</td><td className="text-end tabular-nums text-gray-500">{p.area_change_ha ?? '—'}</td><td className="text-end tabular-nums">{p.increment_ha ?? '—'}</td>
              <td className="text-end tabular-nums">{p.expansion_ha_h != null ? `${p.expansion_ha_h} ha/h` : '—'}</td><td className="text-end tabular-nums">{p.direction_deg != null ? `${p.direction_deg}°` : '—'}</td><td className="ps-3 text-xs text-gray-600">{p.comment}</td></tr>
          ))}</tbody>
        </table>
        <p className="mt-2 text-xs text-gray-500">« Nouvellement brûlé » = différence géométrique entre périmètres ; elle peut différer de « Δ surfaces totales » si un contour a été rectifié.</p>
      </Card>
      {(f.damages || f.weather_snapshot || f.declared_area_ha || f.quality_flags) && (
        <Card title="Informations historiques">
          <dl className="grid gap-2 text-sm md:grid-cols-3">
            <div><dt className="text-xs text-gray-500">Statut de confirmation</dt><dd>{f.confirmation_status}</dd></div>
            <div><dt className="text-xs text-gray-500">Superficie déclarée</dt><dd>{f.declared_area_ha != null ? `${f.declared_area_ha} ha` : '—'}</dd></div>
            <div><dt className="text-xs text-gray-500">Cause probable</dt><dd>{f.cause_probable ?? '—'}</dd></div>
            {f.weather_snapshot && <div className="md:col-span-3"><dt className="text-xs text-gray-500">Conditions météorologiques</dt><dd className="text-xs">{Object.entries(f.weather_snapshot).map(([k, v]) => `${k} : ${v}`).join(' · ')}</dd></div>}
            {f.damages && <div className="md:col-span-3"><dt className="text-xs text-gray-500">Dommages</dt><dd className="text-xs">{Object.entries(f.damages).map(([k, v]) => `${k.replace(/_/g, ' ')} : ${v}`).join(' · ')}</dd></div>}
            {f.quality_flags?.avertissements?.length > 0 && <div className="md:col-span-3 text-xs text-amber-700">Contrôle à l'import : {f.quality_flags.avertissements.join(' ; ')} (géolocalisation : {f.quality_flags.geolocalisation})</div>}
          </dl>
        </Card>
      )}
      <SimulationsPanel fire={f} />
      <AddPerimeter open={addOpen} fireId={id} onClose={() => setAddOpen(false)} onDone={() => { setAddOpen(false); d.reload(); }} />
      <FireEditModal open={editOpen} fire={f} onClose={() => setEditOpen(false)} onDone={() => { setEditOpen(false); d.reload(); }} />
    </div>
  );
}

function AddPerimeter({ open, fireId, onClose, onDone }: { open: boolean; fireId: string; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState({ observed_at: new Date().toISOString().slice(0, 16), source: 'drone', text: '', is_final: false, comment: '' });
  const [err, setErr] = useState<unknown>(null);
  const readFile = async (file: File) => setV({ ...v, text: await file.text() });
  const submit = async () => {
    try {
      const gj = JSON.parse(v.text);
      const geometry = gj.type === 'FeatureCollection' ? gj.features[0]?.geometry : gj.type === 'Feature' ? gj.geometry : gj;
      await api(`/fires/${fireId}/perimeters`, { body: { observed_at: new Date(v.observed_at).toISOString(), source: v.source, geometry, is_final: v.is_final, comment: v.comment || undefined } });
      onDone();
    } catch (e) { setErr(e instanceof SyntaxError ? new Error('GeoJSON illisible') : e); }
  };
  return (
    <Modal open={open} title="Ajouter un périmètre observé" onClose={onClose} wide>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Date et heure d'observation"><input type="datetime-local" className={inputCls} value={v.observed_at} onChange={(e) => setV({ ...v, observed_at: e.target.value })} /></Field>
        <Field label="Source"><select className={inputCls} value={v.source} onChange={(e) => setV({ ...v, source: e.target.value })}><option value="drone">Drone</option><option value="satellite">Image satellitaire</option><option value="gps_terrain">GPS de terrain</option><option value="import_fichier">Import de fichier</option><option value="saisie_manuelle">Saisie manuelle</option></select></Field>
        <div className="col-span-2">
          <Field label="Géométrie GeoJSON (Polygon / MultiPolygon, WGS84)" hint="SHP et KML : convertir au préalable, ex. ogr2ogr -f GeoJSON -t_srs EPSG:4326 sortie.geojson entree.shp (voir docs/api.md)">
            <textarea rows={6} className={cx(inputCls, 'font-mono text-xs')} value={v.text} onChange={(e) => setV({ ...v, text: e.target.value })} placeholder='{"type":"Polygon","coordinates":[[[lon,lat],…]]}' />
          </Field>
          <label className="mt-1 inline-block cursor-pointer text-xs text-forest-700 hover:underline">… ou charger un fichier .geojson<input type="file" accept=".geojson,.json" hidden onChange={(e) => e.target.files?.[0] && readFile(e.target.files[0])} /></label>
        </div>
        <Field label="Commentaire"><input className={inputCls} value={v.comment} onChange={(e) => setV({ ...v, comment: e.target.value })} /></Field>
        <label className="flex items-end gap-2 text-sm"><input type="checkbox" className="accent-forest-700" checked={v.is_final} onChange={(e) => setV({ ...v, is_final: e.target.checked })} />Périmètre final</label>
        <div className="col-span-2"><ErrorMsg error={err} /></div>
        <div className="col-span-2 flex justify-end"><Button disabled={!v.text} onClick={submit}>Enregistrer</Button></div>
      </div>
    </Modal>
  );
}
