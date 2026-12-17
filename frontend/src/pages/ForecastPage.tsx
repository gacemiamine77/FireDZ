/**
 * Prévisions météo par station (saisie par wilaya, ONM par clé d'API, Open-Meteo) et FWI PRÉVU J+1…J+3.
 * Toutes les valeurs affichées ici sont des PRÉVISIONS ; le FWI observé du jour fait foi.
 */
import { classIndex, RISK_CLASS_COLORS } from '@fdz/shared';
import { useState } from 'react';
import { tr } from '../i18n';
import { Button, Card, cx, Empty, ErrorMsg, Field, Modal, ago, dateLocale, fmtDate, inputCls, useData } from '../components/ui';
import { useRealtime } from '../services/realtime';
import { api } from '../services/api';
import { useAuth, useTerritoryFilter } from '../services/auth';

const FWI_BREAKS = [5.2, 11.2, 21.3, 38];
const SRC_TAG: Record<string, string> = { manuel: 'bg-blue-100 text-blue-800', onm: 'bg-emerald-100 text-emerald-800', open_meteo: 'bg-violet-100 text-violet-800', api: 'bg-gray-100 text-gray-700' };
const SRC_SHORT: Record<string, string> = { manuel: 'saisie', onm: 'ONM', open_meteo: 'Open-Meteo', api: 'API' };
const dayLabel = (d: string, today: string) => {
  const n = Math.round((Date.parse(d) - Date.parse(today)) / 86400000);
  return `${n === 0 ? tr('Aujourd\'hui') : `${tr('J+')}${n}`} · ${new Date(`${d}T12:00:00Z`).toLocaleDateString(dateLocale(), { weekday: 'short', day: '2-digit', month: '2-digit' })}`;
};

function FwiChip({ v, src }: { v: number | null | undefined; src?: string }) {
  if (v == null) return <span className="text-gray-400">—</span>;
  const c = RISK_CLASS_COLORS[classIndex(Number(v), FWI_BREAKS)];
  return <span className="inline-flex items-center gap-1"><span className="inline-block h-3 w-3 rounded-sm" style={{ background: c }} /><b>{Number(v).toFixed(1)}</b>{src && <span className="text-[10px] text-gray-500">{SRC_SHORT[src] ?? src}</span>}</span>;
}

export default function ForecastPage() {
  const { can, user, territory } = useAuth();
  const terr = useTerritoryFilter();
  // saisie : toutes les stations au niveau national ; sinon seulement celles de sa propre wilaya (les voisines sont consultables)
  const canEdit = (s: any) => can('forecasts.manage') && (!territory || territory.mode === 'national' || s.wilaya_code === user?.wilayaCode);
  const [wilaya, setWilaya] = useState('');
  const etat = useData(() => api('/previsions/etat'), []);
  const data = useData(() => api('/previsions/stations', { params: { wilaya } }), [wilaya]);
  const wl = useData(() => api<any[]>('/public/wilayas'), []);
  const [edit, setEdit] = useState<any | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useRealtime('layers:refresh', () => { data.reload(); etat.reload(); });
  const today = etat.data?.aujourd_hui ?? data.data?.jours?.[0];

  const run = async (path: string, label: string) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await api(path, { body: {} });
      const c = r.cartes ?? r.calcul?.cartes ?? [];
      setMsg(`${label} : ${r.enregistrees !== undefined ? `${r.enregistrees} prévision(s) enregistrée(s) ; ` : ''}FWI prévu pour ${(r.fwi ?? r.calcul?.fwi)?.stations ?? 0} station(s) ; cartes : ${c.map((x: any) => `${x.echeance} ${x.carte ? (x.inchangee ? 'inchangée' : 'produite') : `non produite (${x.manque})`}`).join(', ')}`);
      data.reload(); etat.reload();
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">Prévisions météo et FWI prévu</h1>
        <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">PRÉVISIONS – la carte observée du jour fait foi</span>
        <div className="ms-auto flex gap-2">
          <select className="rounded border px-2 py-1 text-sm" value={wilaya} onChange={(e) => setWilaya(e.target.value)}>
            <option value="">Tout mon territoire</option>
            {terr(wl.data).map((w) => <option key={w.code} value={w.code}>{String(w.code).padStart(2, '0')} – {w.nom_fr}</option>)}
          </select>
          {can('forecasts.manage') && <Button variant="secondary" disabled={busy} onClick={() => run('/previsions/calculer', 'Recalcul')}>⟳ Recalculer le FWI prévu</Button>}
        </div>
      </div>
      <ErrorMsg error={err ?? data.error ?? etat.error} />
      {msg && <div className="rounded bg-green-50 px-3 py-2 text-sm text-green-800">{msg}</div>}

      <Sources etat={etat.data} busy={busy} onFetch={() => run('/previsions/open-meteo', 'Open-Meteo')} />

      <Card title="Stations : prévision retenue à 12 h et FWI prévu" actions={<span className="text-xs text-gray-500">Ordre des sources : {etat.data?.reglages.priorite_sources.map((s: string) => SRC_SHORT[s]).join(' › ')}</span>}>
        <p className="mb-2 text-xs text-gray-600">
          Chaque case montre la prévision retenue pour 12 h locale (température, humidité, vent, pluie des 24 h) et le FWI qui en découle, chaîné à partir du <b>dernier FWI observé</b>.
          Une donnée manquante arrête le calcul de la station pour ce jour et les suivants : rien n'est complété automatiquement.
        </p>
        {!data.data?.stations?.length ? <Empty>{data.loading ? 'Chargement…' : 'Aucune station dans ce territoire.'}</Empty> : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead><tr className="border-b text-left text-gray-500">
                <th className="py-1">Station</th><th>FWI observé</th>
                {data.data.jours.map((d: string) => <th key={d} className="min-w-[9.5rem]">{dayLabel(d, today)}</th>)}<th />
              </tr></thead>
              <tbody>{data.data.stations.map((s: any) => (
                <tr key={s.id} className="border-b border-gray-100 align-top">
                  <td className="py-1.5"><button className="font-mono font-semibold text-forest-700 hover:underline" onClick={() => setDetail(s.id)}>{s.code}</button>
                    <div className="text-gray-500">{s.nom} · {s.wilaya ?? '—'}</div>{s.is_demo && <span className="text-[10px] text-purple-700">[démo]</span>}</td>
                  <td>{s.fwi_observe ? <><FwiChip v={s.fwi_observe.fwi} /><div className="text-[10px] text-gray-500">{s.fwi_observe.jour}</div></> : <span className="text-gray-400">aucun</span>}</td>
                  {s.jours.map((j: any) => {
                    const fp = s.fwi_prevu?.find((x: any) => x.jour === j.jour);
                    return (
                      <td key={j.jour} className="py-1.5">
                        {j.manque ? <span className="text-amber-700" title={j.manque}>manquante</span> : (
                          <div>
                            <div>{Math.round(j.temp)} °C · {Math.round(j.rh)} % · {Math.round(j.wind)} km/h{j.wind_dir != null ? ` du ${Math.round(j.wind_dir)}°` : ''}</div>
                            <div className="text-gray-500">pluie 24 h : {j.rain.toFixed(1)} mm <span className={cx('ms-1 rounded px-1 text-[10px]', SRC_TAG[j.source])} title={j.modele ?? undefined}>{SRC_SHORT[j.source]}{/SYNTH/.test(j.modele ?? '') ? ' · synthétique' : ''}</span></div>
                          </div>)}
                        {fp && <div className="mt-0.5">FWI prévu : <FwiChip v={fp.fwi} /></div>}
                      </td>);
                  })}
                  <td className="text-right">{canEdit(s) && <Button size="sm" variant="ghost" onClick={() => setEdit(s)}>Saisir…</Button>}</td>
                </tr>))}</tbody>
            </table>
          </div>)}
      </Card>

      {can('forecasts.manage') && <CsvImport onDone={() => { data.reload(); etat.reload(); }} />}
      {can('settings.manage') && etat.data && <Settings value={etat.data.reglages} onDone={() => etat.reload()} />}

      {edit && <EditModal station={edit} days={data.data?.jours ?? []} today={today} onClose={() => setEdit(null)} onDone={() => { setEdit(null); data.reload(); etat.reload(); }} />}
      {detail && <DetailModal id={detail} onClose={() => setDetail(null)} />}
    </div>
  );
}

function Sources({ etat, busy, onFetch }: { etat: any; busy: boolean; onFetch: () => void }) {
  const { can } = useAuth();
  if (!etat) return null;
  const rec = (s: string) => etat.recues.find((r: any) => r.source === s);
  const om = etat.connecteurs.find((c: any) => c.name === 'Open-Meteo');
  const box = (title: string, src: string, body: React.ReactNode) => (
    <div className="rounded-lg border bg-white p-3 text-xs">
      <div className="mb-1 flex items-center gap-2"><span className={cx('rounded px-1.5 text-[11px] font-semibold', SRC_TAG[src])}>{title}</span>
        {rec(src) ? <span className="text-gray-500">{rec(src).n} échéance(s) en cours · reçu {ago(rec(src).derniere_reception)}</span> : <span className="text-gray-400">rien reçu depuis 24 h</span>}</div>
      {body}
    </div>);
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {box('Saisie manuelle', 'manuel', <p className="text-gray-600">Par station, au niveau de chaque wilaya : valeurs prévues à 12 h et pluie prévue sur 24 h (bouton « Saisir… »), ou import d'un fichier CSV.</p>)}
      {box('ONM', 'onm', <p className="text-gray-600">Envoi automatique par l'ONM sur <code>POST /api/telemetry/forecasts</code> avec une clé d'API de portée « Prévisions météo par station ». Aucun envoi n'arrive tant que la convention et la clé ne sont pas en place ; l'import CSV avec <code>source=onm</code> est possible en attendant.</p>)}
      {box('Open-Meteo (ouvert)', 'open_meteo', <>
        <p className="text-gray-600">Prévisions horaires de modèles numériques au point de chaque station. {etat.reglages.open_meteo.actif ? <b className="text-green-700">Activé</b> : <b className="text-gray-700">Désactivé</b>} (toutes les {etat.reglages.open_meteo.intervalle_h} h).</p>
        {om?.last_error && (!om.last_success_at || om.last_error_at > om.last_success_at) && <p className="mt-1 text-red-700">Dernière erreur ({fmtDate(om.last_error_at)}) : {om.last_error}</p>}
        <p className="mt-1 text-[10px] text-gray-500">Gratuit pour un usage non commercial, avec attribution ; usage commercial : clé payante (OPEN_METEO_API_KEY). Données de modèle non corrigées localement.</p>
        {can('settings.manage') && <Button size="sm" variant="secondary" className="mt-2" disabled={busy} onClick={onFetch}>Récupérer maintenant</Button>}
      </>)}
      {etat.cartes?.length > 0 && <div className="text-xs text-gray-600 md:col-span-3">Cartes de danger prévues (calculées le {etat.cartes[0].calcule_le}) : {etat.cartes.map((c: any) => `J+${c.lead_days} (${c.jour})`).join(' · ')} – visibles sur la <a className="text-forest-700 underline" href="/carte">carte nationale</a> (couches « Danger PRÉVU »).</div>}
    </div>
  );
}

function EditModal({ station, days, today, onClose, onDone }: { station: any; days: string[]; today: string; onClose: () => void; onDone: () => void }) {
  const init = (d: string) => {
    // pré-rempli seulement avec une saisie existante : une prévision d'une autre source n'est jamais recopiée comme saisie
    const j = station.jours.find((x: any) => x.jour === d && !x.manque);
    const m = j?.source === 'manuel' ? j : null;
    return { jour: d, on: !!m, ref: j && !m ? j : null, temperature_c: m?.temp ?? '', humidity_pct: m?.rh ?? '', wind_speed_kmh: m?.wind ?? '', wind_dir_deg: m?.wind_dir ?? '', gust_kmh: '', precip_24h_mm: m?.rain ?? '' };
  };
  const [rows, setRows] = useState<any[]>(days.map(init));
  const [err, setErr] = useState<unknown>(null);
  const set = (i: number, k: string, v: any) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v, on: true } : r)));
  const save = async () => {
    setErr(null);
    const n = (x: any) => (x === '' || x === null ? null : Number(String(x).replace(',', '.')));
    const jours = rows.filter((r) => r.on).map((r) => ({
      jour: r.jour, temperature_c: n(r.temperature_c), humidity_pct: n(r.humidity_pct), wind_speed_kmh: n(r.wind_speed_kmh),
      wind_dir_deg: n(r.wind_dir_deg), gust_kmh: n(r.gust_kmh), precip_24h_mm: n(r.precip_24h_mm),
    }));
    const incomplete = jours.find((j) => [j.temperature_c, j.humidity_pct, j.wind_speed_kmh, j.precip_24h_mm].some((x) => x === null));
    if (incomplete) { setErr(new Error(`${incomplete.jour} : température, humidité, vent et pluie 24 h sont obligatoires (aucune valeur n'est complétée automatiquement)`)); return; }
    try { await api(`/previsions/stations/${station.id}/jours`, { method: 'PUT', body: { jours } }); onDone(); } catch (e) { setErr(e); }
  };
  const REF: Record<string, string> = { temperature_c: 'temp', humidity_pct: 'rh', wind_speed_kmh: 'wind', wind_dir_deg: 'wind_dir', precip_24h_mm: 'rain' };
  const inp = (i: number, k: string, w = 'w-16') => {
    const ref = rows[i].ref?.[REF[k]];
    return <input className={cx('rounded border px-1 py-0.5 text-xs', w)} value={rows[i][k]} placeholder={ref != null ? String(Math.round(ref * 10) / 10) : ''}
      title={ref != null ? `Valeur ${SRC_SHORT[rows[i].ref.source]} actuellement retenue (non recopiée)` : undefined} onChange={(e) => set(i, k, e.target.value)} />;
  };
  return (
    <Modal open wide title={`Prévisions saisies – ${station.code} (${station.nom})`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <p className="text-xs text-gray-600">Valeurs <b>prévues à 12 h locale</b> et pluie prévue <b>sur les 24 h précédant 12 h</b>. La saisie est prioritaire sur les autres sources pour ces jours. Cochez les jours à enregistrer. En gris : la valeur d'une autre source actuellement retenue, pour information (elle n'est pas recopiée).</p>
        <table className="w-full text-xs"><thead><tr className="text-left text-gray-500"><th /><th>Jour</th><th>Temp. (°C)</th><th>Humidité (%)</th><th>Vent (km/h)</th><th>Vient du (°)</th><th>Rafales</th><th>Pluie 24 h (mm)</th></tr></thead>
          <tbody>{rows.map((r, i) => (
            <tr key={r.jour} className="border-t">
              <td><input type="checkbox" checked={r.on} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, on: e.target.checked } : x)))} /></td>
              <td className="py-1">{dayLabel(r.jour, today)}</td>
              <td>{inp(i, 'temperature_c')}</td><td>{inp(i, 'humidity_pct')}</td><td>{inp(i, 'wind_speed_kmh')}</td><td>{inp(i, 'wind_dir_deg')}</td><td>{inp(i, 'gust_kmh')}</td><td>{inp(i, 'precip_24h_mm')}</td>
            </tr>))}</tbody></table>
        <ErrorMsg error={err} />
        <div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>Annuler</Button><Button onClick={save}>Enregistrer et recalculer</Button></div>
      </div>
    </Modal>
  );
}

function DetailModal({ id, onClose }: { id: string; onClose: () => void }) {
  const d = useData(() => api(`/previsions/stations/${id}`), [id]);
  return (
    <Modal open wide title={`Prévisions – ${d.data?.station.code ?? ''}`} onClose={onClose}>
      <ErrorMsg error={d.error} />
      {d.data && <div className="space-y-3 text-xs">
        <div>
          <h3 className="mb-1 font-semibold">FWI prévu (chaîne de calcul)</h3>
          {!d.data.fwi_prevu.length ? <Empty>Aucun FWI prévu : pas de FWI observé récent (au plus tard hier) ou prévision incomplète.</Empty> : (
            <table className="w-full"><thead><tr className="text-left text-gray-500"><th>Jour</th><th>Ancrage observé</th><th>Source</th><th>T / HR / vent / pluie</th><th>FFMC</th><th>DMC</th><th>DC</th><th>ISI</th><th>BUI</th><th>FWI</th></tr></thead>
              <tbody>{d.data.fwi_prevu.map((f: any) => (
                <tr key={f.jour} className="border-t"><td className="py-1">{f.jour} (J+{f.echeance})</td><td>{f.ancrage}</td><td>{SRC_SHORT[f.source]}<div className="text-[10px] text-gray-500">émise {fmtDate(f.issued_at)}</div></td>
                  <td>{Number(f.temp_c).toFixed(1)} °C · {Math.round(f.rh_pct)} % · {Math.round(f.wind_kmh)} km/h · {Number(f.rain_24h_mm).toFixed(1)} mm<div className="text-[10px] text-gray-500">{f.inputs?.pluie}</div></td>
                  {['ffmc', 'dmc', 'dc', 'isi', 'bui'].map((k) => <td key={k}>{Number(f[k]).toFixed(1)}</td>)}<td><FwiChip v={f.fwi} /></td></tr>))}</tbody></table>)}
        </div>
        <div>
          <h3 className="mb-1 font-semibold">Prévisions reçues (toutes sources)</h3>
          {!d.data.previsions.length ? <Empty>Aucune prévision reçue.</Empty> : (
            <div className="max-h-72 overflow-y-auto"><table className="w-full"><thead><tr className="text-left text-gray-500"><th>Échéance</th><th>Source</th><th>Pas</th><th>T</th><th>HR</th><th>Vent</th><th>Dir.</th><th>Pluie</th><th>Émise</th></tr></thead>
              <tbody>{d.data.previsions.map((p: any, i: number) => (
                <tr key={i} className={cx('border-t', p.quality_flag === 'rejete' && 'text-red-700 line-through')}><td>{fmtDate(p.valid_at)}</td><td>{SRC_SHORT[p.source]}{p.saisi_par ? ` (${p.saisi_par})` : ''}</td><td>{p.pas_h} h</td>
                  <td>{p.temperature_c ?? '—'}</td><td>{p.humidity_pct ?? '—'}</td><td>{p.wind_speed_kmh ?? '—'}</td><td>{p.wind_dir_deg ?? '—'}</td><td>{p.precip_mm ?? '—'}</td><td>{fmtDate(p.issued_at)}</td></tr>))}</tbody></table></div>)}
        </div>
      </div>}
    </Modal>
  );
}

function CsvImport({ onDone }: { onDone: () => void }) {
  const [rep, setRep] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const send = async (f: File) => {
    setErr(null); setRep(null);
    const fd = new FormData(); fd.append('file', f);
    try { setRep(await api('/previsions/import-csv', { form: fd })); onDone(); } catch (e) { setErr(e); }
  };
  return (
    <Card title="Importer un fichier de prévisions (CSV)">
      <div className="space-y-2 text-xs">
        <p className="text-gray-600">Colonnes : <code>station_code</code> ; <code>jour</code> (AAAA-MM-JJ = 12 h locale) <i>ou</i> <code>valid_at</code> (ISO 8601) ; <code>pas_h</code> (24 par défaut avec « jour », sinon 1) ;
          <code> temperature_c</code>, <code>humidity_pct</code>, <code>wind_speed_kmh</code>, <code>wind_dir_deg</code>, <code>gust_kmh</code>, <code>precip_mm</code> (cumul sur le pas) ; <code>source</code> (manuel ou onm) ; <code>issued_at</code> ; <code>modele</code>. Séparateur « , » ou « ; ».</p>
        <p className="text-gray-500">Exemple : <code>station_code;jour;temperature_c;humidity_pct;wind_speed_kmh;wind_dir_deg;precip_mm;source</code> puis <code>TIZ-01;2026-12-16;31;28;25;200;0;onm</code></p>
        <input type="file" accept=".csv,text/csv" onChange={(e) => e.target.files?.[0] && send(e.target.files[0])} />
        <ErrorMsg error={err} />
        {rep && <div className="rounded bg-gray-50 p-2">{rep.lignes} ligne(s) : {rep.enregistrees} enregistrée(s), {rep.ignorees_plus_anciennes} plus ancienne(s) ignorée(s), {rep.rejetees} rejetée(s) au contrôle qualité.
          {rep.erreurs.length > 0 && <ul className="mt-1 list-disc ps-4 text-red-700">{rep.erreurs.slice(0, 15).map((x: string, i: number) => <li key={i}>{x}</li>)}</ul>}</div>}
      </div>
    </Card>
  );
}

function Settings({ value, onDone }: { value: any; onDone: () => void }) {
  const [v, setV] = useState<any>(value);
  const [err, setErr] = useState<unknown>(null);
  const [ok, setOk] = useState(false);
  const move = (i: number, d: number) => {
    const a = [...v.priorite_sources]; const j = i + d;
    if (j < 0 || j >= a.length) return;
    [a[i], a[j]] = [a[j], a[i]]; setV({ ...v, priorite_sources: a });
  };
  const save = async () => {
    setErr(null); setOk(false);
    try { await api('/previsions/reglages', { method: 'PUT', body: v }); setOk(true); onDone(); } catch (e) { setErr(e); }
  };
  return (
    <Card title="Réglages des prévisions">
      <div className="grid gap-4 text-sm md:grid-cols-3">
        <div>
          <div className="mb-1 text-xs font-semibold text-gray-700">Ordre de priorité des sources</div>
          {v.priorite_sources.map((s: string, i: number) => (
            <div key={s} className="mb-1 flex items-center gap-2 text-xs"><span className="w-4 text-gray-400">{i + 1}.</span><span className={cx('rounded px-1.5', SRC_TAG[s])}>{SRC_SHORT[s]}</span>
              <button className="ms-auto text-gray-500" onClick={() => move(i, -1)}>▲</button><button className="text-gray-500" onClick={() => move(i, 1)}>▼</button></div>))}
          <Field label="Horizon (jours)"><input type="number" min={1} max={5} className={inputCls} value={v.horizon_jours} onChange={(e) => setV({ ...v, horizon_jours: Number(e.target.value) })} /></Field>
        </div>
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={v.open_meteo.actif} onChange={(e) => setV({ ...v, open_meteo: { ...v.open_meteo, actif: e.target.checked } })} /> Récupérer Open-Meteo automatiquement</label>
          <Field label="Adresse du service" hint="Officiel, offre commerciale (customer-api…) ou serveur auto-hébergé"><input className={inputCls} value={v.open_meteo.url} onChange={(e) => setV({ ...v, open_meteo: { ...v.open_meteo, url: e.target.value } })} /></Field>
          <Field label="Modèle (vide = choix du fournisseur)" hint="ex. ecmwf_ifs025, icon_seamless, meteofrance_seamless"><input className={inputCls} value={v.open_meteo.modele} onChange={(e) => setV({ ...v, open_meteo: { ...v.open_meteo, modele: e.target.value } })} /></Field>
          <Field label="Rafraîchir toutes les (h)"><input type="number" min={1} max={24} className={inputCls} value={v.open_meteo.intervalle_h} onChange={(e) => setV({ ...v, open_meteo: { ...v.open_meteo, intervalle_h: Number(e.target.value) } })} /></Field>
        </div>
        <div className="space-y-2">
          <Field label="Rayon de recherche pour la propagation (km)" hint="Station la plus proche ayant des prévisions horaires de vent"><input type="number" min={5} max={100} className={inputCls} value={v.simulation.rayon_km} onChange={(e) => setV({ ...v, simulation: { rayon_km: Number(e.target.value) } })} /></Field>
          <p className="text-xs text-gray-600">Le modèle de propagation utilise le vent <b>horaire</b> prévu (vitesse, direction). Une prévision saisie seulement à 12 h (pas de 24 h) sert au FWI, pas à la propagation.</p>
          <ErrorMsg error={err} />{ok && <p className="text-xs text-green-700">Réglages enregistrés.</p>}
          <Button onClick={save}>Enregistrer</Button>
        </div>
      </div>
    </Card>
  );
}
