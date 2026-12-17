import { useEffect, useMemo, useState } from 'react';
import { Fill, Stroke, Style, Text } from 'ol/style';
import { api } from '../services/api';
import { useAuth } from '../services/auth';
import { useRealtime } from '../services/realtime';
import MapView from '../maps/MapView';
import { Button, Card, cx, DemoTag, Empty, ErrorMsg, Field, dateLocale, fmtDate, inputCls, useData } from '../components/ui';

const MODEL_COLORS: Record<string, string> = { rothermel_mtt: '#dc2626', huygens_ellipse: '#2563eb', hybride_calibre: '#7c3aed', ia_emulateur_rf: '#059669' };
const HORIZONS = [15, 30, 60, 120, 360];
const TRIGGER_LABEL: Record<string, string> = { manuel: 'manuel', automatique: 'automatique (cycle horaire)', evenement: '⚡ événement' };
const DECISION_LABEL: Record<string, [string, string]> = {
  relance: ['Relancée', 'bg-green-100 text-green-800'], trop_recent: ['Non relancée : simulation trop récente', 'bg-gray-100 text-gray-600'],
  moteur_indisponible: ['Non relancée : moteur arrêté', 'bg-amber-100 text-amber-800'], deja_en_cours: ['Déjà en cours', 'bg-gray-100 text-gray-600'],
  echec: ['Échec', 'bg-red-100 text-red-700'], ecart_faible: ['Écart faible', 'bg-gray-100 text-gray-600'],
};
const ORIGINE: Record<string, string> = { observation: 'mesuré', prevision: 'prévu', saisie: 'saisi' };

/** Vent que la prochaine simulation utilisera : mesures depuis le départ, puis prévisions. */
function WindCard({ summary, weather }: { summary: any; weather: any }) {
  const v = summary?.vent;
  if (!v) return null;
  const pts = [{ at: v.initial.at, kmh: v.initial.kmh, from: v.initial.from, origine: 'départ' }, ...v.serie].slice(0, 14);
  return (
    <Card title="Vent pris en compte par la prochaine simulation">
      <p className="mb-2 text-xs text-gray-600">{weather?.forecast_source ?? 'Vent supposé constant : ni mesure après le départ, ni prévision horaire disponible.'}</p>
      {v.serie.length > 0 && <div className="flex flex-wrap gap-1 text-[11px]">{pts.map((p: any, i: number) => (
        <span key={i} className={cx('rounded border px-1.5 py-0.5', p.origine === 'observation' ? 'border-blue-300 bg-blue-50' : p.origine === 'prevision' ? 'border-violet-300 bg-violet-50' : 'border-gray-300')}>
          {new Date(p.at).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' })} · {p.kmh == null ? '?' : Math.round(p.kmh)} km/h du {p.from == null ? '?' : Math.round(p.from)}° <i className="text-gray-500">{ORIGINE[p.origine] ?? p.origine}</i>
        </span>))}{v.serie.length > 13 && <span className="text-gray-400">… {v.serie.length - 13} de plus</span>}</div>}
    </Card>
  );
}

/** Relances sur événement : changement de vent mesuré, nouveau périmètre ; réglages des seuils. */
function EventsCard({ fire }: { fire: any }) {
  const { can } = useAuth();
  const ev = useData(() => api(`/simulations/fires/${fire.id}/evenements`), [fire.id]);
  useRealtime('fire:upsert', (p) => p.id === fire.id && ev.reload());
  const [edit, setEdit] = useState<any | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const r = ev.data?.reglages;
  const save = async () => {
    setErr(null);
    try { await api('/simulations/reglages-auto', { method: 'PUT', body: edit }); setEdit(null); ev.reload(); } catch (e) { setErr(e); }
  };
  return (
    <Card title="Relances automatiques sur événement" actions={can('settings.manage') && r && !edit ? <Button size="sm" variant="ghost" onClick={() => setEdit(r)}>Réglages…</Button> : undefined}>
      {r && <p className="mb-2 text-xs text-gray-600">{r.relance_evenement
        ? <>Une nouvelle simulation est lancée aussitôt si le vent mesuré à la station de référence s'écarte de celui de la dernière simulation de <b>≥ {r.ecart_direction_deg}°</b> en direction ou <b>≥ {r.ecart_vitesse_kmh} km/h</b> en vitesse, ou si un nouveau périmètre est observé (au plus une relance toutes les {r.delai_min_minutes} min pour le vent). {r.recalage_automatique ? 'Avec au moins 2 périmètres observés, le modèle calé sur les observations tourne aussi.' : ''}</>
        : <b>Relances sur événement désactivées</b>} Sinon, relance automatique toutes les heures.</p>}
      {edit && <div className="mb-3 grid gap-2 rounded border bg-gray-50 p-2 text-xs md:grid-cols-4">
        <label className="flex items-center gap-2 md:col-span-4"><input type="checkbox" checked={edit.relance_evenement} onChange={(e) => setEdit({ ...edit, relance_evenement: e.target.checked })} />Relancer sur événement</label>
        {([['ecart_direction_deg', 'Écart de direction (°)'], ['ecart_vitesse_kmh', 'Écart de vitesse (km/h)'], ['vent_calme_kmh', 'Vent calme sous (km/h)'], ['delai_min_minutes', 'Délai minimal (min)'], ['rayon_station_km', 'Rayon des stations (km)']] as const).map(([k, l]) => (
          <Field key={k} label={l}><input type="number" className={inputCls} value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: Number(e.target.value) })} /></Field>))}
        <label className="flex items-center gap-2"><input type="checkbox" checked={edit.recalage_automatique} onChange={(e) => setEdit({ ...edit, recalage_automatique: e.target.checked })} />Recalage automatique</label>
        <div className="flex gap-2 md:col-span-4"><Button size="sm" onClick={save}>Enregistrer</Button><Button size="sm" variant="secondary" onClick={() => setEdit(null)}>Annuler</Button></div>
        <div className="md:col-span-4"><ErrorMsg error={err} /></div>
      </div>}
      {!ev.data?.evenements?.length ? <Empty>Aucun événement examiné pour cet incendie.</Empty> : (
        <table className="w-full text-xs"><tbody>{ev.data.evenements.map((e: any) => (
          <tr key={e.id} className="border-t align-top">
            <td className="py-1 pe-2 whitespace-nowrap">{fmtDate(e.created_at)}</td>
            <td className="pe-2">{e.kind === 'vent' ? '💨 vent' : '🔥 périmètre'}</td>
            <td className="pe-2">{e.detail?.raison}{e.detail?.suppose && <div className="text-[10px] text-gray-500">supposé ({e.detail.suppose.origine}) : {Math.round(e.detail.suppose.kmh)} km/h du {Math.round(e.detail.suppose.from)}° · mesuré à {e.detail.station} : {Math.round(e.detail.mesure.kmh)} km/h du {e.detail.mesure.from == null ? '?' : Math.round(e.detail.mesure.from)}°</div>}
              {e.detail?.erreur && <div className="text-[10px] text-red-700">{e.detail.erreur}</div>}</td>
            <td><span className={cx('rounded px-1', DECISION_LABEL[e.decision]?.[1])}>{DECISION_LABEL[e.decision]?.[0] ?? e.decision}</span></td>
          </tr>))}</tbody></table>)}
    </Card>
  );
}
const NO_LAYERS = new Set(['forests']);

export default function SimulationsPanel({ fire }: { fire: any }) {
  const { can } = useAuth();
  const models = useData(() => api('/simulations/models'), []);
  const sims = useData(() => api(`/simulations/fires/${fire.id}`), [fire.id]);
  const [form, setForm] = useState<any>({ models: ['rothermel_mtt'], horizons_min: [30, 60, 120], ensemble_members: 10, start_from: 'dernier_perimetre', backtest: false, weather: {}, moisture: {}, resolution_m: 50 });
  const inputs = useData(() => api(`/simulations/fires/${fire.id}/inputs`, { params: { start_from: form.start_from, perimeter_id: form.perimeter_id } }), [fire.id, form.start_from, form.perimeter_id]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [view, setView] = useState<{ cid?: string; ids: string[] } | null>(null);
  useRealtime('fire:upsert', (p) => p.id === fire.id && sims.reload());

  const set = (patch: any) => setForm((f: any) => ({ ...f, ...patch }));
  const setW = (k: string, v: string) => setForm((f: any) => ({ ...f, weather: { ...f.weather, [k]: v === '' ? undefined : Number(v) } }));
  const setM = (k: string, v: string) => setForm((f: any) => ({ ...f, moisture: { ...f.moisture, [k]: v === '' ? undefined : Number(v) } }));
  const summary = inputs.data?.summary;
  const available = (models.data?.models ?? []).filter((m: any) => m.disponible);
  const hybridOk = (summary?.perimetres_anterieurs ?? 0) >= 2;

  const runSim = async () => {
    setBusy(true); setErr(null);
    try {
      const body = { ...form, terrain: form.slope_pct !== undefined && form.slope_pct !== '' ? { slope_pct: Number(form.slope_pct), aspect_deg: Number(form.aspect_deg ?? 0) } : undefined,
        fuel_override: form.fuel_override || undefined, wind_adjustment_factor: form.waf ? Number(form.waf) : undefined };
      delete body.slope_pct; delete body.aspect_deg; delete body.waf;
      const r = await api(`/simulations/fires/${fire.id}/run`, { body });
      setView({ cid: r.comparisonId ?? undefined, ids: r.simulationIds });
      sims.reload();
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };

  if (models.data && !models.data.available) return <Card title="Simulation de la propagation"><p className="text-sm text-gray-500">Moteur scientifique indisponible ({models.data.reason}).</p></Card>;

  return (
    <div className="space-y-4">
      {can('simulations.run') && (
        <Card title="Nouvelle simulation de propagation">
          <div className="grid gap-4 lg:grid-cols-3">
            <div className="space-y-2">
              <div className="text-xs font-semibold uppercase text-gray-500">Modèles (comparaison si plusieurs)</div>
              {available.map((m: any) => {
                const disabled = m.id === 'hybride_calibre' && !hybridOk;
                return (
                  <label key={m.id} className={cx('flex items-start gap-2 text-sm', disabled && 'opacity-50')} title={m.known_limits}>
                    <input type="checkbox" className="mt-0.5 accent-forest-700" disabled={disabled} checked={form.models.includes(m.id)}
                      onChange={(e) => set({ models: e.target.checked ? [...form.models, m.id] : form.models.filter((x: string) => x !== m.id) })} />
                    <span><span className="me-1 inline-block h-2 w-3 rounded-sm" style={{ background: MODEL_COLORS[m.id] }} />{m.name} <span className="text-xs text-gray-500">({m.family}, v{m.version})</span>
                      {disabled && <span className="block text-[11px] text-amber-700">Nécessite 2 périmètres observés avant le départ</span>}
                      {m.family === 'ia' && <span className="block text-[11px] text-amber-700">Entraîné sur données synthétiques – non validé</span>}</span>
                  </label>
                );
              })}
              {(models.data?.models ?? []).filter((m: any) => !m.disponible).length > 0 && (
                <details className="text-[11px] text-gray-500"><summary>Modèles non intégrés</summary>{models.data.models.filter((m: any) => !m.disponible).map((m: any) => <div key={m.id}>{m.nom} : {m.raison}</div>)}</details>
              )}
            </div>
            <div className="space-y-2">
              <Field label="Point de départ">
                <select className={inputCls} value={form.start_from} onChange={(e) => set({ start_from: e.target.value, perimeter_id: undefined })}>
                  <option value="dernier_perimetre">Dernier périmètre observé</option><option value="eclosion">Point d'éclosion</option><option value="perimetre">Périmètre observé choisi…</option>
                </select>
              </Field>
              {form.start_from === 'perimetre' && (
                <select className={inputCls} value={form.perimeter_id ?? ''} onChange={(e) => set({ perimeter_id: Number(e.target.value) })}>
                  <option value="">—</option>{inputs.data?.perimeters.map((p: any) => <option key={p.id} value={p.id}>{fmtDate(p.observed_at)} – {p.area_ha} ha ({p.source})</option>)}
                </select>
              )}
              <div>
                <div className="mb-1 text-xs font-medium text-gray-600">Horizons</div>
                <div className="flex flex-wrap gap-1">{HORIZONS.map((h) => (
                  <button key={h} onClick={() => set({ horizons_min: form.horizons_min.includes(h) ? form.horizons_min.filter((x: number) => x !== h) : [...form.horizons_min, h].sort((a: number, b: number) => a - b) })}
                    className={cx('rounded border px-2 py-0.5 text-xs', form.horizons_min.includes(h) ? 'border-forest-700 bg-forest-700 text-white' : 'border-gray-300')}>{h < 60 ? `${h} min` : `${h / 60} h`}</button>
                ))}</div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Membres d'ensemble"><input type="number" min={1} max={50} className={inputCls} value={form.ensemble_members} onChange={(e) => set({ ensemble_members: Number(e.target.value) })} /></Field>
                <Field label="Résolution (m)"><input type="number" min={10} max={500} className={inputCls} value={form.resolution_m} onChange={(e) => set({ resolution_m: Number(e.target.value) })} /></Field>
              </div>
              <label className={cx('flex items-center gap-2 text-sm', !summary?.perimetres_posterieurs && 'opacity-50')}>
                <input type="checkbox" className="accent-forest-700" disabled={!summary?.perimetres_posterieurs} checked={form.backtest} onChange={(e) => set({ backtest: e.target.checked })} />
                Comparer aux périmètres observés ultérieurs ({summary?.perimetres_posterieurs ?? 0})
              </label>
            </div>
            <div className="space-y-2">
              <div className="rounded bg-gray-50 p-2 text-xs text-gray-600">
                <b>Données retenues :</b> départ {summary?.depart ?? '…'} ; météo {summary?.station ? `${summary.station.code} (${summary.station.distance_km} km, ${fmtDate(summary.station.observee_a)})` : 'aucune station à moins de 50 km – saisir le vent'} ;
                FFMC {summary?.ffmc ? summary.ffmc.toFixed(1) : '—'} ; combustibles : {summary?.massifs?.join(', ') || 'aucun massif recensé à 30 km'}.
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Field label={`Vent km/h (${inputs.data?.weather?.wind_speed_kmh ?? '?'})`}><input type="number" className={inputCls} placeholder="station" onChange={(e) => setW('wind_speed_kmh', e.target.value)} /></Field>
                <Field label={`Vent venant de ° (${inputs.data?.weather?.wind_from_deg ?? '?'})`}><input type="number" className={inputCls} placeholder="station" onChange={(e) => setW('wind_from_deg', e.target.value)} /></Field>
                <Field label={`T °C (${inputs.data?.weather?.temp_c ?? '?'})`}><input type="number" className={inputCls} placeholder="station" onChange={(e) => setW('temp_c', e.target.value)} /></Field>
                <Field label={`HR % (${inputs.data?.weather?.rh_pct ?? '?'})`}><input type="number" className={inputCls} placeholder="station" onChange={(e) => setW('rh_pct', e.target.value)} /></Field>
              </div>
              <details className="text-sm">
                <summary className="cursor-pointer text-xs font-medium text-gray-600">Combustibles, humidités, pente (sinon : estimations signalées)</summary>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <Field label="Combustible uniforme"><select className={inputCls} value={form.fuel_override ?? ''} onChange={(e) => set({ fuel_override: e.target.value })}>
                    <option value="">Selon massifs (correspondance)</option>{models.data?.fuels?.filter((f: any) => f.code !== 'NB').map((f: any) => <option key={f.code} value={f.code}>{f.code} – {f.nom}{f.verifie ? '' : ' (à vérifier)'}</option>)}</select></Field>
                  <Field label="Facteur vent mi-flamme"><input type="number" step="0.05" className={inputCls} placeholder="0,4 (hypothèse)" onChange={(e) => set({ waf: e.target.value })} /></Field>
                  {['d1', 'd10', 'd100', 'herb', 'woody'].map((k) => <Field key={k} label={`Humidité ${k} (%)`}><input type="number" className={inputCls} placeholder="estimée" onChange={(e) => setM(k, e.target.value)} /></Field>)}
                  <Field label="Pente (%)"><input type="number" className={inputCls} placeholder="plat" onChange={(e) => set({ slope_pct: e.target.value })} /></Field>
                  <Field label="Exposition (° descente)"><input type="number" className={inputCls} onChange={(e) => set({ aspect_deg: e.target.value })} /></Field>
                </div>
              </details>
            </div>
          </div>
          <ErrorMsg error={err} />
          <div className="mt-3 flex items-center justify-between">
            <p className="text-xs text-gray-500">Les valeurs non mesurées ne sont jamais remplacées silencieusement : elles apparaissent dans les hypothèses de chaque résultat.</p>
            <Button disabled={busy || !form.models.length || !form.horizons_min.length} onClick={runSim}>{busy ? 'Calcul en cours…' : `Lancer ${form.models.length > 1 ? `la comparaison (${form.models.length} modèles)` : 'la simulation'}`}</Button>
          </div>
        </Card>
      )}
      {view && <SimulationView fire={fire} view={view} onClose={() => setView(null)} />}
      <WindCard summary={summary} weather={inputs.data?.weather} />
      <EventsCard fire={fire} />
      <Card title="Simulations enregistrées">
        {!sims.data?.length ? <Empty>Aucune simulation</Empty> : (
          <table className="w-full text-sm">
            <thead><tr className="border-b text-xs text-gray-500"><th className="py-1 text-start">Date</th><th className="text-start">Modèle</th><th className="text-start">Déclenchement</th><th className="text-start">Statut</th><th className="text-start">Surfaces prévues</th><th></th></tr></thead>
            <tbody>{sims.data.map((s: any) => (
              <tr key={s.id} className="border-b last:border-0">
                <td className="py-1 text-xs">{fmtDate(s.created_at)} <DemoTag show={s.is_demo} /></td>
                <td className="text-xs"><span className="me-1 inline-block h-2 w-3 rounded-sm" style={{ background: MODEL_COLORS[s.model_id] }} />{s.model_id} {s.comparison_id && <span className="text-gray-400">(comparaison)</span>}</td>
                <td className="text-xs">{TRIGGER_LABEL[s.trigger] ?? s.trigger}{s.created_by_name && ` – ${s.created_by_name}`}</td>
                <td className="text-xs">{s.status === 'echec' ? <span className="text-red-700" title={s.error}>échec : {s.error?.slice(0, 60)}</span> : s.status}</td>
                <td className="text-xs">{(s.areas ?? []).map((a: any) => `+${a.h}′ ${a.ha} ha`).join(' · ')}</td>
                <td><Button size="sm" variant="ghost" disabled={s.status !== 'terminee'} onClick={() => setView(s.comparison_id ? { cid: s.comparison_id, ids: [] } : { ids: [s.id] })}>Afficher</Button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </Card>
    </div>
  );
}

function SimulationView({ fire, view, onClose }: { fire: any; view: { cid?: string; ids: string[] }; onClose: () => void }) {
  const comp = useData(() => (view.cid ? api(`/simulations/comparison/${view.cid}`) : Promise.resolve(null)), [view.cid]);
  const ids = view.cid ? (comp.data?.simulations ?? []).filter((s: any) => s.status === 'terminee').map((s: any) => s.id) : view.ids;
  const details = useData(() => Promise.all(ids.map((id: string) => api(`/simulations/${id}`))), [ids.join(',')]);
  const horizons: number[] = details.data?.[0]?.horizons_min ?? [];
  const [h, setH] = useState<number | null>(null);
  const [showEnv, setShowEnv] = useState(true);
  const [showZones, setShowZones] = useState(true);
  useEffect(() => { if (horizons.length && (h === null || !horizons.includes(h))) setH(horizons[horizons.length - 1]); }, [horizons.join(',')]);
  const observed = fire.evolution as any[];

  const overlays = useMemo(() => {
    if (!details.data || h === null) return [];
    const out: any[] = [{
      id: 'obs', fit: true,
      geojson: { type: 'FeatureCollection', features: observed.map((p) => ({ type: 'Feature', geometry: p.geometry, properties: { t: new Date(p.observed_at).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' }) } })) },
      style: (f: any) => new Style({ stroke: new Stroke({ color: '#111827', width: 1.5 }), fill: new Fill({ color: 'rgba(17,24,39,0.12)' }), text: new Text({ text: `observé ${f.get('t')}`, font: '10px sans-serif', overflow: true }) }),
    }];
    if (showZones && comp.data?.zones?.divergence) {
      out.push({ id: 'div', geojson: comp.data.zones.divergence, style: new Style({ fill: new Fill({ color: 'rgba(234,179,8,0.25)' }) }) });
      out.push({ id: 'conv', geojson: comp.data.zones.convergence, style: new Style({ fill: new Fill({ color: 'rgba(220,38,38,0.25)' }), stroke: new Stroke({ color: '#991b1b', width: 1, lineDash: [2, 2] }) }) });
    }
    for (const s of details.data) {
      const c = MODEL_COLORS[s.model_id] ?? '#444';
      const feats = s.perimeters.filter((p: any) => p.horizon_min === h && (p.kind === 'prevu' || (showEnv && p.kind === 'enveloppe' && p.probability === 0.1)));
      out.push({ id: `sim-${s.id}`, geojson: { type: 'FeatureCollection', features: feats.map((p: any) => ({ type: 'Feature', geometry: p.geometry, properties: { kind: p.kind } })) },
        style: (f: any) => f.get('kind') === 'enveloppe' ? new Style({ stroke: new Stroke({ color: c, width: 1, lineDash: [2, 4] }) }) : new Style({ stroke: new Stroke({ color: c, width: 2.5, lineDash: [8, 4] }) }) });
    }
    return out;
  }, [details.data, h, showEnv, showZones, comp.data]);

  if (details.error || comp.error) return <ErrorMsg error={details.error || comp.error} />;
  if (!details.data) return <Card title="Résultats"><Empty>Chargement…</Empty></Card>;
  const fmt = (v: any, d = 1) => (v === null || v === undefined ? '—' : Number(v).toFixed(d));

  return (
    <Card title={`Résultats – départ ${fmtDate(details.data[0]?.start_time)}`} actions={<Button size="sm" variant="ghost" onClick={onClose}>Fermer</Button>}>
      <div className="mb-3 rounded border border-violet-200 bg-violet-50 p-2 text-xs text-violet-900">Périmètres SIMULÉS : prévisions conditionnelles aux hypothèses ci-dessous, ne représentant pas des surfaces brûlées.</div>
      <div className="grid gap-4 xl:grid-cols-5">
        <div className="xl:col-span-3">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
            <span className="text-xs font-semibold">Horizon :</span>
            {horizons.map((x) => <button key={x} onClick={() => setH(x)} className={cx('rounded border px-2 py-0.5 text-xs', h === x ? 'border-forest-700 bg-forest-700 text-white' : '')}>+{x} min</button>)}
            <label className="ms-2 flex items-center gap-1 text-xs"><input type="checkbox" checked={showEnv} onChange={(e) => setShowEnv(e.target.checked)} />zone atteignable (ensemble)</label>
            {comp.data?.zones && <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={showZones} onChange={(e) => setShowZones(e.target.checked)} />convergence / divergence</label>}
          </div>
          <div className="h-[430px] overflow-hidden rounded border"><MapView visible={NO_LAYERS} overlays={overlays} initialView={{ lon: fire.lon, lat: fire.lat, zoom: 13 }} /></div>
          <div className="mt-1 flex flex-wrap gap-3 text-[11px] text-gray-600">
            {details.data.map((s: any) => <span key={s.id}><span className="me-1 inline-block h-0.5 w-4 align-middle" style={{ background: MODEL_COLORS[s.model_id] }} />{s.model_id}</span>)}
            <span><span className="me-1 inline-block h-2 w-3 bg-gray-400/40 align-middle" />observé</span>
            {comp.data?.zones && <><span><span className="me-1 inline-block h-2 w-3 bg-red-500/40 align-middle" />atteint selon tous les modèles ({comp.data.zones.convergence_ha} ha)</span>
              <span><span className="me-1 inline-block h-2 w-3 bg-yellow-400/50 align-middle" />divergence ({fmt(comp.data.zones.union_ha - comp.data.zones.convergence_ha)} ha)</span></>}
          </div>
        </div>
        <div className="space-y-3 xl:col-span-2">
          <table className="w-full text-xs">
            <thead><tr className="border-b text-gray-500"><th className="py-1 text-start">Modèle</th><th className="text-end">Surface</th><th className="text-end">P10–P90</th><th className="text-end">Vitesse</th><th className="text-end">Dir.</th></tr></thead>
            <tbody>{details.data.map((s: any) => {
              const r = s.results?.horizons?.find((x: any) => x.horizon_min === h);
              return (
                <tr key={s.id} className="border-b last:border-0"><td className="py-1"><span className="me-1 inline-block h-2 w-3 rounded-sm" style={{ background: MODEL_COLORS[s.model_id] }} />{s.model_id}</td>
                  <td className="text-end tabular-nums">{fmt(r?.surface_ha)} ha</td>
                  <td className="text-end tabular-nums text-gray-500">{r?.incertitude ? `${fmt(r.incertitude.surface_p10_ha, 0)}–${fmt(r.incertitude.surface_p90_ha, 0)}` : '—'}</td>
                  <td className="text-end tabular-nums">{fmt(r?.vitesse_moyenne_m_min)} m/min</td><td className="text-end tabular-nums">{r?.direction_deg ?? '—'}°</td></tr>
              );
            })}</tbody>
          </table>
          {details.data.map((s: any) => {
            const dom = s.results?.combustible_dominant;
            const b = s.results?.comportement?.[dom];
            return b && (
              <div key={s.id} className="text-[11px] text-gray-600"><b>{s.model_id}</b> – combustible dominant {dom} : vitesse de tête {fmt(b.ros_head_m_min)} m/min, intensité {b.fireline_intensity_kw_m ? `${fmt(b.fireline_intensity_kw_m, 0)} kW/m` : '—'}, flammes {b.flame_length_m ? `${fmt(b.flame_length_m)} m` : '—'}, L/B {fmt(b.length_to_breadth, 2)}{typeof s.results?.facteur_vitesse === 'number' && s.results.facteur_vitesse !== 1 && `, facteur de calibration k = ${fmt(s.results.facteur_vitesse, 2)}`}.</div>
            );
          })}
          {details.data.some((s: any) => s.metrics?.length) && (
            <div>
              <div className="text-xs font-semibold">Comparaison avec les périmètres observés</div>
              <table className="w-full text-[11px]">
                <thead><tr className="border-b text-gray-500"><th className="text-start">Modèle</th><th>Délai</th><th>IoU</th><th>Dice</th><th>Préc.</th><th>Rappel</th><th>Err. surf.</th><th>Dist. fronts</th><th>Brier</th></tr></thead>
                <tbody>{details.data.flatMap((s: any) => (s.metrics ?? []).map((m: any, i: number) => (
                  <tr key={s.id + i} className="border-b text-center last:border-0"><td className="text-start">{s.model_id}</td><td>{m.delai_min}′</td><td>{fmt(m.iou, 2)}</td><td>{fmt(m.dice, 2)}</td><td>{fmt(m.precision, 2)}</td><td>{fmt(m.rappel, 2)}</td>
                    <td>{m.erreur_surface_pct !== undefined ? `${fmt(m.erreur_surface_pct, 0)} %` : '—'}</td><td>{fmt(m.distance_moyenne_fronts_m, 0)} m</td><td>{fmt(m.brier, 3)}</td></tr>
                )))}</tbody>
              </table>
            </div>
          )}
          {comp.data?.pairwise_iou?.length > 0 && (
            <div className="text-[11px] text-gray-600"><b>Accord entre modèles (IoU) à +{h} min :</b> {comp.data.pairwise_iou.filter((p: any) => p.horizon_min === h).map((p: any) => `${p.modele_a} / ${p.modele_b} : ${p.iou}`).join(' ; ')}</div>
          )}
        </div>
      </div>
      <details className="mt-3 text-xs" open>
        <summary className="cursor-pointer font-semibold">Hypothèses et avertissements</summary>
        {details.data.map((s: any) => (
          <div key={s.id} className="mt-2">
            <div className="font-medium">{s.model_id} (v{s.model_version})</div>
            <ul className="list-disc ps-5 text-gray-700">{(s.assumptions ?? []).map((a: any, i: number) => <li key={i}><b>{a.parametre}</b> : {typeof a.valeur === 'object' ? JSON.stringify(a.valeur) : String(a.valeur)} <span className="text-gray-500">({a.origine}{a.remarque ? ` – ${a.remarque}` : ''})</span></li>)}</ul>
            {(s.warnings ?? []).map((w: string) => <div key={w} className="text-amber-700">⚠ {w}</div>)}
          </div>
        ))}
      </details>
    </Card>
  );
}
