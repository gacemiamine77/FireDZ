/**
 * Volet SUIVI DES INCENDIES EN COURS : tableau de situation par incendie
 * (aléa, risque de propagation = prévisions des modèles, enjeux menacés, eau, moyens engagés et disponibles, consignes).
 */
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Circle as CircleStyle, Fill, RegularShape, Stroke, Style, Text } from 'ol/style';
import { api } from '../services/api';
import { useAuth } from '../services/auth';
import { useRealtime } from '../services/realtime';
import MapView from '../maps/MapView';
import { UNIT_LETTER, UNIT_STATUS_COLORS } from '../maps/catalog';
import { ago, Button, Card, cx, DemoTag, Empty, ErrorMsg, Field, fmtDate, inputCls, Modal, PriorityBadge, useData } from '../components/ui';
import { UNIT_TYPES, UnitStatus } from './prevention/UnitsPanel';

const FIRE_STATUS: Record<string, [string, string]> = { actif: ['Actif', 'bg-red-100 text-red-800'], maitrise: ['Maîtrisé', 'bg-amber-100 text-amber-800'], eteint: ['Éteint', 'bg-gray-100 text-gray-600'] };
const THREAT_COLORS = ['#7f1d1d', '#dc2626', '#f97316', '#eab308', '#6b7280'];
const CARD = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
const cardinal = (d: number | null | undefined) => (d === null || d === undefined ? '' : CARD[Math.round(Number(d) / 45) % 8]);

export default function SuiviPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const fires = useData(() => api<any[]>('/suivi/fires'), []);
  useRealtime('fire:upsert', () => fires.reload());
  const current = id ?? fires.data?.[0]?.id;
  return (
    <div className="grid gap-3 p-4 xl:grid-cols-[300px_1fr]">
      <div className="space-y-2">
        <h1 className="text-lg font-semibold">Incendies en cours</h1>
        <ErrorMsg error={fires.error} />
        {fires.data && !fires.data.length && <Card><Empty>Aucun incendie actif ou maîtrisé.</Empty></Card>}
        {fires.data?.map((f) => (
          <button key={f.id} onClick={() => nav(`/suivi/${f.id}`)} className={cx('w-full rounded-lg border bg-white p-2.5 text-left text-xs shadow-sm', current === f.id ? 'border-red-600 ring-1 ring-red-600' : 'border-gray-200 hover:border-gray-400')}>
            <div className="flex items-center justify-between">
              <span className="font-mono text-sm font-semibold">{f.code}</span>
              <span className={cx('rounded px-1.5', FIRE_STATUS[f.status][1])}>{FIRE_STATUS[f.status][0]}</span>
            </div>
            <div className="text-gray-600">{f.wilaya ?? '—'}{f.commune && ` · ${f.commune}`} · détecté {ago(f.first_detected_at)} <DemoTag show={f.is_demo} /></div>
            <div className="mt-1 grid grid-cols-3 gap-1 text-center">
              <div className="rounded bg-gray-50 py-0.5"><div className="font-semibold">{f.surface_ha ?? '—'}</div><div className="text-[10px] text-gray-500">ha observés</div></div>
              <div className="rounded bg-gray-50 py-0.5"><div className={cx('font-semibold', f.enjeux_menaces > 0 && 'text-red-700')}>{f.enjeux_menaces}</div><div className="text-[10px] text-gray-500">enjeux menacés</div></div>
              <div className="rounded bg-gray-50 py-0.5"><div className="font-semibold">{f.moyens_engages}</div><div className="text-[10px] text-gray-500">moyens engagés</div></div>
            </div>
            <div className="mt-1 text-[10px] text-gray-500">{f.simulation_le ? `Prévision ${ago(f.simulation_le)} – jusqu'à ${Math.round(f.horizon_max_min / 60 * 10) / 10} h` : 'Aucune simulation'}</div>
          </button>))}
      </div>
      <div>{current ? <Situation key={current} id={current} onChange={() => fires.reload()} /> : <Card><Empty>Sélectionnez un incendie.</Empty></Card>}</div>
    </div>
  );
}

function Situation({ id, onChange }: { id: string; onChange: () => void }) {
  const { can } = useAuth();
  const s = useData(() => api(`/suivi/fires/${id}`), [id]);
  const geo = useData(() => api(`/suivi/fires/${id}/geo`), [id]);
  const [engage, setEngage] = useState<any | null>(null);
  const [droneOpen, setDroneOpen] = useState(false);
  const [validate, setValidate] = useState<any | null>(null);
  const [err, setErr] = useState<unknown>(null);
  useRealtime(['layers:refresh', 'mission:upsert', 'fire:upsert'], () => { s.reload(); geo.reload(); });
  const d = s.data;
  const threat = useMemo(() => new Map<number, number>((d?.enjeux.liste ?? []).map((e: any) => [e.id, e.niveau])), [d]);
  const overlays = useMemo(() => geo.data ? [{
    id: 'situation', label: 'Situation', fit: true, geojson: geo.data, style: (f: any) => {
      const k = f.get('kind');
      if (k === 'perimetre') return new Style({ fill: new Fill({ color: 'rgba(220,38,38,0.35)' }), stroke: new Stroke({ color: '#991b1b', width: 2 }) });
      if (k === 'prevision') {
        const env = f.get('type') === 'enveloppe';
        return new Style({ fill: new Fill({ color: env ? 'rgba(124,58,237,0.04)' : 'rgba(124,58,237,0.08)' }), stroke: new Stroke({ color: '#7c3aed', width: env ? 0.8 : 1.6, lineDash: env ? [2, 4] : [6, 4] }),
          text: env ? undefined : new Text({ text: `+${Math.round(f.get('horizon_min') / 6) / 10} h`, font: 'bold 10px sans-serif', fill: new Fill({ color: '#5b21b6' }), stroke: new Stroke({ color: '#fff', width: 3 }), placement: 'line' }) });
      }
      if (k === 'eclosion') return new Style({ image: new RegularShape({ points: 3, radius: 8, fill: new Fill({ color: '#b91c1c' }), stroke: new Stroke({ color: '#fff', width: 1.5 }) }) });
      if (k === 'enjeu') { const n = threat.get(f.get('id')) ?? 4; return new Style({ image: new CircleStyle({ radius: n <= 1 ? 8 : 6, fill: new Fill({ color: THREAT_COLORS[n] }), stroke: new Stroke({ color: '#fff', width: 1.5 }) }) }); }
      if (k === 'eau') return new Style({ image: new CircleStyle({ radius: 6, fill: new Fill({ color: '#0284c7' }), stroke: new Stroke({ color: '#fff', width: 1.5 }) }), text: new Text({ text: '💧', font: '9px sans-serif' }) });
      if (k === 'moyen') return new Style({ image: new RegularShape({ points: 4, radius: 9, angle: Math.PI / 4, fill: new Fill({ color: UNIT_STATUS_COLORS[f.get('statut')] ?? '#6b7280' }), stroke: new Stroke({ color: '#fff', width: 1.5 }) }),
        text: new Text({ text: UNIT_LETTER[f.get('type')] ?? '?', font: 'bold 10px sans-serif', fill: new Fill({ color: '#fff' }) }) });
      return new Style({});
    },
  }] : [], [geo.data, threat]);
  const visible = useMemo(() => new Set(['forests', 'assembly_points', 'safety_zones', 'safety_routes']), []);
  if (!d) return <Card><ErrorMsg error={s.error} />{s.loading && <Empty>Chargement de la situation…</Empty>}</Card>;
  const f = d.incendie, a = d.alea, p = d.propagation, e = d.enjeux, m = d.moyens;
  const release = async (eng: any) => {
    if (!confirm(`Désengager ${eng.code} ? Il repassera « disponible » à sa base.`)) return;
    setErr(null);
    try { await api(`/suivi/engagements/${eng.engagement_id}/release`, { body: {} }); s.reload(); geo.reload(); onChange(); } catch (x) { setErr(x); }
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-200 bg-white px-4 py-2.5">
        <div>
          <div className="flex items-center gap-2"><h2 className="font-mono text-lg font-semibold">{f.code}</h2><span className={cx('rounded px-1.5 text-xs', FIRE_STATUS[f.status][1])}>{FIRE_STATUS[f.status][0]}</span>
            {f.priority_level && <PriorityBadge level={f.priority_level} score={f.priority_score} />}<DemoTag show={f.is_demo} /></div>
          <div className="text-xs text-gray-600">{f.wilaya ?? '—'}{e.communes.length ? ` · ${e.communes.join(', ')}` : ''} · détecté le {fmtDate(f.first_detected_at)} (depuis {f.duree_h} h)</div>
        </div>
        <div className="flex gap-2 text-xs">
          <Link className="rounded border border-gray-300 px-2.5 py-1 hover:bg-gray-50" to={`/incendies/${f.id}`}>Fiche incendie, périmètres et simulations</Link>
          {f.alert_id && <Link className="rounded border border-gray-300 px-2.5 py-1 hover:bg-gray-50" to={`/alertes/${f.alert_id}`}>Alerte {f.alert_code}</Link>}
        </div>
      </div>
      {d.avertissements.length > 0 && <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"><ul className="list-disc pl-4">{d.avertissements.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul></div>}
      <ErrorMsg error={err} />

      <div className="grid gap-3 2xl:grid-cols-5">
        <Card title="Carte de situation" className="2xl:col-span-3">
          <div className="h-[520px] overflow-hidden rounded"><MapView visible={visible} overlays={overlays} /></div>
          <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-gray-600">
            <span className="flex items-center gap-1"><span className="h-3 w-4 border-2 border-red-800 bg-red-600/40" />Périmètre OBSERVÉ</span>
            <span className="flex items-center gap-1"><span className="h-3 w-4 border-2 border-dashed border-violet-600" />Périmètre SIMULÉ (prévision, +h)</span>
            <span className="flex items-center gap-1"><span className="h-3 w-4 border border-dotted border-violet-600" />Enveloppe d'ensemble</span>
            {['Dans le périmètre', 'Atteint par la prévision', 'Atteinte possible', 'Exposé < 2 km', 'À surveiller'].map((l, i) => <span key={l} className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-full" style={{ background: THREAT_COLORS[i] }} />{l}</span>)}
            <span>◆ moyens (C CCF, M colonne, E équipe, H hélico, A avion)</span><span className="text-sky-700">● point d'eau</span>
          </div>
        </Card>
        <div className="space-y-3 2xl:col-span-2">
          <Card title="Aléa">
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
              {a.meteo ? <>
                <Row k="Température" v={`${a.meteo.temperature_c} °C`} /><Row k="Humidité" v={`${a.meteo.humidity_pct} %`} warn={a.meteo.humidity_pct < 25} />
                <Row k="Vent" v={<span className="inline-flex items-center gap-1">{a.meteo.wind_speed_kmh} km/h du {cardinal(a.meteo.wind_dir_deg)} ({a.meteo.wind_dir_deg}°)
                  <span className="inline-block" style={{ transform: `rotate(${(Number(a.meteo.wind_dir_deg) + 180) % 360}deg)` }} title="Sens où souffle le vent">↑</span></span>} warn={a.meteo.wind_speed_kmh >= 30} />
                <Row k="Rafales" v={a.meteo.gust_kmh ? `${a.meteo.gust_kmh} km/h` : '—'} />
                <div className="col-span-2 text-[10px] text-gray-500">Station {a.meteo.station} à {a.meteo.distance_km} km, {ago(a.meteo.observed_at)} <DemoTag show={a.meteo.is_demo} /></div>
              </> : <div className="col-span-2 text-amber-700">Pas de météo récente à proximité.</div>}
              {a.fwi && <><Row k="FWI / ISI" v={`${a.fwi.fwi} / ${a.fwi.isi}`} /><Row k="FFMC" v={a.fwi.ffmc} /></>}
              <Row k="Danger du jour" v={a.danger?.classe ?? '—'} warn={['Élevé', 'Très élevé'].includes(a.danger?.classe)} />
              <Row k="Risque (carte)" v={a.risque?.classe ?? 'non calculé'} />
              <div className="col-span-2 border-t border-gray-100 pt-1"><span className="text-gray-500">Végétation : </span>{a.vegetation.declaree ?? '—'}
                {a.vegetation.massif && <> · massif {a.vegetation.massif.nom}{a.vegetation.massif.essence_dominante && ` (${a.vegetation.massif.essence_dominante})`}{a.vegetation.massif.modele_combustible && `, modèle ${a.vegetation.massif.modele_combustible}`}</>}</div>
              {d.perimetre && <div className="col-span-2 border-t border-gray-100 pt-1"><span className="text-gray-500">Dernier périmètre observé : </span><b>{d.perimetre.surface_ha} ha</b> ({fmtDate(d.perimetre.observe_le)}, {d.perimetre.source})
                {d.perimetre.expansion_ha_h !== null && <> · progression {d.perimetre.expansion_ha_h} ha/h vers le {cardinal(d.perimetre.direction_deg)}</>}</div>}
            </div>
          </Card>
          <Card title="Risque de propagation (prévisions)">
            {!p.simulation ? <p className="text-xs text-gray-600">{p.note} <Link className="text-forest-700 underline" to={`/incendies/${f.id}`}>Lancer une simulation</Link></p> : <>
              <div className="mb-1 text-[11px] text-gray-500">Modèle {p.simulation.modele}, calculé {ago(p.simulation.calculee_le)}, départ {fmtDate(p.simulation.depart)} · {p.simulation.hypotheses} hypothèse(s) explicite(s)</div>
              <table className="w-full text-xs">
                <thead className="text-left text-gray-500"><tr><th>Horizon</th><th>Prévu pour</th><th className="text-right">Surface prévue</th><th className="text-right">Enveloppe max</th><th className="text-right">Portée max</th></tr></thead>
                <tbody>{p.horizons.map((h: any) => (
                  <tr key={h.horizon_min} className="border-t border-gray-100"><td className="py-0.5">+{Math.round(h.horizon_min / 6) / 10} h</td><td>{fmtDate(h.valide_a)}</td>
                    <td className="text-right">{h.prevu_ha ?? '—'} ha</td><td className="text-right">{h.enveloppe_max_ha ? `${h.enveloppe_max_ha} ha` : '—'}</td><td className="text-right">{h.portee_max_m ? `${(h.portee_max_m / 1000).toFixed(1)} km` : '—'}</td></tr>))}</tbody>
              </table>
              <p className="mt-1 text-[11px] font-medium text-violet-800">{p.note}</p>
              {p.simulation.avertissements?.length > 0 && <ul className="mt-1 list-disc pl-4 text-[10px] text-gray-500">{p.simulation.avertissements.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>}
            </>}
          </Card>
        </div>
      </div>

      <div className="grid gap-3 xl:grid-cols-2">
        <Card title={<>Enjeux <span className="font-normal text-gray-500">à moins de 10 km</span></>}>
          <div className="mb-2 grid grid-cols-5 gap-1 text-center text-[10px]">
            {[['Dans le périmètre', e.dans_perimetre], ['Atteints (prévision)', e.atteints_prevision], ['Atteinte possible', e.atteinte_possible], ['Exposés < 2 km', e.exposes], ['À surveiller', e.a_surveiller]].map(([l, n], i) => (
              <div key={l as string} className="rounded py-1" style={{ background: `${THREAT_COLORS[i]}1a` }}><div className="text-base font-semibold" style={{ color: THREAT_COLORS[i] }}>{n as number}</div>{l}</div>))}
          </div>
          {e.foret_menacee?.ha && <p className="mb-1 text-xs">Forêt dans le périmètre prévu à +{Math.round(e.foret_menacee.horizon_min / 6) / 10} h : <b>{e.foret_menacee.ha} ha</b> ({e.foret_menacee.massifs})</p>}
          {e.points_rassemblement_menaces.length > 0 && <p className="mb-1 rounded bg-red-50 px-2 py-1 text-xs text-red-800">Points de rassemblement proches d'un périmètre simulé : {e.points_rassemblement_menaces.map((x: any) => `${x.nom} (+${Math.round(x.horizon_min / 6) / 10} h)`).join(', ')} – vérifier les consignes.</p>}
          {!e.liste.length ? <Empty>Aucun enjeu recensé à moins de 10 km.</Empty> : (
            <div className="max-h-72 overflow-auto"><table className="w-full text-xs">
              <thead className="sticky top-0 bg-gray-50 text-left text-gray-500"><tr><th className="px-1.5 py-1">Enjeu</th><th className="px-1.5">Situation</th><th className="px-1.5 text-right">Distance</th><th className="px-1.5 text-right">Atteinte prévue</th></tr></thead>
              <tbody>{e.liste.map((x: any) => (
                <tr key={x.id} className="border-t border-gray-100"><td className="px-1.5 py-1"><span className="mr-1 inline-block h-2 w-2 rounded-full" style={{ background: THREAT_COLORS[x.niveau] }} />{x.nom} <span className="text-gray-400">({x.categorie})</span> <DemoTag show={x.is_demo} /></td>
                  <td className="px-1.5">{x.niveau_label}</td><td className="px-1.5 text-right">{x.distance_m < 1000 ? `${x.distance_m} m` : `${(x.distance_m / 1000).toFixed(1)} km`} {cardinal(x.direction_deg)}</td>
                  <td className="px-1.5 text-right">{x.delai_min !== null ? `+${Math.round(x.delai_min / 6) / 10} h` : '—'}</td></tr>))}</tbody>
            </table></div>)}
        </Card>
        <Card title="Moyens">
          <h3 className="mb-1 text-xs font-semibold text-gray-700">Engagés ({m.engages.length})</h3>
          {!m.engages.length ? <p className="text-xs text-gray-500">Aucun moyen engagé.</p> : (
            <table className="mb-3 w-full text-xs"><tbody>{m.engages.map((u: any) => (
              <tr key={u.engagement_id} className="border-t border-gray-100"><td className="py-1 font-mono">{u.code} <DemoTag show={u.is_demo} /></td><td>{UNIT_TYPES[u.type]}</td><td className="text-gray-600">{u.mission ?? ''}</td><td className="text-gray-500">{ago(u.engaged_at)}</td>
                <td className="text-right">{can('fires.manage') && <Button size="sm" variant="ghost" onClick={() => release(u)}>Désengager</Button>}</td></tr>))}</tbody></table>)}
          <h3 className="mb-1 text-xs font-semibold text-gray-700">Disponibles les plus proches <span className="font-normal text-gray-500">(délai estimé ; cible {m.delai_cible_min} min)</span></h3>
          {!m.disponibles_proches.length ? <p className="text-xs text-gray-500">Aucun moyen disponible.</p> : (
            <table className="w-full text-xs"><tbody>{m.disponibles_proches.map((u: any) => (
              <tr key={u.id} className="border-t border-gray-100"><td className="py-1 font-mono">{u.code} <DemoTag show={u.is_demo} /></td><td>{u.type_label}</td><td><UnitStatus s={u.statut} /></td>
                <td className="text-right">{u.distance_km} km</td><td className={cx('text-right font-semibold', u.delai_min > m.delai_cible_min && 'text-red-700')}>~{u.delai_min} min</td>
                <td className="text-right">{can('fires.manage') && f.status !== 'eteint' && <Button size="sm" variant="secondary" onClick={() => setEngage(u)}>Engager</Button>}</td></tr>))}</tbody></table>)}
          <p className="mt-1 text-[10px] text-gray-500">Délais : vol d'oiseau × détour, vitesses moyennes, mobilisation incluse (estimation, pas de réseau routier).</p>
        </Card>
        <Card title="Points d'eau (≤ 15 km)">
          {!d.eau.length ? <p className="text-xs text-gray-500">Aucun point d'eau référencé.</p> : (
            <table className="w-full text-xs"><tbody>{d.eau.map((w: any, i: number) => (
              <tr key={i} className="border-t border-gray-100"><td className="py-1">{w.nom} <DemoTag show={w.is_demo} /></td><td className="text-gray-500">{w.type ?? ''}</td><td className="text-right">{w.capacite_m3 ? `${w.capacite_m3} m³` : '—'}</td><td className="text-right">{(w.distance_m / 1000).toFixed(1)} km</td></tr>))}</tbody></table>)}
        </Card>
        <Card title="Population et vérification">
          <h3 className="mb-1 text-xs font-semibold text-gray-700">Consignes liées à cet incendie</h3>
          {!d.consignes.length ? <p className="text-xs text-gray-500">Aucune consigne en cours. <Link className="text-forest-700 underline" to="/consignes">Préparer une consigne</Link> (double validation).</p> : (
            <ul className="space-y-0.5 text-xs">{d.consignes.map((c: any) => <li key={c.id}><span className="font-mono">{c.reference}</span> – {c.title} <span className="text-gray-500">({c.status === 'publiee' ? 'publiée' : 'en attente de validation'})</span></li>)}</ul>)}
          <div className="mb-1 mt-3 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-gray-700">Missions (vérification et suivi par drone)</h3>
            {can('missions.propose') && f.status !== 'eteint' && <Button size="sm" variant="secondary" onClick={() => setDroneOpen(true)}>🛩 Demander un suivi par drone</Button>}
          </div>
          {!d.missions.length ? <p className="text-xs text-gray-500">Aucune.</p> : (
            <table className="w-full text-xs"><tbody>{d.missions.map((x: any) => (
              <tr key={x.id} className="border-t border-gray-100 align-top">
                <td className="py-1">{x.kind === 'suivi_incendie' ? 'Suivi' : 'Vérification'} · {x.resource_type}{x.drone_code ? ` ${x.drone_code}` : ''}</td>
                <td><span className={cx('rounded px-1', MISSION_STATUS[x.status]?.[1])}>{MISSION_STATUS[x.status]?.[0] ?? x.status}</span>
                  {x.executor_status && <div className="text-[10px] text-gray-500">drone : {EXEC_LABEL[x.executor_status] ?? x.executor_status} ({ago(x.executor_updated_at)})</div>}</td>
                <td className="text-gray-500">{fmtDate(x.proposed_at)}</td>
                <td className="whitespace-nowrap text-right">
                  {x.status === 'proposee' && can('missions.validate') && <Button size="sm" variant="ghost" onClick={() => setValidate(x)}>Valider…</Button>}
                  {x.kind === 'suivi_incendie' && ['validee', 'en_cours'].includes(x.status) && can('missions.record_result') &&
                    <Button size="sm" variant="ghost" onClick={async () => { try { await api(`/missions/${x.id}/close`, { body: {} }); s.reload(); } catch (e) { setErr(e); } }}>Clore le suivi</Button>}
                </td>
              </tr>))}</tbody></table>)}
        </Card>
      </div>
      {droneOpen && <DroneFollowModal fire={f} onClose={() => setDroneOpen(false)} onDone={() => { setDroneOpen(false); s.reload(); }} />}
      {validate && <ValidateDroneModal mission={validate} onClose={() => setValidate(null)} onDone={() => { setValidate(null); s.reload(); }} />}
      {engage && <EngageModal fire={f} unit={engage} onClose={() => setEngage(null)} onDone={() => { setEngage(null); s.reload(); geo.reload(); onChange(); }} />}
    </div>
  );
}

function Row({ k, v, warn }: { k: string; v: React.ReactNode; warn?: boolean }) {
  return <div className="flex justify-between gap-2 border-b border-gray-50 py-0.5"><span className="text-gray-500">{k}</span><span className={cx('font-medium', warn && 'text-red-700')}>{v ?? '—'}</span></div>;
}

function EngageModal({ fire, unit, onClose, onDone }: { fire: any; unit: any; onClose: () => void; onDone: () => void }) {
  const [mission, setMission] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const submit = async () => {
    setErr(null);
    try { await api(`/suivi/fires/${fire.id}/engagements`, { body: { unit_id: unit.id, mission: mission || undefined } }); onDone(); } catch (e) { setErr(e); }
  };
  return (
    <Modal open title={`Engager ${unit.code} sur ${fire.code}`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <p>{unit.nom} – délai estimé ~{unit.delai_min} min ({unit.distance_km} km). Sa position sur la carte restera celle déclarée jusqu'à une mise à jour.</p>
        <Field label="Mission (facultatif)"><input className={inputCls} value={mission} onChange={(e) => setMission(e.target.value)} placeholder="Attaque du flanc est, protection du village…" /></Field>
        <ErrorMsg error={err} />
        <div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>Annuler</Button><Button onClick={submit}>Engager</Button></div>
      </div>
    </Modal>
  );
}

const MISSION_STATUS: Record<string, [string, string]> = {
  proposee: ['Proposée', 'bg-amber-100 text-amber-800'], validee: ['Validée – ordre transmis', 'bg-blue-100 text-blue-800'], en_cours: ['En cours', 'bg-green-100 text-green-800'],
  terminee: ['Terminée', 'bg-gray-100 text-gray-600'], annulee: ['Annulée', 'bg-gray-100 text-gray-500'], rejetee: ['Rejetée', 'bg-red-100 text-red-700'],
};
const EXEC_LABEL: Record<string, string> = { recue: 'ordre reçu', en_route: 'en route', sur_zone: 'sur zone', retour: 'retour', terminee_drone: 'rentré', refusee: 'refusé par le poste' };

function DroneFollowModal({ fire, onClose, onDone }: { fire: any; onClose: () => void; onDone: () => void }) {
  const [p, setP] = useState({ duree_min: 30, rayon_m: 600, altitude_m: 100, intervalle_photo_s: 60 });
  const c = useData(() => api(`/suivi/fires/${fire.id}/drone-candidates`, { params: { duree_min: p.duree_min } }), [p.duree_min]);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const propose = async (droneId: string) => {
    setErr(null);
    try { const r = await api(`/suivi/fires/${fire.id}/drone-mission`, { body: { drone_id: droneId, ...p } }); setMsg(r.message); setTimeout(onDone, 1200); } catch (e) { setErr(e); }
  };
  const set = (k: keyof typeof p) => (e: any) => setP({ ...p, [k]: Number(e.target.value) });
  return (
    <Modal open title={`Suivi de ${fire.code} par drone`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <p className="text-xs text-gray-600">Le drone orbite autour du dernier périmètre observé et photographie à intervalle régulier. La mission est <b>proposée</b> : elle doit être validée (autorisations, météo, déconfliction) avant que l'ordre soit transmis au poste de pilotage ou au simulateur du territoire.</p>
        <div className="grid grid-cols-4 gap-2">
          <Field label="Durée (min)"><input type="number" className={inputCls} value={p.duree_min} onChange={set('duree_min')} /></Field>
          <Field label="Rayon d'orbite (m)"><input type="number" className={inputCls} value={p.rayon_m} onChange={set('rayon_m')} /></Field>
          <Field label="Altitude (m)" hint="≤ 120 m"><input type="number" max={120} className={inputCls} value={p.altitude_m} onChange={set('altitude_m')} /></Field>
          <Field label="Photo toutes les (s)"><input type="number" className={inputCls} value={p.intervalle_photo_s} onChange={set('intervalle_photo_s')} /></Field>
        </div>
        <ErrorMsg error={err ?? c.error} />
        {msg && <div className="rounded bg-green-50 px-2 py-1 text-green-800">{msg}</div>}
        {!c.data?.candidats?.length ? <Empty>{c.loading ? 'Recherche des drones…' : 'Aucun drone disponible dans votre territoire à portée de cet incendie.'}</Empty> : (
          <table className="w-full text-xs"><tbody>{c.data.candidats.map((d: any) => (
            <tr key={d.resourceId} className="border-t border-gray-100 align-top">
              <td className="py-1.5"><div className="font-mono font-semibold">{d.code}</div><div className="text-gray-500">{d.name}</div></td>
              <td>{d.distanceKm} km · ~{d.eta_min} min</td>
              <td className={d.feasible ? 'text-green-700' : 'text-red-700'}>{d.feasible ? 'Adapté' : 'Non adapté'}<div className="text-[10px] text-gray-500">{[...d.reasons, ...d.warnings].join(' · ')}</div></td>
              <td className="text-right">{d.feasible && <Button size="sm" onClick={() => propose(d.resourceId)}>Proposer</Button>}</td>
            </tr>))}</tbody></table>)}
      </div>
    </Modal>
  );
}

function ValidateDroneModal({ mission, onClose, onDone }: { mission: any; onClose: () => void; onDone: () => void }) {
  const [c, setC] = useState({ authorisations: false, meteo: false, deconfliction: false });
  const [err, setErr] = useState<unknown>(null);
  const decide = async (decision: 'validee' | 'rejetee') => {
    setErr(null);
    try { await api(`/missions/${mission.id}/validate`, { body: { decision, confirmations: mission.resource_type === 'drone' ? c : undefined } }); onDone(); } catch (e) { setErr(e); }
  };
  return (
    <Modal open title="Validation de la mission drone" onClose={onClose}>
      <div className="space-y-2 text-sm">
        <p>{mission.kind === 'suivi_incendie' ? 'Suivi d\'incendie' : 'Vérification'} par {mission.drone_code ?? mission.resource_id}. La validation transmet l'ordre au poste de pilotage / simulateur du territoire ; pour un drone réel, le décollage reste décidé par le télépilote.</p>
        {mission.resource_type === 'drone' && ([['authorisations', 'Autorisations réglementaires vérifiées (espace aérien)'], ['meteo', 'Conditions météo compatibles (vent, visibilité)'], ['deconfliction', 'Déconfliction avec les moyens aériens de lutte assurée']] as const).map(([k, l]) => (
          <label key={k} className="flex items-center gap-2"><input type="checkbox" checked={c[k]} onChange={(e) => setC({ ...c, [k]: e.target.checked })} />{l}</label>))}
        <ErrorMsg error={err} />
        <div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => decide('rejetee')}>Rejeter</Button>
          <Button disabled={mission.resource_type === 'drone' && !(c.authorisations && c.meteo && c.deconfliction)} onClick={() => decide('validee')}>Valider</Button></div>
      </div>
    </Modal>
  );
}
