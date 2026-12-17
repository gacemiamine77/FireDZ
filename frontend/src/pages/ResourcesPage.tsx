import UnitsPanel from './prevention/UnitsPanel';
import DroneOrders from './drones/DroneOrders';
import { useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import DroneCamera from './DroneCamera';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { RESOURCE_STATUSES } from '@fdz/shared';
import { api } from '../services/api';
import WilayaHint from '../components/WilayaHint';
import { useAuth } from '../services/auth';
import { ago, Button, Card, cx, DemoTag, ErrorMsg, Field, fmtDate, inputCls, Modal, useData } from '../components/ui';

const TABS = [['stations', 'Stations météo'], ['lookouts', 'Postes de vigie'], ['cameras', 'Caméras'], ['drones', 'Drones'], ['satellite', 'Détections satellitaires'], ['lutte', 'Moyens de lutte']] as const;
type Tab = (typeof TABS)[number][0];

const STATUS_CLS: Record<string, string> = { operationnel: 'text-emerald-700', disponible: 'text-emerald-700', en_mission: 'text-violet-700', maintenance: 'text-amber-700', hors_service: 'text-red-700', hors_ligne: 'text-gray-500' };
const Status = ({ s }: { s: string }) => <span className={cx('text-xs font-semibold', STATUS_CLS[s])}>● {s.replace('_', ' ')}</span>;

function Th({ children }: { children?: React.ReactNode }) { return <th className="px-2 py-1.5 text-start text-xs font-medium text-gray-500">{children}</th>; }
function Td({ children, className }: { children?: React.ReactNode; className?: string }) { return <td className={cx('px-2 py-1.5 align-top', className)}>{children}</td>; }

export default function ResourcesPage() {
  const [tab, setTab] = useState<Tab>('stations');
  return (
    <div className="space-y-3 p-4">
      <h1 className="text-lg font-semibold">Moyens de surveillance et de lutte</h1>
      <div className="flex flex-wrap gap-1 border-b">
        {TABS.map(([k, l]) => <button key={k} onClick={() => setTab(k)} className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-forest-700 font-semibold text-forest-800' : 'border-transparent text-gray-600 hover:text-gray-900')}>{l}</button>)}
      </div>
      {tab === 'stations' && <><Stations /><SynopCard /></>}
      {tab === 'lookouts' && <Lookouts />}
      {tab === 'cameras' && <Cameras />}
      {tab === 'drones' && <Drones />}
      {tab === 'satellite' && <Satellite />}
      {tab === 'lutte' && <UnitsPanel />}
    </div>
  );
}

// ---------------- Observations SYNOP (réseau OMM) ----------------
function SynopCard() {
  const { can } = useAuth();
  const d = useData(() => api('/synop/etat'), []);
  const [v, setV] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [txt, setTxt] = useState('');
  const now = new Date();
  const [ym, setYm] = useState({ annee: now.getUTCFullYear(), mois: now.getUTCMonth() + 1 });
  const x = d.data;
  const reg = v ?? x?.reglages;
  const run = async (fn: () => Promise<any>) => { setBusy(true); setErr(null); setMsg(null); try { setMsg(await fn()); d.reload(); } catch (e) { setErr(e); } finally { setBusy(false); } };
  const c = x?.connecteur;
  return (
    <Card title="Observations SYNOP (stations synoptiques du réseau OMM)">
      <p className="mb-2 text-xs text-gray-600">Les stations synoptiques (ex. ONM 60520 Sidi Bel Abbès) diffusent leurs MESURES toutes les 3 h dans le réseau de l'OMM.
        Les messages sont décodés (température, humidité, vent, rafale, pluie) et enregistrés comme observations ; le message brut est conservé.
        Une station est reliée à ses messages par son <b>numéro OMM</b>. La pluie des 24 h est rangée sur l'observation de 06 UTC (cumul 06 → 06 UTC) ; si un cumul manque, elle reste inconnue.</p>
      <ErrorMsg error={err ?? d.error} />
      {x && <div className="grid gap-3 text-xs md:grid-cols-3">
        <div className="space-y-1 rounded border p-2">
          <div className="font-semibold">Récupération automatique</div>
          <div>{reg.actif ? <b className="text-green-700">Activée</b> : <b>Désactivée</b>}, toutes les {reg.intervalle_h} h, auprès de {(() => { try { return new URL(reg.url).host; } catch { return reg.url; } })()}</div>
          {c?.last_success_at && <div className="text-gray-600">Dernière réussite : {fmtDate(c.last_success_at)}</div>}
          {c?.last_error && (!c.last_success_at || c.last_error_at > c.last_success_at) && <div className="text-red-700">Dernière erreur ({fmtDate(c.last_error_at)}) : {c.last_error}</div>}
          {can('settings.manage') && <>
            <label className="flex items-center gap-2"><input type="checkbox" checked={reg.actif} onChange={(e) => setV({ ...reg, actif: e.target.checked })} /> Récupérer automatiquement</label>
            <Field label="Service"><input className={inputCls} value={reg.url} onChange={(e) => setV({ ...reg, url: e.target.value })} /></Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Toutes les (h)"><input type="number" min={1} max={24} className={inputCls} value={reg.intervalle_h} onChange={(e) => setV({ ...reg, intervalle_h: Number(e.target.value) })} /></Field>
              <Field label="Reprise (h)"><input type="number" min={6} max={72} className={inputCls} value={reg.fenetre_h} onChange={(e) => setV({ ...reg, fenetre_h: Number(e.target.value) })} /></Field>
            </div>
            <div className="flex gap-2">
              <Button size="sm" disabled={busy || !v} onClick={() => run(async () => { await api('/synop/reglages', { method: 'PUT', body: v }); setV(null); return { enregistre: true }; })}>Enregistrer</Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(() => api('/synop/recuperer', { body: {} }))}>{busy ? 'Récupération…' : 'Récupérer maintenant'}</Button>
            </div>
            <p className="text-[10px] text-gray-500">Ogimet republie gratuitement les messages du réseau OMM ; usage modéré (une requête par bloc OMM à chaque récupération). Pour un service officiel : convention avec l'ONM.</p>
          </>}
        </div>
        <div className="rounded border p-2">
          <div className="mb-1 font-semibold">Stations reliées ({x.stations.length})</div>
          {x.stations.length === 0 && <p className="text-amber-700">Aucune station n'a de numéro OMM{can('resources.manage') ? ' : renseigner « n° OMM » dans la liste des stations (ex. 60520)' : ''}.</p>}
          {x.stations.map((s: any) => <div key={s.id} className="border-t py-1"><b className="font-mono">{s.wmo_id}</b> {s.nom}
            <div className="text-gray-600">{s.dernier_message ? `dernier message ${fmtDate(s.dernier_message)} · ${s.messages_24h} en 24 h` : 'aucun message reçu'}</div>
            {s.dernier_brut && <div className="truncate font-mono text-[10px] text-gray-500" title={s.dernier_brut}>{s.dernier_brut}</div>}</div>)}
        </div>
        {(can('imports.run') || can('resources.manage')) && <div className="space-y-1 rounded border p-2">
          <div className="font-semibold">Importer des messages</div>
          <p className="text-gray-600">Coller un bulletin (« AAXX 16121 » puis les messages terminés par « = ») ou des lignes Ogimet.</p>
          <textarea className={cx(inputCls, 'h-24 font-mono text-[11px]')} value={txt} onChange={(e) => setTxt(e.target.value)} placeholder={'AAXX 16121\n60520 31470 72306 10210 20020='} />
          <div className="grid grid-cols-2 gap-2">
            <Field label="Année"><input type="number" className={inputCls} value={ym.annee} onChange={(e) => setYm({ ...ym, annee: Number(e.target.value) })} /></Field>
            <Field label="Mois"><input type="number" min={1} max={12} className={inputCls} value={ym.mois} onChange={(e) => setYm({ ...ym, mois: Number(e.target.value) })} /></Field>
          </div>
          <Button size="sm" disabled={busy || txt.trim().length < 10} onClick={() => run(() => api('/synop/import', { body: { texte: txt, ...ym } }))}>Importer</Button>
        </div>}
      </div>}
      {msg && !msg.enregistre && <div className="mt-2 rounded bg-green-50 p-2 text-xs text-green-900">
        {msg.messages} message(s) : {msg.nouvelles} nouveau(x), {msg.deja_recues} déjà reçu(s){msg.nil_ou_illisibles ? `, ${msg.nil_ou_illisibles} vide(s) ou illisible(s)` : ''}
        {msg.inconnues?.length ? ` · stations non enregistrées ignorées : ${msg.inconnues.slice(0, 8).join(', ')}${msg.inconnues.length > 8 ? '…' : ''}` : ''}
        {` · pluie 24 h établie pour ${msg.pluie_24h} jour(s)`}
        {msg.pluie_inconnue?.length > 0 && <div className="text-amber-800">Pluie 24 h inconnue : {msg.pluie_inconnue.join(' ; ')}</div>}
      </div>}
      {msg?.enregistre && <p className="mt-2 text-xs text-green-700">Réglages enregistrés.</p>}
      {can('resources.manage') && <OfficialStations onDone={d.reload} />}
    </Card>
  );
}

/** Stations ONM depuis une liste officielle (NOAA isd-history.csv ou export WMO OSCAR/Surface) : aperçu puis création. */
function OfficialStations({ onDone }: { onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [maj, setMaj] = useState(false);
  const [rep, setRep] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const send = async (appliquer: boolean) => {
    setBusy(true); setErr(null);
    const fd = new FormData(); fd.append('file', file!); fd.append('appliquer', String(appliquer)); fd.append('mettre_a_jour', String(maj));
    try { const r = await api('/synop/stations/import', { form: fd }); setRep(r); if (appliquer) onDone(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  const ACT: Record<string, string> = { 'création': 'text-green-700', 'mise à jour': 'text-sky-700', 'existe déjà (inchangée)': 'text-gray-500' };
  return (
    <div className="mt-3 rounded border p-2 text-xs">
      <div className="font-semibold">Ajouter les stations synoptiques depuis une liste officielle</div>
      <p className="mt-1 text-gray-600">Fichier à télécharger vous-même : la liste des stations de la NOAA (<code>isd-history.csv</code>, domaine public, sur ncei.noaa.gov)
        ou l'export CSV de WMO OSCAR/Surface (oscar.wmo.int). Seules les stations <b>algériennes</b> à numéro OMM, actives ces deux dernières années, sont retenues ;
        chacune est créée avec son numéro OMM, ses coordonnées et son altitude, type « Fixe (ONM) ». Un compte de wilaya n'ajoute que celles de sa wilaya.
        Les coordonnées publiées peuvent différer de quelques centaines de mètres de la position réelle : à faire valider par l'ONM.</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input type="file" accept=".csv,text/csv" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setRep(null); }} />
        <label className="flex items-center gap-1"><input type="checkbox" checked={maj} onChange={(e) => setMaj(e.target.checked)} /> mettre à jour les stations déjà présentes</label>
        <Button size="sm" variant="secondary" disabled={!file || busy} onClick={() => send(false)}>{busy ? 'Lecture…' : 'Aperçu'}</Button>
        {rep?.apercu && (rep.resume.creations + rep.resume.mises_a_jour) > 0 && <Button size="sm" disabled={busy} onClick={() => send(true)}>Ajouter {rep.resume.creations} station(s){rep.resume.mises_a_jour ? `, mettre à jour ${rep.resume.mises_a_jour}` : ''}</Button>}
      </div>
      <ErrorMsg error={err} />
      {rep && <div className="mt-2">
        <p className={rep.apercu ? 'text-gray-700' : 'text-green-800'}>{rep.apercu ? 'Aperçu' : 'Enregistré'} ({rep.resume.format}) : {rep.resume.lues} station(s) retenue(s) ·
          {' '}{rep.resume.creations} création(s) · {rep.resume.mises_a_jour} mise(s) à jour · {rep.resume.inchangees} déjà présente(s) · {rep.resume.hors_champ} hors de votre champ ·
          écartées : {rep.resume.ignorees.pays} autre pays, {rep.resume.ignorees.inactives} inactive(s), {rep.resume.ignorees.sans_omm} sans numéro OMM, {rep.resume.ignorees.sans_coordonnees} sans coordonnées.</p>
        <div className="mt-1 max-h-64 overflow-y-auto"><table className="w-full">
          <thead><tr className="border-b text-left text-gray-500"><th className="py-0.5 pe-2">OMM</th><th className="pe-2">Nom</th><th className="pe-2">Lat.</th><th className="pe-2">Long.</th><th className="pe-2">Alt.</th><th className="pe-2">Wilaya</th><th>Action</th></tr></thead>
          <tbody>{rep.lignes.map((l: any) => <tr key={l.wmo} className="border-b last:border-0">
            <td className="py-0.5 pe-2 font-mono">{l.wmo}</td><td className="pe-2">{l.nom}</td><td className="pe-2 tabular-nums">{l.lat.toFixed(3)}</td><td className="pe-2 tabular-nums">{l.lon.toFixed(3)}</td>
            <td className="pe-2">{l.altitude_m ?? '—'} m</td><td className="pe-2">{l.wilaya_code ?? '—'}</td>
            <td className={ACT[l.action] ?? 'text-amber-700'}>{l.action}{l.existante?.ecart_m ? ` (écart ${l.existante.ecart_m} m)` : ''}</td></tr>)}</tbody>
        </table></div>
      </div>}
    </div>
  );
}

// ---------------- Stations ----------------
function Stations() {
  const { can } = useAuth();
  const list = useData(() => api('/resources/stations'), []);
  const [chart, setChart] = useState<any | null>(null);
  const [manual, setManual] = useState<any | null>(null);
  const [move, setMove] = useState<any | null>(null);
  const [create, setCreate] = useState(false);
  const [edit, setEdit] = useState<any | null>(null);
  const canEdit = useCanEdit();
  const [csv, setCsv] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const upload = async (file: File) => {
    const fd = new FormData(); fd.append('file', file);
    try { setCsv(await api('/resources/stations/import-csv', { form: fd })); list.reload(); } catch (e) { setErr(e); }
  };
  return (
    <Card title={`Stations (${list.data?.length ?? '…'})`} actions={<>
      {can('imports.run') && <label className="cursor-pointer rounded-md border px-2.5 py-1 text-xs hover:bg-gray-50">Importer un CSV<input type="file" accept=".csv,text/csv" hidden onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} /></label>}
      {can('resources.manage') && <Button size="sm" onClick={() => setCreate(true)}>Nouvelle station</Button>}
    </>}>
      <ErrorMsg error={list.error || err} />
      {csv && <div className="mb-2 rounded bg-forest-50 p-2 text-xs">Import : {csv.lignes} lignes · {csv.inserees} insérées · {csv.doublons} doublons · {csv.suspectes} suspectes · {csv.rejetees} rejetées{csv.erreurs.length > 0 && <> · erreurs : {csv.erreurs.slice(0, 5).join(' ; ')}</>}</div>}
      <p className="mb-2 text-xs text-gray-500">Format CSV : station_code, observed_at (ISO 8601), temperature_c, humidity_pct, wind_speed_kmh, wind_dir_deg, gust_kmh, precip_mm, pressure_hpa… (séparateur , ou ;). Exemple : data/samples/meteo_exemple.csv</p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="border-b"><Th>Code</Th><Th>Nom / organisme</Th><Th>Type</Th><Th>Wilaya</Th><Th>État</Th><Th>Dernière observation</Th><Th>T °C</Th><Th>HR %</Th><Th>Vent km/h</Th><Th></Th></tr></thead>
          <tbody>
            {list.data?.map((s: any) => (
              <tr key={s.id} className="border-b last:border-0 hover:bg-gray-50">
                <Td className="font-mono text-xs">{s.code} <DemoTag show={s.is_demo} />
                  {s.wmo_id ? <div className="text-[10px] text-sky-700" title="Numéro OMM : observations SYNOP reliées">OMM {s.wmo_id}</div>
                    : s.type === 'onm_fixe' && can('resources.manage') && <button className="block text-[10px] text-gray-500 underline" onClick={async () => {
                      const v = window.prompt(`Numéro OMM (5 chiffres) de la station ${s.code} – ex. 60520 pour Sidi Bel Abbès`);
                      if (!v) return;
                      try { await api(`/resources/stations/${s.id}/omm`, { method: 'PATCH', body: { wmo_id: v.trim() } }); list.reload(); } catch (e) { setErr(e); }
                    }}>+ n° OMM</button>}</Td>
                <Td>{s.nom}<div className="text-xs text-gray-500">{s.organisme}</div></Td>
                <Td className="text-xs">{{ onm_fixe: 'Fixe (ONM)', mobile: 'Mobile', locale: 'Locale' }[s.type as string]}<div className="text-gray-500">{s.acquisition_mode}</div></Td>
                <Td className="text-xs">{s.wilaya}</Td>
                <Td><Status s={s.status} /><div className="text-xs text-gray-500">{ago(s.last_seen_at)}</div></Td>
                <Td className="text-xs">{fmtDate(s.last_obs?.observed_at)}{s.last_obs?.quality_flag && s.last_obs.quality_flag !== 'ok' && <span className="ms-1 text-amber-700">({s.last_obs.quality_flag})</span>}</Td>
                <Td className="tabular-nums">{s.last_obs?.temperature_c ?? '—'}</Td><Td className="tabular-nums">{s.last_obs?.humidity_pct ?? '—'}</Td>
                <Td className="tabular-nums">{s.last_obs?.wind_speed_kmh ?? '—'}{s.last_obs?.wind_dir_deg != null && <span className="text-xs text-gray-500"> ({s.last_obs.wind_dir_deg}°)</span>}</Td>
                <Td className="whitespace-nowrap">
                  <Button size="sm" variant="ghost" onClick={() => setChart(s)}>Série 48 h</Button>
                  {can('observations.create') && <Button size="sm" variant="ghost" onClick={() => setManual(s)}>Saisie</Button>}
                  {s.type === 'mobile' && canEdit('resources.manage', s) && <Button size="sm" variant="ghost" onClick={() => setMove(s)}>Déplacer</Button>}
                  {canEdit('resources.manage', s) && <Button size="sm" variant="ghost" onClick={() => setEdit(s)}>Modifier</Button>}
                </Td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <StationChart station={chart} onClose={() => setChart(null)} />
      <ManualObs station={manual} onClose={() => setManual(null)} onDone={() => { setManual(null); list.reload(); }} />
      <MoveStation station={move} onClose={() => setMove(null)} onDone={() => { setMove(null); list.reload(); }} />
      <CreateStation open={create} onClose={() => setCreate(false)} onDone={() => { setCreate(false); list.reload(); }} />
      <EditResource kind="stations" row={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); list.reload(); }} />
    </Card>
  );
}

function StationChart({ station, onClose }: { station: any; onClose: () => void }) {
  const d = useData(() => (station ? api(`/resources/stations/${station.id}/observations`, { params: { hours: 48 } }) : Promise.resolve([])), [station?.id]);
  return (
    <Modal open={!!station} title={`${station?.nom ?? ''} – 48 dernières heures`} onClose={onClose} wide>
      {d.data?.length === 0 ? <p className="text-sm text-gray-500">Aucune observation sur la période.</p> : (
        <ResponsiveContainer width="100%" height={300}>
          <LineChart data={d.data ?? []}><CartesianGrid strokeDasharray="3 3" />
            <XAxis dataKey="observed_at" tickFormatter={(t) => new Date(t).getHours() + 'h'} fontSize={11} minTickGap={20} /><YAxis fontSize={11} /><Tooltip labelFormatter={(t) => fmtDate(t)} /><Legend />
            <Line dataKey="temperature_c" name="T (°C)" stroke="#dc2626" dot={false} /><Line dataKey="humidity_pct" name="HR (%)" stroke="#2563eb" dot={false} />
            <Line dataKey="wind_speed_kmh" name="Vent (km/h)" stroke="#22583b" dot={false} /><Line dataKey="gust_kmh" name="Rafales" stroke="#86efac" dot={false} />
          </LineChart>
        </ResponsiveContainer>
      )}
      {station?.is_demo && <p className="mt-2 text-xs text-purple-700">Série synthétique de démonstration – pas une mesure réelle.</p>}
    </Modal>
  );
}

function ManualObs({ station, onClose, onDone }: { station: any; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState<Record<string, string>>({ observed_at: new Date().toISOString().slice(0, 16) });
  const [err, setErr] = useState<unknown>(null);
  const [res, setRes] = useState<any>(null);
  const fields = [['temperature_c', 'Température (°C)'], ['humidity_pct', 'Humidité (%)'], ['wind_speed_kmh', 'Vent (km/h)'], ['wind_dir_deg', 'Direction (°)'], ['gust_kmh', 'Rafales (km/h)'], ['precip_mm', 'Précipitations (mm)'], ['pressure_hpa', 'Pression (hPa)'], ['lutte', 'Moyens de lutte']];
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body: any = { observed_at: new Date(v.observed_at).toISOString() };
    for (const [k] of fields) if (v[k] !== undefined && v[k] !== '') body[k] = Number(v[k]);
    try { const r = await api(`/resources/stations/${station.id}/observations`, { body }); setRes(r); if (r.flag === 'ok') onDone(); } catch (e) { setErr(e); }
  };
  return (
    <Modal open={!!station} title={`Saisie manuelle – ${station?.code}`} onClose={onClose}>
      <form onSubmit={submit} className="grid grid-cols-2 gap-2">
        <Field label="Date et heure d'observation"><input type="datetime-local" required className={inputCls} value={v.observed_at} onChange={(e) => setV({ ...v, observed_at: e.target.value })} /></Field>
        {fields.map(([k, l]) => <Field key={k} label={l}><input type="number" step="any" className={inputCls} value={v[k] ?? ''} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></Field>)}
        <div className="col-span-2"><ErrorMsg error={err} />{res && res.flag !== 'ok' && <div className="rounded bg-amber-50 p-2 text-xs text-amber-900">Enregistrée avec le contrôle qualité « {res.flag} » : {[...res.notes.issues, ...res.notes.missing.map((m: string) => `${m} manquant`)].join(' ; ')}</div>}</div>
        <div className="col-span-2 flex justify-end"><Button type="submit">Enregistrer</Button></div>
      </form>
    </Modal>
  );
}

function MoveStation({ station, onClose, onDone }: { station: any; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState({ lat: '', lon: '', comment: '' });
  const [err, setErr] = useState<unknown>(null);
  const hist = useData(() => (station ? api(`/resources/stations/${station.id}/positions`) : Promise.resolve([])), [station?.id]);
  return (
    <Modal open={!!station} title={`Déplacer ${station?.code}`} onClose={onClose}>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Latitude"><input className={inputCls} value={v.lat} onChange={(e) => setV({ ...v, lat: e.target.value })} placeholder={station?.lat.toFixed(5)} /></Field>
        <Field label="Longitude"><input className={inputCls} value={v.lon} onChange={(e) => setV({ ...v, lon: e.target.value })} placeholder={station?.lon.toFixed(5)} /></Field>
        <div className="col-span-2"><Field label="Motif"><input className={inputCls} value={v.comment} onChange={(e) => setV({ ...v, comment: e.target.value })} /></Field></div>
        <div className="col-span-2"><ErrorMsg error={err} /></div>
        <div className="col-span-2 flex justify-end"><Button onClick={async () => { try { await api(`/resources/stations/${station.id}/move`, { body: { lat: Number(v.lat), lon: Number(v.lon), comment: v.comment || undefined } }); onDone(); } catch (e) { setErr(e); } }}>Enregistrer la nouvelle position</Button></div>
      </div>
      <div className="mt-3 text-xs font-semibold text-gray-500">Historique des positions</div>
      {hist.data?.map((h: any, i: number) => <div key={i} className="text-xs">{fmtDate(h.valid_from)} → {h.valid_to ? fmtDate(h.valid_to) : 'actuelle'} : {h.lat.toFixed(4)}, {h.lon.toFixed(4)} {h.comment && `(${h.comment})`}</div>)}
    </Modal>
  );
}

function CreateStation({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState<any>({ type: 'mobile', acquisition_mode: 'saisie_manuelle' });
  const [err, setErr] = useState<unknown>(null);
  const set = (k: string) => (e: any) => setV({ ...v, [k]: e.target.value });
  return (
    <Modal open={open} title="Nouvelle station météorologique" onClose={onClose}>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Code"><input className={inputCls} onChange={set('code')} /></Field>
        <Field label="Nom"><input className={inputCls} onChange={set('nom')} /></Field>
        <Field label="Organisme gestionnaire"><input className={inputCls} onChange={set('organisme')} /></Field>
        <Field label="Type"><select className={inputCls} value={v.type} onChange={set('type')}><option value="onm_fixe">Fixe (ONM)</option><option value="mobile">Mobile / portable</option><option value="locale">Locale (partenaire)</option></select></Field>
        <Field label="Latitude"><input className={inputCls} onChange={set('lat')} /></Field>
        <Field label="Longitude" hint="négative à l'ouest de Greenwich (Oran, Tlemcen, Sidi Bel Abbès…)"><input className={inputCls} onChange={set('lon')} /></Field>
        <WilayaHint className="col-span-2" lat={v.lat} lon={v.lon} nom={v.nom} />
        <Field label="Altitude (m)"><input className={inputCls} onChange={set('altitude_m')} /></Field>
        <Field label="Numéro OMM (facultatif)" hint="5 chiffres, ex. 60520 : relie la station à ses messages SYNOP"><input className={inputCls} maxLength={5} onChange={set('wmo_id')} /></Field>
        <Field label="Mode d'acquisition"><select className={inputCls} value={v.acquisition_mode} onChange={set('acquisition_mode')}>{['api', 'csv', 'excel', 'service_web', 'iot', 'saisie_manuelle', 'import_fichier'].map((m) => <option key={m}>{m}</option>)}</select></Field>
        <div className="col-span-2"><ErrorMsg error={err} /></div>
        <div className="col-span-2 flex justify-end"><Button onClick={async () => { try { await api('/resources/stations', { body: v }); onDone(); } catch (e) { setErr(e); } }}>Créer</Button></div>
      </div>
    </Modal>
  );
}

// ---------------- Modification des attributs ----------------
type FieldDef = { k: string; label: string; type?: 'text' | 'number' | 'select' | 'checkbox'; options?: [string, string][]; hint?: string; full?: boolean };
const COMMON: FieldDef[] = [{ k: 'code', label: 'Code' }, { k: 'nom', label: 'Nom' }, { k: 'organisme', label: 'Organisme' }];
const POS: FieldDef[] = [{ k: 'lat', label: 'Latitude', type: 'number' }, { k: 'lon', label: 'Longitude (négative à l\'ouest)', type: 'number' }];
const EDIT_FIELDS: Record<string, { title: string; fields: FieldDef[]; posLabel?: string }> = {
  stations: { title: 'Modifier la station', fields: [...COMMON,
    { k: 'type', label: 'Type', type: 'select', options: [['onm_fixe', 'Fixe (ONM)'], ['mobile', 'Mobile / portable'], ['locale', 'Locale (partenaire)']] },
    { k: 'wmo_id', label: 'Numéro OMM', hint: '5 chiffres ; vide = aucun' }, { k: 'altitude_m', label: 'Altitude (m)', type: 'number' }, { k: 'commune', label: 'Commune' },
    { k: 'acquisition_mode', label: 'Mode d\'acquisition', type: 'select', options: ['api', 'csv', 'excel', 'service_web', 'iot', 'saisie_manuelle', 'import_fichier'].map((m) => [m, m]) }, ...POS] },
  lookouts: { title: 'Modifier le poste de vigie', fields: [...COMMON, { k: 'altitude_m', label: 'Altitude (m)', type: 'number' },
    { k: 'visibility_radius_km', label: 'Rayon de visibilité (km)', type: 'number' }, { k: 'commune', label: 'Commune' },
    { k: 'personnel', label: 'Personnel' }, { k: 'comm_means', label: 'Moyen de liaison' }, ...POS] },
  cameras: { title: 'Modifier la caméra', fields: [...COMMON,
    { k: 'camera_type', label: 'Type', type: 'select', options: [['visible', 'Visible'], ['thermique', 'Thermique'], ['bispectrale', 'Bispectrale']] },
    { k: 'azimuth_deg', label: 'Orientation (°)', type: 'number' }, { k: 'fov_deg', label: 'Champ de vision (°)', type: 'number' }, { k: 'range_km', label: 'Portée (km)', type: 'number' },
    { k: 'resolution', label: 'Résolution' },
    { k: 'stream_protocol', label: 'Protocole du flux', type: 'select', options: [['', 'non raccordé'], ['rtsp', 'RTSP'], ['onvif', 'ONVIF'], ['http_snapshot', 'Image HTTP'], ['autre', 'autre']] },
    { k: 'stream_url', label: 'Nouvelle adresse du flux', hint: 'Vide = inchangée (l\'adresse actuelle n\'est jamais affichée)' },
    { k: 'effacer_flux', label: 'Effacer l\'adresse du flux', type: 'checkbox' }, ...POS] },
  drones: { title: 'Modifier le drone', posLabel: 'base', fields: [{ k: 'organisme', label: 'Organisme' },
    { k: 'drone_type', label: 'Type', type: 'select', options: [['multirotor', 'Multirotor'], ['voilure_fixe', 'Voilure fixe'], ['vtol', 'VTOL']] },
    { k: 'modele', label: 'Modèle' }, { k: 'operator_name', label: 'Télépilote' }, { k: 'endurance_min', label: 'Autonomie (min)', type: 'number' },
    { k: 'max_range_km', label: 'Portée max (km)', type: 'number' }, { k: 'cruise_speed_kmh', label: 'Vitesse de croisière (km/h)', type: 'number' },
    { k: 'has_visible_cam', label: 'Caméra visible', type: 'checkbox' }, { k: 'has_thermal_cam', label: 'Caméra thermique', type: 'checkbox' },
    { k: 'lat', label: 'Latitude de la base', type: 'number' }, { k: 'lon', label: 'Longitude de la base', type: 'number' }] },
};

/** Un compte de wilaya ne modifie que les moyens de sa wilaya (contrôlé aussi par le serveur). */
function useCanEdit() {
  const { can, user } = useAuth();
  const wilayaAccount = can('referentiels.wilaya') && !can('referentiels.manage');
  return (perm: 'resources.manage' | 'drones.manage', row: any) => can(perm) && (!wilayaAccount || row.wilaya_code === user?.wilayaCode);
}

function EditResource({ kind, row, onClose, onDone }: { kind: keyof typeof EDIT_FIELDS; row: any | null; onClose: () => void; onDone: () => void }) {
  const cfg = EDIT_FIELDS[kind];
  const init = (r: any) => {
    const v: any = {};
    for (const f of cfg.fields) v[f.k] = f.k === 'stream_url' ? '' : f.type === 'checkbox' ? !!r?.[f.k] : (r?.[f.k] ?? '');
    if (kind === 'drones') { v.lat = r?.home_lat ?? ''; v.lon = r?.home_lon ?? ''; }
    for (const k of ['lat', 'lon']) if (v[k] !== '' && v[k] != null) v[k] = String(Math.round(Number(v[k]) * 1e6) / 1e6);
    return v;
  };
  const [v, setV] = useState<any>(() => init(row));
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  if (row && key !== row.id) { setKey(row.id); setV(init(row)); setErr(null); }
  const save = async () => {
    setErr(null); setBusy(true);
    const body: any = {};
    for (const f of cfg.fields) {
      const x = v[f.k];
      if (f.type === 'checkbox') body[f.k] = !!x;
      else if (f.type === 'number') body[f.k] = x === '' || x == null ? (['lat', 'lon'].includes(f.k) ? undefined : null) : Number(String(x).replace(',', '.'));
      else body[f.k] = typeof x === 'string' ? x.trim() : x;
      if (body[f.k] === undefined) delete body[f.k];
    }
    if (kind === 'cameras' && !body.stream_url) delete body.stream_url;
    if (kind === 'drones') delete body.code;
    try { const r = await api(`/resources/${kind}/${row.id}`, { method: 'PUT', body }); onDone(); return r; } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <Modal open={!!row} title={`${cfg.title}${row ? ` ${row.code}` : ''}`} onClose={onClose}>
      <div className="grid grid-cols-2 gap-2">
        {cfg.fields.map((f) => f.type === 'checkbox'
          ? <label key={f.k} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!v[f.k]} onChange={(e) => setV({ ...v, [f.k]: e.target.checked })} />{f.label}</label>
          : <Field key={f.k} label={f.label} hint={f.hint}>{f.type === 'select'
            ? <select className={inputCls} value={v[f.k] ?? ''} onChange={(e) => setV({ ...v, [f.k]: e.target.value })}>{f.options!.map(([a, b]) => <option key={a} value={a}>{b}</option>)}</select>
            : <input className={inputCls} value={v[f.k] ?? ''} onChange={(e) => setV({ ...v, [f.k]: e.target.value })} />}</Field>)}
        <WilayaHint className="col-span-2" lat={v.lat} lon={v.lon} nom={v.nom ?? row?.nom} />
        <p className="col-span-2 text-xs text-gray-500">Changer les coordonnées recalcule la wilaya{kind === 'stations' ? ' et s\'inscrit dans l\'historique des positions de la station' : ''}. Chaque modification est inscrite au journal d'audit (valeurs avant / après).</p>
        <div className="col-span-2"><ErrorMsg error={err} /></div>
        <div className="col-span-2 flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>Annuler</Button><Button disabled={busy} onClick={save}>{busy ? 'Enregistrement…' : 'Enregistrer'}</Button></div>
      </div>
    </Modal>
  );
}

const STATUS_LABEL: Record<string, string> = { operationnel: 'opérationnel', disponible: 'disponible', en_mission: 'en mission', maintenance: 'maintenance', hors_service: 'hors service', hors_ligne: 'hors ligne' };
function StatusSelect({ value, onChange }: { value: string; onChange: (s: string) => void }) {
  return <select className={cx(inputCls, 'w-auto py-0.5 text-xs', STATUS_CLS[value])} value={value} onChange={(e) => onChange(e.target.value)}>
    {['operationnel', 'maintenance', 'hors_service'].map((x) => <option key={x} value={x}>{STATUS_LABEL[x]}</option>)}</select>;
}

/** Formulaire de création d'un poste de vigie ou d'une caméra. Un compte de wilaya ne crée que dans sa wilaya (contrôlé par le serveur). */
function NewResource({ kind, open, onClose, onDone }: { kind: 'lookouts' | 'cameras'; open: boolean; onClose: () => void; onDone: () => void }) {
  const { user } = useAuth();
  const [v, setV] = useState<any>(kind === 'cameras' ? { camera_type: 'thermique', azimuth_deg: 0, fov_deg: 60, range_km: 10 } : { visibility_radius_km: 15 });
  const [err, setErr] = useState<unknown>(null);
  const set = (k: string) => (e: any) => setV({ ...v, [k]: e.target.value });
  const save = async () => {
    setErr(null);
    const body = { ...v, lat: Number(String(v.lat ?? '').replace(',', '.')), lon: Number(String(v.lon ?? '').replace(',', '.')) };
    try { await api(`/resources/${kind}`, { body }); setV(kind === 'cameras' ? { camera_type: 'thermique', azimuth_deg: 0, fov_deg: 60, range_km: 10 } : { visibility_radius_km: 15 }); onDone(); } catch (e) { setErr(e); }
  };
  return (
    <Modal open={open} title={kind === 'cameras' ? 'Nouvelle caméra' : 'Nouveau poste de vigie'} onClose={onClose}>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Code"><input className={inputCls} value={v.code ?? ''} onChange={set('code')} placeholder={kind === 'cameras' ? 'CAM-15-01' : 'VIG-15-01'} /></Field>
        <Field label="Nom"><input className={inputCls} value={v.nom ?? ''} onChange={set('nom')} /></Field>
        <Field label="Organisme"><input className={inputCls} value={v.organisme ?? ''} onChange={set('organisme')} placeholder="Conservation des forêts" /></Field>
        {kind === 'cameras'
          ? <Field label="Type"><select className={inputCls} value={v.camera_type} onChange={set('camera_type')}><option value="visible">Visible</option><option value="thermique">Thermique</option><option value="bispectrale">Bispectrale</option></select></Field>
          : <Field label="Altitude (m)"><input className={inputCls} value={v.altitude_m ?? ''} onChange={set('altitude_m')} /></Field>}
        <Field label="Latitude (degrés décimaux)"><input className={inputCls} value={v.lat ?? ''} onChange={set('lat')} placeholder="36.70" /></Field>
        <Field label="Longitude (négative à l'ouest)"><input className={inputCls} value={v.lon ?? ''} onChange={set('lon')} placeholder="4.05" /></Field>
        <WilayaHint className="col-span-2" lat={v.lat} lon={v.lon} nom={v.nom} />
        {kind === 'lookouts' ? <>
          <Field label="Rayon de visibilité (km)"><input type="number" className={inputCls} value={v.visibility_radius_km} onChange={set('visibility_radius_km')} /></Field>
          <Field label="Commune"><input className={inputCls} value={v.commune ?? ''} onChange={set('commune')} /></Field>
          <Field label="Personnel"><input className={inputCls} value={v.personnel ?? ''} onChange={set('personnel')} placeholder="2 guetteurs, 8 h – 20 h" /></Field>
          <Field label="Moyen de liaison"><input className={inputCls} value={v.comm_means ?? ''} onChange={set('comm_means')} placeholder="radio VHF, téléphone" /></Field>
        </> : <>
          <Field label="Orientation (° depuis le nord)"><input type="number" className={inputCls} value={v.azimuth_deg} onChange={set('azimuth_deg')} /></Field>
          <Field label="Champ de vision (°)"><input type="number" className={inputCls} value={v.fov_deg} onChange={set('fov_deg')} /></Field>
          <Field label="Portée (km)"><input type="number" className={inputCls} value={v.range_km} onChange={set('range_km')} /></Field>
          <Field label="Résolution"><input className={inputCls} value={v.resolution ?? ''} onChange={set('resolution')} placeholder="640 × 512" /></Field>
          <Field label="Protocole du flux"><select className={inputCls} value={v.stream_protocol ?? ''} onChange={set('stream_protocol')}><option value="">non raccordé</option><option value="rtsp">RTSP</option><option value="onvif">ONVIF</option><option value="http_snapshot">Image HTTP</option><option value="autre">autre</option></select></Field>
          <Field label="Adresse du flux (confidentielle)" hint="Conservée, jamais affichée dans les listes"><input className={inputCls} value={v.stream_url ?? ''} onChange={set('stream_url')} /></Field>
        </>}
        {user?.wilayaCode && <p className="col-span-2 text-xs text-gray-500">Compte de wilaya : le point doit être situé dans votre wilaya ({user.wilayaCode}).</p>}
        <div className="col-span-2"><ErrorMsg error={err} /></div>
        <div className="col-span-2 flex justify-end"><Button onClick={save}>Créer</Button></div>
      </div>
    </Modal>
  );
}

// ---------------- Vigies ----------------
function Lookouts() {
  const { can, user } = useAuth();
  const nav = useNavigate();
  const list = useData(() => api('/resources/lookouts'), []);
  const [obs, setObs] = useState<any | null>(null);
  const [create, setCreate] = useState(false);
  const [edit, setEdit] = useState<any | null>(null);
  const canEdit = useCanEdit();
  const [err, setErr] = useState<unknown>(null);
  return (
    <Card title={`Postes de vigie (${list.data?.length ?? '…'})`} actions={can('resources.manage') ? <Button size="sm" onClick={() => setCreate(true)}>+ Nouveau poste de vigie</Button> : undefined}>
      <ErrorMsg error={list.error || err} />
      <NewResource kind="lookouts" open={create} onClose={() => setCreate(false)} onDone={() => { setCreate(false); list.reload(); }} />
      <EditResource kind="lookouts" row={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); list.reload(); }} />
      <table className="w-full text-sm">
        <thead><tr className="border-b"><Th>Code</Th><Th>Nom</Th><Th>Wilaya</Th><Th>Altitude</Th><Th>Rayon visibilité</Th><Th>Personnel / liaison</Th><Th>État</Th><Th>Dernière observation</Th><Th></Th></tr></thead>
        <tbody>
          {list.data?.map((l: any) => (
            <tr key={l.id} className="border-b last:border-0 hover:bg-gray-50">
              <Td className="font-mono text-xs">{l.code} <DemoTag show={l.is_demo} /></Td><Td>{l.nom}</Td><Td className="text-xs">{l.wilaya}</Td>
              <Td className="text-xs">{l.altitude_m ?? '—'} m</Td><Td className="text-xs">{l.visibility_radius_km} km</Td>
              <Td className="text-xs">{l.personnel}<div className="text-gray-500">{l.comm_means}</div></Td>
              <Td>{canEdit('resources.manage', l) ? <StatusSelect value={l.status} onChange={async (st) => { try { await api(`/resources/lookouts/${l.id}/status`, { method: 'PATCH', body: { status: st } }); list.reload(); } catch (e) { setErr(e); } }} /> : <Status s={l.status} />}</Td>
              <Td className="text-xs">{l.last_observation ? ago(l.last_observation) : '—'}</Td>
              <Td className="whitespace-nowrap">
                <Button size="sm" variant="ghost" onClick={() => nav(`/carte?lon=${l.lon}&lat=${l.lat}&z=11`)}>Carte</Button>
                {can('observations.create') && l.status === 'operationnel' && <Button size="sm" onClick={() => setObs(l)}>Signaler</Button>}
                {canEdit('resources.manage', l) && <Button size="sm" variant="ghost" onClick={() => setEdit(l)}>Modifier</Button>}
              </Td>
            </tr>
          ))}
        </tbody>
      </table>
      <LookoutObs post={obs} onClose={() => setObs(null)} />
    </Card>
  );
}

function LookoutObs({ post, onClose }: { post: any; onClose: () => void }) {
  const nav = useNavigate();
  const [v, setV] = useState({ smoke: true, flames: false, azimuth_deg: '', distance_km: '', visibility: 'bonne', description: '' });
  const [err, setErr] = useState<unknown>(null);
  const submit = async () => {
    try {
      const r = await api(`/resources/lookouts/${post.id}/observations`, { body: { ...v, azimuth_deg: Number(v.azimuth_deg), distance_km: Number(v.distance_km), description: v.description || undefined } });
      onClose(); nav(`/alertes/${r.alertId}`);
    } catch (e) { setErr(e); }
  };
  return (
    <Modal open={!!post} title={`Observation – ${post?.nom ?? ''}`} onClose={onClose}>
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-2">
          {(['smoke', 'flames'] as const).map((k) => (
            <button key={k} onClick={() => setV({ ...v, [k]: !v[k] })} className={cx('rounded-lg border-2 py-4 text-lg font-semibold', v[k] ? 'border-orange-600 bg-orange-50 text-orange-800' : 'border-gray-200 text-gray-500')}>{k === 'smoke' ? 'Fumée' : 'Flammes'}</button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Direction (azimut °, 0 = nord)"><input type="number" min={0} max={359} className={inputCls} value={v.azimuth_deg} onChange={(e) => setV({ ...v, azimuth_deg: e.target.value })} /></Field>
          <Field label="Distance estimée (km)"><input type="number" step="0.5" min={0.1} className={inputCls} value={v.distance_km} onChange={(e) => setV({ ...v, distance_km: e.target.value })} /></Field>
          <Field label="Visibilité"><select className={inputCls} value={v.visibility} onChange={(e) => setV({ ...v, visibility: e.target.value })}><option value="bonne">Bonne</option><option value="moyenne">Moyenne</option><option value="mauvaise">Mauvaise</option></select></Field>
          <Field label="Description"><input className={inputCls} value={v.description} onChange={(e) => setV({ ...v, description: e.target.value })} /></Field>
        </div>
        <p className="text-xs text-gray-500">La position du phénomène est calculée à partir du poste, de l'azimut et de la distance ; l'incertitude correspondante est enregistrée. L'heure est horodatée automatiquement.</p>
        <ErrorMsg error={err} />
        <div className="flex justify-end"><Button disabled={!v.azimuth_deg || !v.distance_km || (!v.smoke && !v.flames)} onClick={submit}>Transmettre au centre</Button></div>
      </div>
    </Modal>
  );
}

// ---------------- Caméras ----------------
function Cameras() {
  const { can, user } = useAuth();
  const nav = useNavigate();
  const list = useData(() => api('/resources/cameras'), []);
  const [det, setDet] = useState<any | null>(null);
  const [v, setV] = useState({ detection_type: 'anomalie_thermique', azimuth_deg: '', distance_km: '', confidence: '0.8' });
  const [err, setErr] = useState<unknown>(null);
  const [create, setCreate] = useState(false);
  const [edit, setEdit] = useState<any | null>(null);
  const canEdit = useCanEdit();
  return (
    <Card title={`Caméras (${list.data?.length ?? '…'})`} actions={can('resources.manage') ? <Button size="sm" onClick={() => setCreate(true)}>+ Nouvelle caméra</Button> : undefined}>
      <ErrorMsg error={list.error || err} />
      <NewResource kind="cameras" open={create} onClose={() => setCreate(false)} onDone={() => { setCreate(false); list.reload(); }} />
      <EditResource kind="cameras" row={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); list.reload(); }} />
      <p className="mb-2 text-xs text-gray-500">Les flux vidéo (RTSP/ONVIF) ne sont pas encore raccordés : seules les métadonnées et les détections saisies ou issues d'un module IA externe sont gérées. Toute détection crée une alerte à vérifier, jamais un incendie confirmé.</p>
      <table className="w-full text-sm">
        <thead><tr className="border-b"><Th>Code</Th><Th>Nom</Th><Th>Type</Th><Th>Orientation / champ</Th><Th>Portée</Th><Th>Flux</Th><Th>État</Th><Th></Th></tr></thead>
        <tbody>
          {list.data?.map((c: any) => (
            <tr key={c.id} className="border-b last:border-0 hover:bg-gray-50">
              <Td className="font-mono text-xs">{c.code} <DemoTag show={c.is_demo} /></Td><Td>{c.nom}<div className="text-xs text-gray-500">{c.wilaya}</div></Td><Td className="text-xs">{c.camera_type}</Td>
              <Td className="text-xs">{c.azimuth_deg}° / {c.fov_deg}°</Td><Td className="text-xs">{c.range_km} km</Td>
              <Td className="text-xs">{c.stream_protocol ?? '—'} {c.stream_available ? '(disponible)' : '(non raccordé)'}</Td>
              <Td>{canEdit('resources.manage', c) ? <StatusSelect value={c.status} onChange={async (st) => { try { await api(`/resources/cameras/${c.id}/status`, { method: 'PATCH', body: { status: st } }); list.reload(); } catch (e) { setErr(e); } }} /> : <Status s={c.status} />}</Td>
              <Td className="whitespace-nowrap"><Button size="sm" variant="ghost" onClick={() => nav(`/carte?lon=${c.lon}&lat=${c.lat}&z=11`)}>Carte</Button>
                {can('observations.create') && <Button size="sm" onClick={() => { setDet(c); setV({ ...v, azimuth_deg: String(c.azimuth_deg) }); }}>Détection</Button>}
                {canEdit('resources.manage', c) && <Button size="sm" variant="ghost" onClick={() => setEdit(c)}>Modifier</Button>}</Td>
            </tr>
          ))}
        </tbody>
      </table>
      <Modal open={!!det} title={`Détection – ${det?.nom ?? ''}`} onClose={() => setDet(null)}>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Type"><select className={inputCls} value={v.detection_type} onChange={(e) => setV({ ...v, detection_type: e.target.value })}><option value="anomalie_thermique">Anomalie thermique</option><option value="fumee">Fumée</option><option value="flamme">Flamme</option></select></Field>
          <Field label="Confiance (0–1)"><input type="number" step="0.05" min="0" max="1" className={inputCls} value={v.confidence} onChange={(e) => setV({ ...v, confidence: e.target.value })} /></Field>
          <Field label="Azimut (°)"><input type="number" className={inputCls} value={v.azimuth_deg} onChange={(e) => setV({ ...v, azimuth_deg: e.target.value })} /></Field>
          <Field label="Distance (km)"><input type="number" step="0.1" className={inputCls} value={v.distance_km} onChange={(e) => setV({ ...v, distance_km: e.target.value })} /></Field>
          <div className="col-span-2"><ErrorMsg error={err} /></div>
          <div className="col-span-2 flex justify-end"><Button onClick={async () => { try { const r = await api(`/resources/cameras/${det.id}/detections`, { body: { ...v, azimuth_deg: Number(v.azimuth_deg), distance_km: Number(v.distance_km), confidence: Number(v.confidence) } }); setDet(null); nav(`/alertes/${r.alertId}`); } catch (e) { setErr(e); } }}>Créer l'observation</Button></div>
        </div>
      </Modal>
    </Card>
  );
}

// ---------------- Drones ----------------
function Drones() {
  const { can } = useAuth();
  const list = useData(() => api('/resources/drones'), []);
  const missions = useData(() => api('/missions'), []);
  const [err, setErr] = useState<unknown>(null);
  const update = async (id: string, body: any) => { try { await api(`/resources/drones/${id}`, { method: 'PATCH', body }); list.reload(); } catch (e) { setErr(e); } };
  const [camera, setCamera] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editD, setEditD] = useState<any | null>(null);
  const canEditD = useCanEdit();
  return (
    <div className="space-y-3">
      <DroneOrders />
      <Card title={`Drones (${list.data?.length ?? '…'})`} actions={can('drones.manage') ? <Button size="sm" onClick={() => setCreating(true)}>+ Nouveau drone</Button> : undefined}>
        <ErrorMsg error={list.error || err} />
        <table className="w-full text-sm">
          <thead><tr className="border-b"><Th>Code</Th><Th>Modèle / organisme</Th><Th>Capteurs</Th><Th>Autonomie</Th><Th>Rayon</Th><Th>Batterie</Th><Th>État</Th><Th>Télépilote</Th><Th>Position / trajectoire</Th></tr></thead>
          <tbody>
            {list.data?.map((d: any) => (
              <tr key={d.id} className="border-b last:border-0 hover:bg-gray-50">
                <Td className="font-mono text-xs">{d.code} <DemoTag show={d.is_demo} /></Td>
                <Td>{d.modele}<div className="text-xs text-gray-500">{d.organisme} · {d.wilaya}</div></Td>
                <Td className="text-xs">visible{d.has_thermal_cam && ' + thermique'}</Td><Td className="text-xs">{d.endurance_min} min</Td><Td className="text-xs">{d.max_range_km} km</Td>
                <Td>{can('drones.manage') ? <input type="number" min={0} max={100} defaultValue={d.battery_pct} className="w-16 rounded border px-1 text-xs" onBlur={(e) => Number(e.target.value) !== d.battery_pct && update(d.id, { battery_pct: Number(e.target.value) })} /> : `${d.battery_pct} %`}</Td>
                <Td>{can('drones.manage') ? (
                  <select className="rounded border px-1 py-0.5 text-xs" value={d.status} onChange={(e) => update(d.id, { status: e.target.value })}>{RESOURCE_STATUSES.map((s) => <option key={s}>{s}</option>)}</select>
                ) : <Status s={d.status} />}</Td>
                <Td className="text-xs">{d.operator_name}</Td>
                <Td className="text-xs">
                  {d.last_telemetry_at
                    ? <><span className={cx('font-semibold', Date.now() - Date.parse(d.last_telemetry_at) < 120_000 ? 'text-green-700' : 'text-gray-600')}>{Date.now() - Date.parse(d.last_telemetry_at) < 120_000 ? '● en direct' : `vue ${fmtDate(d.last_telemetry_at)}`}</span>
                        {d.last_telemetry_simulated && <span className="ms-1 rounded bg-fuchsia-700 px-1 text-[10px] font-bold text-white">SIMULÉ</span>}
                        <div className="text-gray-500">{Number(d.lat).toFixed(4)}, {Number(d.lon).toFixed(4)}{d.altitude_m != null && ` · ${Math.round(d.altitude_m)} m`} · {d.points_24h} pts/24 h</div></>
                    : <span className="text-gray-400">aucune télémétrie</span>}
                  {can('missions.record_result') && <TrackUpload code={d.code} onDone={list.reload} />}
                  <button className="text-forest-700 hover:underline" onClick={() => setCamera(d.code)}>📷 Caméra{d.photos ? ` (${d.photos})` : ''}</button>
                  {canEditD('drones.manage', d) && <button className="ms-2 text-forest-700 hover:underline" onClick={() => setEditD(d)}>Modifier</button>}
                </Td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 text-xs text-gray-500">
          Position en temps réel : passerelle de la station sol (MAVLink : <code>scripts/passerelles/drone_mavlink.py</code>) ou logiciel constructeur, avec une clé d'API
          (Administration → Clés d'API). Après le vol : importer le journal (GPX, KML, CSV, journal DJI exporté en CSV). Trajectoires : couche « Trajectoires drones » de la carte.
          La plateforme ne pilote aucun drone : elle reçoit seulement les positions.</p>
      </Card>
      {camera && <DroneCamera code={camera} onClose={() => { setCamera(null); list.reload(); }} />}
      <CreateDrone open={creating} onClose={() => setCreating(false)} onDone={() => { setCreating(false); list.reload(); }} />
      <EditResource kind="drones" row={editD} onClose={() => setEditD(null)} onDone={() => { setEditD(null); list.reload(); }} />
      <Card title="Toutes les missions récentes (vérifications, suivis, ordres)">
        <table className="w-full text-sm">
          <thead><tr className="border-b"><Th>Alerte</Th><Th>Moyen</Th><Th>Statut</Th><Th>Proposée</Th><Th>Résultat</Th></tr></thead>
          <tbody>{missions.data?.map((m: any) => (
            <tr key={m.id} className="border-b last:border-0"><Td className="font-mono text-xs">{m.alert_code ?? m.fire_code ?? m.titre}</Td><Td className="text-xs">{m.resource_type ?? '—'} {m.drone_code ?? m.proposal?.code ?? ''}</Td><Td className="text-xs font-semibold">{m.status}</Td><Td className="text-xs">{fmtDate(m.proposed_at)}</Td><Td className="text-xs">{m.result ?? '—'}</Td></tr>
          ))}</tbody>
        </table>
      </Card>
    </div>
  );
}

function CreateDrone({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState<any>({ drone_type: 'multirotor', endurance_min: 45, max_range_km: 8, cruise_speed_kmh: 50, has_visible_cam: true, has_thermal_cam: false, lat: '36.70', lon: '4.40' });
  const [err, setErr] = useState<unknown>(null);
  const set = (k: string) => (e: any) => setV({ ...v, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  return (
    <Modal open={open} title="Nouveau drone" onClose={onClose}>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Code" hint="identique dans la passerelle ou le simulateur"><input className={inputCls} value={v.code ?? ''} onChange={set('code')} placeholder="DR-TO-01" /></Field>
        <Field label="Organisme"><input className={inputCls} value={v.organisme ?? ''} onChange={set('organisme')} placeholder="Conservation des forêts de Tizi Ouzou" /></Field>
        <Field label="Type"><select className={inputCls} value={v.drone_type} onChange={set('drone_type')}><option value="multirotor">Multirotor</option><option value="voilure_fixe">Voilure fixe</option><option value="vtol">VTOL</option></select></Field>
        <Field label="Modèle"><input className={inputCls} value={v.modele ?? ''} onChange={set('modele')} /></Field>
        <Field label="Autonomie (min)"><input type="number" className={inputCls} value={v.endurance_min} onChange={set('endurance_min')} /></Field>
        <Field label="Rayon d'action (km, aller)"><input type="number" className={inputCls} value={v.max_range_km} onChange={set('max_range_km')} /></Field>
        <Field label="Vitesse de croisière (km/h)"><input type="number" className={inputCls} value={v.cruise_speed_kmh} onChange={set('cruise_speed_kmh')} /></Field>
        <Field label="Télépilote"><input className={inputCls} value={v.operator_name ?? ''} onChange={set('operator_name')} /></Field>
        <Field label="Base – latitude"><input className={inputCls} value={v.lat} onChange={set('lat')} /></Field>
        <Field label="Base – longitude"><input className={inputCls} value={v.lon} onChange={set('lon')} /></Field>
        <WilayaHint className="col-span-2" lat={v.lat} lon={v.lon} />
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={v.has_visible_cam} onChange={set('has_visible_cam')} /> Caméra visible</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={v.has_thermal_cam} onChange={set('has_thermal_cam')} /> Caméra thermique</label>
        <div className="col-span-2"><ErrorMsg error={err} /></div>
        <div className="col-span-2 flex justify-end"><Button disabled={!v.code || !v.organisme} onClick={async () => {
          setErr(null);
          try { await api('/resources/drones', { body: { ...v, lat: Number(String(v.lat).replace(',', '.')), lon: Number(String(v.lon).replace(',', '.')) } }); onDone(); } catch (e) { setErr(e); }
        }}>Créer</Button></div>
      </div>
    </Modal>
  );
}

function TrackUpload({ code, onDone }: { code: string; onDone: () => void }) {
  const [msg, setMsg] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  const send = async (f: File) => {
    const fd = new FormData(); fd.append('file', f);
    try { const r = await api(`/telemetry/drones/${code}/upload`, { form: fd }); setMsg(`${r.inseres}/${r.recus} points`); onDone(); }
    catch (e: any) { setMsg(e.message ?? 'erreur'); }
  };
  return (
    <div className="mt-1">
      <input ref={ref} type="file" accept=".gpx,.kml,.csv,.txt" className="hidden" onChange={(e) => e.target.files?.[0] && send(e.target.files[0])} />
      <button className="text-forest-700 hover:underline" onClick={() => ref.current?.click()}>Importer un journal de vol</button>
      {msg && <span className="ms-1 text-gray-600">{msg}</span>}
    </div>
  );
}

// ---------------- Satellite ----------------
function Satellite() {
  const { can } = useAuth();
  const nav = useNavigate();
  const list = useData(() => api('/satellite', { params: { hours: 24 * 7 } }), []);
  const jobs = useData(() => api('/admin/jobs'), []);
  const [rep, setRep] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const firms = jobs.data?.connectors.find((c: any) => c.name === 'FIRMS');
  const upload = async (file: File) => {
    const fd = new FormData(); fd.append('file', file);
    try { setRep(await api('/satellite/import-firms-csv', { form: fd })); list.reload(); } catch (e) { setErr(e); }
  };
  return (
    <Card title="Détections thermiques – 7 jours" actions={can('imports.run') && <label className="cursor-pointer rounded-md border px-2.5 py-1 text-xs hover:bg-gray-50">Importer un CSV FIRMS<input type="file" accept=".csv" hidden onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} /></label>}>
      <div className="mb-2 rounded bg-gray-50 p-2 text-xs text-gray-600">
        Connecteur API FIRMS : <b>{firms ? (firms.configured ? `configuré – dernier succès ${fmtDate(firms.last_success_at)}${firms.last_error ? `, dernière erreur : ${firms.last_error}` : ''}` : 'non configuré (FIRMS_MAP_KEY vide)') : 'pas encore exécuté'}</b>.
        Au sud de 34°N, les anomalies éloignées des massifs (torchères gazières) sont enregistrées sans créer d'alerte. Une anomalie isolée n'est jamais un incendie confirmé.
      </div>
      <ErrorMsg error={list.error || err} />
      {rep && <div className="mb-2 rounded bg-forest-50 p-2 text-xs">Import : {rep.recues} reçues · {rep.nouvelles} nouvelles · {rep.doublons} doublons · {rep.alertes} transmises au moteur d'alertes · filtrées : {rep.filtrees.confiance_faible} confiance faible, {rep.filtrees.hors_zone} hors zone</div>}
      <table className="w-full text-sm">
        <thead><tr className="border-b"><Th>Observé (UTC)</Th><Th>Reçu</Th><Th>Capteur</Th><Th>Position</Th><Th>Confiance</Th><Th>FRP</Th><Th>Forêt</Th><Th>Alerte</Th></tr></thead>
        <tbody>{list.data?.map((d: any) => (
          <tr key={d.id} className="border-b last:border-0"><Td className="text-xs">{fmtDate(d.observed_at)} <DemoTag show={d.is_demo} /></Td><Td className="text-xs text-gray-500">{fmtDate(d.received_at)}</Td>
            <Td className="text-xs">{d.sensor} {d.satellite}</Td><Td className="font-mono text-xs">{d.lat.toFixed(4)}, {d.lon.toFixed(4)}</Td><Td className="text-xs">{d.confidence}</Td><Td className="text-xs">{d.frp_mw ?? '—'}</Td>
            <Td className="text-xs">{d.in_forest ? 'oui' : 'non'}</Td><Td>{d.alert_id ? <Button size="sm" variant="ghost" onClick={() => nav(`/alertes/${d.alert_id}`)}>Ouvrir</Button> : <span className="text-xs text-gray-400">filtrée</span>}</Td></tr>
        ))}</tbody>
      </table>
    </Card>
  );
}
