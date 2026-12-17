/**
 * Volet PRÉVENTION : carte de risque du jour, zones prioritaires (risque × enjeux × surveillance × délai d'intervention),
 * synthèse par wilaya, prépositionnement des moyens de lutte et de vérification (proposition → validation), registre des moyens.
 */
import { useMemo, useRef, useState } from 'react';
import { Fill, Stroke, Style, Circle as CircleStyle, RegularShape, Text } from 'ol/style';
import { RISK_CLASS_COLORS, RISK_CLASS_LABELS } from '@fdz/shared';
import { api } from '../services/api';
import { useAuth, useTerritoryFilter } from '../services/auth';
import MapView, { type MapHandle } from '../maps/MapView';
import { Button, Card, cx, DemoTag, Empty, ErrorMsg, Field, dateLocale, fmtDate, inputCls, Modal, useData } from '../components/ui';
import UnitsPanel from './prevention/UnitsPanel';

type Tab = 'carte' | 'wilayas' | 'deploiement' | 'moyens';
const PLAN_STATUS: Record<string, [string, string]> = {
  proposition: ['Proposition (à valider)', 'bg-amber-100 text-amber-800'], actif: ['En vigueur', 'bg-green-100 text-green-800'],
  clos: ['Clos', 'bg-gray-100 text-gray-600'], rejete: ['Rejeté', 'bg-red-100 text-red-700'],
};

export default function PreventionPage() {
  const { territory } = useAuth();
  const inTerritory = useTerritoryFilter();
  const [tab, setTab] = useState<Tab>('carte');
  const [q, setQ] = useState({ kind: 'auto', min_class: '3', wilaya: '', foret: 'oui' });
  const wilayas = useData(() => api<any[]>('/public/wilayas'), []);
  const ov = useData(() => api('/prevention/overview', { params: q }), [JSON.stringify(q)]);
  const set = (k: string) => (e: any) => setQ((x) => ({ ...x, [k]: e.target.value }));
  const c = ov.data?.carte;
  return (
    <div className="space-y-3 p-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Prévention et aide à la décision</h1>
          <p className="text-xs text-gray-500">Où le risque est le plus fort, ce qui y est exposé, ce qui y est surveillé, et en combien de temps les moyens peuvent y arriver.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2 text-xs">
          <label className="space-y-0.5"><span className="block text-gray-500">Carte</span>
            <select className={inputCls + ' !w-auto'} value={q.kind} onChange={set('kind')}>
              <option value="auto">Automatique (risque du jour, sinon danger)</option><option value="risque">Risque (danger × susceptibilité)</option><option value="danger">Danger météorologique (FWI)</option>
            </select></label>
          <label className="space-y-0.5"><span className="block text-gray-500">Classe minimale</span>
            <select className={inputCls + ' !w-auto'} value={q.min_class} onChange={set('min_class')}>
              {[2, 3, 4].map((i) => <option key={i} value={i}>{RISK_CLASS_LABELS[i]} et plus</option>)}
            </select></label>
          <label className="space-y-0.5"><span className="block text-gray-500">Wilaya</span>
            <select className={inputCls + ' !w-auto'} value={q.wilaya} onChange={set('wilaya')}>
              <option value="">{territory?.wilayas ? 'Tout mon territoire' : 'National'}</option>{inTerritory(wilayas.data).map((w: any) => <option key={w.code} value={w.code}>{w.code} – {w.nom_fr}</option>)}
            </select></label>
          <label className="flex items-center gap-1.5 pb-1.5"><input type="checkbox" checked={q.foret === 'oui'} onChange={(e) => setQ((x) => ({ ...x, foret: e.target.checked ? 'oui' : 'non' }))} />Massifs forestiers uniquement</label>
        </div>
      </div>

      {c && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-gray-200 bg-white px-3 py-2 text-xs">
          <span><b>{c.label}</b> du {c.date} <DemoTag show={c.demo} /></span>
          <span className="text-gray-500">Choix : {c.raison}</span>
          <span className="text-gray-500">Classes non calibrées en probabilités</span>
        </div>
      )}
      {ov.data && !c && <Card><Empty>{ov.data.message}</Empty></Card>}
      <ErrorMsg error={ov.error} />

      <div className="flex flex-wrap gap-1 border-b border-gray-200">
        {([['carte', 'Carte de risque et zones prioritaires'], ['wilayas', 'Synthèse par wilaya'], ['deploiement', 'Prépositionnement des moyens'], ['moyens', 'Registre des moyens de lutte']] as [Tab, string][]).map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-forest-700 font-semibold text-forest-800' : 'border-transparent text-gray-600 hover:text-gray-900')}>{l}</button>
        ))}
      </div>

      {tab === 'carte' && c && <RiskTab q={q} ov={ov.data} loading={ov.loading} />}
      {tab === 'wilayas' && <WilayasTab kind={q.kind} />}
      {tab === 'deploiement' && <DeploymentTab q={q} />}
      {tab === 'moyens' && <UnitsPanel />}
    </div>
  );
}

// ---------------------------------------------------------------- Carte et zones prioritaires
function scoreColor(score: number, max: number) {
  const t = Math.min(1, score / (max || 1));
  // séquentiel orange → rouge foncé
  const a = [253, 174, 97], b = [165, 0, 38];
  const c = a.map((v, i) => Math.round(v + (b[i] - v) * t));
  return `rgba(${c[0]},${c[1]},${c[2]},0.75)`;
}

function Kpi({ label, value, hint, tone }: { label: string; value: React.ReactNode; hint?: string; tone?: 'bad' | 'ok' }) {
  return (
    <div className="rounded-md border border-gray-200 bg-white px-3 py-2" title={hint}>
      <div className="text-[11px] text-gray-500">{label}</div>
      <div className={cx('text-xl font-semibold', tone === 'bad' && 'text-red-700', tone === 'ok' && 'text-green-700')}>{value}</div>
    </div>
  );
}

function RiskTab({ q, ov, loading }: { q: any; ov: any; loading: boolean }) {
  const mapRef = useRef<MapHandle>(null);
  const cells = useData(() => api('/prevention/cells', { params: q }), [JSON.stringify(q)]);
  const [sel, setSel] = useState<Record<string, any> | null>(null);
  const s = ov.synthese;
  const maxScore = Math.max(1, ...(cells.data?.features ?? []).map((f: any) => f.properties.score));
  const overlays = useMemo(() => cells.data ? [{
    id: 'priorites', label: 'Cellule prioritaire', geojson: cells.data, zIndex: 30,
    style: (f: any) => new Style({
      fill: new Fill({ color: scoreColor(f.get('score'), maxScore) }),
      stroke: new Stroke({ color: f.get('surveille') ? '#7f1d1d' : '#111827', width: f.get('surveille') ? 0.6 : 1.6, lineDash: f.get('surveille') ? undefined : [4, 3] }),
    }),
  }] : [], [cells.data]);
  const raster = ov.carte.kind === 'risque' ? 'risk' : 'danger';
  const visible = useMemo(() => new Set([raster, 'forests', 'lookout_coverage', 'units', 'water', 'sensitive', 'wilayas']), [raster]);
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-8">
        <Kpi label="Cellules prioritaires" value={s.cellules} hint="Cellules de ~5 km de côté au-dessus du seuil" />
        <Kpi label="Surface approx." value={`${s.surface_km2_approx.toLocaleString(dateLocale())} km²`} />
        <Kpi label={`dont ${RISK_CLASS_LABELS[4]}`} value={s.tres_eleve} tone={s.tres_eleve ? 'bad' : undefined} />
        <Kpi label="Surveillées (vigie / caméra)" value={`${s.surveillees_pct} %`} tone={s.surveillees_pct < 50 ? 'bad' : 'ok'} hint="Dans le champ de vision d'une vigie opérationnelle ou le secteur théorique d'une caméra" />
        <Kpi label={`Atteintes en ≤ ${ov.seuil.delai_cible_min} min`} value={`${s.delai_respecte_pct} %`} tone={s.delai_respecte_pct < 50 ? 'bad' : 'ok'} hint="Moyen de lutte disponible le plus rapide (estimation)" />
        <Kpi label="Point d'eau à ≤ 5 km" value={`${s.eau_a_moins_5km_pct} %`} />
        <Kpi label={`Enjeux à ≤ ${ov.seuil.rayon_enjeux_km} km`} value={s.enjeux_exposes} />
        <Kpi label="Dans un massif référencé" value={`${s.en_foret_pct} %`} />
      </div>
      <div className="grid gap-3 xl:grid-cols-5">
        <Card title="Carte" className="xl:col-span-3">
          <div className="relative h-[560px] overflow-hidden rounded">
            <MapView ref={mapRef} visible={visible} overlays={overlays} onSelect={(x) => setSel(x?.layer.id === 'priorites' ? x.props : x ? { ...x.props, _couche: x.layer.label } : null)} />
            {sel && (
              <div className="absolute right-2 top-2 z-10 w-72 rounded-md border bg-white p-2 text-xs shadow">
                <div className="mb-1 flex justify-between font-semibold"><span>{sel._couche ?? 'Cellule prioritaire'}</span><button onClick={() => setSel(null)}>✕</button></div>
                <dl className="space-y-0.5">{Object.entries(sel).filter(([k, v]) => !k.startsWith('_') && v !== null && typeof v !== 'object' && !['surveille', 'delai_depasse', 'classe_idx', 'id', 'is_demo'].includes(k)).map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-2 border-b border-gray-50"><dt className="text-gray-500">{k.replace(/_/g, ' ')}</dt><dd className="text-right font-medium">{String(v)}</dd></div>))}</dl>
              </div>)}
            {(loading || cells.loading) && <div className="absolute left-2 top-2 rounded bg-white/90 px-2 py-1 text-xs">Calcul…</div>}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-gray-600">
            <span className="flex items-center gap-1"><span className="h-3 w-6" style={{ background: 'linear-gradient(90deg, rgba(253,174,97,.75), rgba(165,0,38,.75))' }} />Indice de priorisation (faible → fort)</span>
            <span className="flex items-center gap-1"><span className="h-3 w-4 border-2 border-dashed border-gray-900" />Non surveillée</span>
            {RISK_CLASS_COLORS.map((col, i) => <span key={i} className="flex items-center gap-1"><span className="h-3 w-3" style={{ background: col }} />{RISK_CLASS_LABELS[i]}</span>)}
          </div>
        </Card>
        <Card title="Communes prioritaires" className="xl:col-span-2">
          {!ov.communes.length ? <Empty>Aucune cellule au-dessus du seuil.</Empty> : (
            <div className="max-h-[560px] overflow-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-gray-50 text-left text-gray-500"><tr>
                  <th className="px-1.5 py-1">Commune</th><th className="px-1.5 text-right" title="Somme des indices">Indice</th><th className="px-1.5">Classe max</th>
                  <th className="px-1.5 text-right" title="Enjeux recensés à moins de quelques km">Enjeux</th><th className="px-1.5 text-right" title="Cellules sans vigie ni caméra">Non surv.</th><th className="px-1.5 text-right" title="Délai d'intervention estimé le plus long">Délai max</th>
                </tr></thead>
                <tbody>{ov.communes.map((z: any, i: number) => (
                  <tr key={i} className="cursor-pointer border-t border-gray-100 hover:bg-forest-50" onClick={() => mapRef.current?.zoomTo(z.lon, z.lat, 11)}>
                    <td className="px-1.5 py-1"><div className="font-medium">{z.commune}</div><div className="text-gray-400">{z.wilaya}{z.massifs.length ? ` · ${z.massifs.join(', ')}` : ''}</div></td>
                    <td className="px-1.5 text-right font-semibold">{z.score}</td>
                    <td className="px-1.5"><span className="rounded px-1" style={{ background: RISK_CLASS_COLORS[RISK_CLASS_LABELS.indexOf(z.classe_max)] }}>{z.classe_max}</span></td>
                    <td className="px-1.5 text-right">{z.enjeux}</td>
                    <td className={cx('px-1.5 text-right', z.non_surveillees && 'font-semibold text-red-700')}>{z.non_surveillees}/{z.cellules}</td>
                    <td className={cx('px-1.5 text-right', (z.delai_max_min ?? 999) > ov.seuil.delai_cible_min && 'font-semibold text-red-700')}>{z.delai_max_min === null ? '—' : `${z.delai_max_min} min`}</td>
                  </tr>))}
                </tbody>
              </table>
            </div>)}
        </Card>
      </div>
      <details className="rounded-md border border-gray-200 bg-white p-3 text-xs text-gray-600">
        <summary className="cursor-pointer font-medium text-gray-800">Méthode et limites</summary>
        <p className="mt-2">{ov.methode}</p>
        {ov.pente && <p className={cx('mt-1', /non disponible/.test(ov.pente) && 'text-amber-700')}>Pente : {ov.pente}.</p>}
        <p className="mt-1">Pondérations en vigueur : {JSON.stringify(ov.ponderations)}</p>
        <ul className="mt-1 list-disc pl-5">
          <li>Délais : distance à vol d'oiseau × facteur de détour, vitesse moyenne par type de moyen, temps de mobilisation. Aucun réseau routier de référence n'est utilisé.</li>
          <li>Surveillance : champ de vision calculé sur MNT quand il existe, sinon rayon théorique ; caméras : secteur théorique (sans relief).</li>
          <li>« Massifs forestiers uniquement » : cellules touchant un contour de massif référencé (à remplacer par l'IFN complet pour une couverture réelle).</li>
        </ul>
      </details>
    </div>
  );
}

// ---------------------------------------------------------------- Synthèse par wilaya
function WilayasTab({ kind }: { kind: string }) {
  const z = useData(() => api('/prevention/wilayas', { params: { kind } }), [kind]);
  return (
    <Card title={z.data?.carte ? `${z.data.carte.label} du ${z.data.carte.date} – par wilaya` : 'Par wilaya'}>
      <ErrorMsg error={z.error} />
      {z.data?.approximation && <p className="mb-2 text-xs text-amber-700">{z.data.approximation}</p>}
      {!z.data?.zones?.length ? <Empty>{z.loading ? 'Calcul…' : 'Aucune donnée'}</Empty> : (
        <div className="max-h-[65vh] overflow-auto">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-gray-50 text-left text-gray-500"><tr><th className="px-2 py-1">Wilaya</th><th className="px-2">Classe moyenne</th><th className="px-2 text-right">Moyenne</th><th className="px-2 text-right">Maximum</th><th className="px-2">Part en « Élevé » ou plus</th></tr></thead>
            <tbody>{z.data.zones.map((w: any) => (
              <tr key={w.id} className="border-t border-gray-100">
                <td className="px-2 py-1">{w.id} – {w.nom}</td>
                <td className="px-2"><span className="rounded px-1" style={{ background: RISK_CLASS_COLORS[RISK_CLASS_LABELS.indexOf(w.classe_moyenne)] }}>{w.classe_moyenne}</span></td>
                <td className="px-2 text-right">{w.moyenne}</td><td className="px-2 text-right">{w.maximum}</td>
                <td className="px-2"><div className="flex items-center gap-2"><div className="h-2 w-32 rounded bg-gray-100"><div className="h-2 rounded bg-red-600" style={{ width: `${w.part_eleve_ou_plus_pct}%` }} /></div>{w.part_eleve_ou_plus_pct} %</div></td>
              </tr>))}</tbody>
          </table>
        </div>)}
    </Card>
  );
}

// ---------------------------------------------------------------- Prépositionnement
function DeploymentTab({ q }: { q: any }) {
  const { can } = useAuth();
  const plans = useData(() => api<any[]>('/prevention/plans'), []);
  const [selId, setSelId] = useState<string | null>(null);
  const [p, setP] = useState({ delai_cible_min: '', deplacement_max_km: '', verification: true });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const current = selId ?? plans.data?.find((x) => x.status === 'actif')?.id ?? plans.data?.[0]?.id ?? null;
  const propose = async () => {
    setBusy(true); setErr(null);
    try {
      const body: any = { kind: q.kind, min_class: Number(q.min_class), foret: q.foret, verification: p.verification };
      if (q.wilaya) body.wilaya = Number(q.wilaya);
      if (p.delai_cible_min) body.delai_cible_min = Number(p.delai_cible_min);
      if (p.deplacement_max_km) body.deplacement_max_km = Number(p.deplacement_max_km);
      const r = await api('/prevention/plans', { body });
      plans.reload(); setSelId(r.id);
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <div className="grid gap-3 xl:grid-cols-4">
      <div className="space-y-3">
        {can('deployment.propose') && (
          <Card title="Nouvelle proposition">
            <div className="space-y-2 text-xs">
              <p className="text-gray-500">Utilise les filtres en haut de page (carte, classe, wilaya, massifs).</p>
              <Field label="Délai d'intervention cible (min)" hint="Vide = paramètre national"><input type="number" className={inputCls} value={p.delai_cible_min} onChange={(e) => setP({ ...p, delai_cible_min: e.target.value })} placeholder="20" /></Field>
              <Field label="Déplacement maximal depuis la base (km)"><input type="number" className={inputCls} value={p.deplacement_max_km} onChange={(e) => setP({ ...p, deplacement_max_km: e.target.value })} placeholder="60" /></Field>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={p.verification} onChange={(e) => setP({ ...p, verification: e.target.checked })} />Proposer aussi des patrouilles (drones, équipes) sur les zones non surveillées</label>
              <Button className="w-full" disabled={busy} onClick={propose}>{busy ? 'Calcul…' : 'Calculer une proposition'}</Button>
              <ErrorMsg error={err} />
            </div>
          </Card>)}
        <Card title="Plans">
          {!plans.data?.length ? <Empty>Aucun plan.</Empty> : (
            <ul className="space-y-1 text-xs">{plans.data.map((x) => (
              <li key={x.id}><button onClick={() => setSelId(x.id)} className={cx('w-full rounded border px-2 py-1.5 text-left', current === x.id ? 'border-forest-600 bg-forest-50' : 'border-gray-200 hover:bg-gray-50')}>
                <div className="flex items-center justify-between"><span className="font-mono font-semibold">{x.reference}</span><span className={cx('rounded px-1.5', PLAN_STATUS[x.status][1])}>{PLAN_STATUS[x.status][0]}</span></div>
                <div className="text-gray-500">{fmtDate(x.proposed_at)} · {x.wilaya ?? 'national'} · {x.deplacements} déplacement(s) · couverture {x.summary.couverture_avant_pct} → {x.summary.couverture_apres_pct} % <DemoTag show={x.is_demo} /></div>
              </button></li>))}
            </ul>)}
        </Card>
      </div>
      <div className="xl:col-span-3">{current ? <PlanDetail id={current} onChange={() => plans.reload()} /> : <Card><Empty>Calculez une proposition pour commencer.</Empty></Card>}</div>
    </div>
  );
}

const ARROW = new Stroke({ color: '#1d4ed8', width: 2, lineDash: [6, 4] });
function PlanDetail({ id, onChange }: { id: string; onChange: () => void }) {
  const { can } = useAuth();
  const plan = useData(() => api(`/prevention/plans/${id}`), [id]);
  const [decision, setDecision] = useState<null | 'validate' | 'reject' | 'close'>(null);
  const [comment, setComment] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const d = plan.data;
  const overlays = useMemo(() => {
    if (!d) return [];
    const feats: any[] = [];
    for (const i of d.items) {
      if (i.zone && (i.action !== 'maintenir_base' || i.role === 'lutte')) feats.push({ type: 'Feature', geometry: i.zone, properties: { k: 'zone', role: i.role, moyen: i.resource_code, action: i.action } });
      if (i.action !== 'maintenir_base' && i.distance_km > 0.05) feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[i.from_lon, i.from_lat], [i.lon, i.lat]] }, properties: { k: 'trajet', moyen: i.resource_code } });
      feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [i.lon, i.lat] }, properties: { k: 'cible', role: i.role, moyen: i.resource_code, action: i.action, libelle: i.resource_label,
        cellules_couvertes: i.details.cellules_couvertes, poids_couvert: i.details.poids_couvert, communes: i.details.communes?.join(', ') } });
    }
    return [{ id: 'plan', label: 'Élément du plan', fit: true, geojson: { type: 'FeatureCollection', features: feats }, style: (f: any) => {
      const k = f.get('k'), verif = f.get('role') === 'verification';
      if (k === 'zone') return new Style({ stroke: new Stroke({ color: verif ? '#0e7490' : '#1d4ed8', width: 1.2, lineDash: verif ? [6, 4] : undefined }), fill: new Fill({ color: verif ? 'rgba(14,116,144,0.07)' : 'rgba(29,78,216,0.08)' }) });
      if (k === 'trajet') return new Style({ stroke: ARROW });
      return new Style({
        image: verif ? new CircleStyle({ radius: 7, fill: new Fill({ color: '#0e7490' }), stroke: new Stroke({ color: '#fff', width: 1.5 }) })
          : new RegularShape({ points: 4, radius: 9, angle: Math.PI / 4, fill: new Fill({ color: f.get('action') === 'prepositionner' ? '#1d4ed8' : '#15803d' }), stroke: new Stroke({ color: '#fff', width: 1.5 }) }),
        text: new Text({ text: f.get('moyen'), offsetY: -14, font: '10px sans-serif', fill: new Fill({ color: '#111827' }), stroke: new Stroke({ color: '#fff', width: 3 }) }),
      });
    } }];
  }, [d]);
  const visible = useMemo(() => new Set(['forests', 'lookout_coverage', 'water', 'wilayas']), []);
  if (!d) return <Card><ErrorMsg error={plan.error} />{plan.loading && <Empty>Chargement…</Empty>}</Card>;
  const s = d.summary;
  const act = async () => {
    setErr(null); setMsg(null);
    try {
      const r = await api(`/prevention/plans/${id}/${decision}`, { body: { comment: comment || undefined } });
      setMsg(r.message ?? 'Enregistré'); setDecision(null); setComment(''); plan.reload(); onChange();
    } catch (e) { setErr(e); }
  };
  const lutte = d.items.filter((i: any) => i.role === 'lutte'), verif = d.items.filter((i: any) => i.role === 'verification');
  return (
    <div className="space-y-3">
      <Card title={<>{d.reference} <span className={cx('ml-2 rounded px-1.5 text-xs', PLAN_STATUS[d.status][1])}>{PLAN_STATUS[d.status][0]}</span> <DemoTag show={d.is_demo} /></>}
        actions={<>
          {d.status === 'proposition' && can('deployment.validate') && <><Button size="sm" onClick={() => setDecision('validate')}>Valider et appliquer</Button><Button size="sm" variant="secondary" onClick={() => setDecision('reject')}>Rejeter</Button></>}
          {d.status === 'actif' && can('deployment.validate') && <Button size="sm" variant="secondary" onClick={() => setDecision('close')}>Clore (retour aux bases)</Button>}
        </>}>
        <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
          <Kpi label={`Couverture ≤ ${s.delai_cible_min} min – avant`} value={`${s.couverture_avant_pct} %`} hint="Part de l'indice de priorisation atteignable dans le délai cible, moyens à leur position actuelle" />
          <Kpi label="après le plan" value={`${s.couverture_apres_pct} %`} tone={s.couverture_apres_pct > s.couverture_avant_pct ? 'ok' : undefined} />
          <Kpi label="Moyens déplacés" value={`${s.moyens_prepositionnes} / ${s.moyens_consideres}`} />
          <Kpi label="Cellules prioritaires" value={s.cellules} />
          <Kpi label="Patrouilles proposées" value={s.verification ? s.verification.drones_proposes + s.verification.patrouilles_proposees : '—'} hint={s.verification ? `${s.verification.cellules_non_surveillees} cellule(s) non surveillée(s)` : ''} />
        </div>
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-[11px] text-gray-600">{s.avertissements.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>
        <div className="mt-1 text-[11px] text-gray-500">Proposé par {d.proposed_by_name ?? '—'} le {fmtDate(d.proposed_at)}{d.decided_at && <> · décision de {d.decided_by_name} le {fmtDate(d.decided_at)}{d.decision_comment && <> : « {d.decision_comment} »</>}</>}</div>
        {msg && <div className="mt-2 rounded bg-green-50 px-2 py-1 text-xs text-green-800">{msg}</div>}
      </Card>
      <div className="grid gap-3">
        <Card title="Carte du plan"><div className="h-[460px] overflow-hidden rounded"><MapView visible={visible} overlays={overlays} /></div>
          <div className="mt-1 flex flex-wrap gap-3 text-[11px] text-gray-600">
            <span>◆ bleu : position de prépositionnement</span><span>◆ vert : reste à sa base</span><span>— — trajet base → position</span><span>● zone de patrouille proposée</span>
          </div></Card>
        <Card title="Moyens de lutte">
          <ItemsTable items={lutte} />
          {verif.length > 0 && <><h3 className="mb-1 mt-4 text-xs font-semibold text-gray-700">Vérification : patrouilles préventives proposées</h3><ItemsTable items={verif} /></>}
        </Card>
      </div>
      <Modal open={!!decision} title={decision === 'validate' ? 'Valider et appliquer le plan' : decision === 'reject' ? 'Rejeter la proposition' : 'Clore le plan'} onClose={() => setDecision(null)}>
        <div className="space-y-3 text-sm">
          {decision === 'validate' && <p>Les moyens marqués « prépositionner » passeront au statut <b>prépositionné</b> à la position indiquée. Un plan déjà en vigueur sur le même périmètre sera clos et ses moyens remis à leur base. Aucun vol de drone n'est déclenché.</p>}
          {decision === 'close' && <p>Les moyens prépositionnés par ce plan retourneront au statut « disponible » à leur base.</p>}
          <Field label={decision === 'reject' ? 'Motif (obligatoire)' : 'Commentaire (facultatif)'}><textarea className={inputCls} rows={3} value={comment} onChange={(e) => setComment(e.target.value)} /></Field>
          <ErrorMsg error={err} />
          <div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setDecision(null)}>Annuler</Button><Button variant={decision === 'reject' ? 'danger' : 'primary'} onClick={act}>Confirmer</Button></div>
        </div>
      </Modal>
    </div>
  );
}

const ACTION: Record<string, string> = { prepositionner: 'Prépositionner', maintenir_base: 'Reste à sa base', patrouille: 'Patrouille' };
function ItemsTable({ items }: { items: any[] }) {
  if (!items.length) return <Empty>Aucun.</Empty>;
  return (
    <div className="max-h-[420px] overflow-auto">
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-gray-50 text-left text-gray-500"><tr><th className="px-1.5 py-1">Moyen</th><th className="px-1.5">Action</th><th className="px-1.5 text-right">Distance</th><th className="px-1.5 text-right" title="Cellules prioritaires nouvellement couvertes">Cellules</th><th className="px-1.5 text-right">Enjeux</th><th className="px-1.5">Communes</th></tr></thead>
        <tbody>{items.map((i) => (
          <tr key={i.id} className="border-t border-gray-100 align-top">
            <td className="px-1.5 py-1"><span className="font-mono font-semibold">{i.resource_code}</span> <span className="text-gray-600">{i.resource_label}</span><div className="text-[10px] text-gray-500">{i.details.type_label}</div></td>
            <td className="px-1.5"><div className={cx(i.action === 'prepositionner' && 'font-semibold text-blue-800')}>{ACTION[i.action]}</div>{i.details.note && <div className="text-[10px] text-gray-500">{i.details.note}</div>}</td>
            <td className="px-1.5 text-right">{i.distance_km ? `${i.distance_km} km` : '—'}{i.details.duree_trajet_min ? <div className="text-gray-500">~{i.details.duree_trajet_min} min</div> : null}</td>
            <td className="px-1.5 text-right">{i.details.cellules_couvertes}</td><td className="px-1.5 text-right">{i.details.enjeux}</td>
            <td className="px-1.5 text-gray-600">{i.details.communes?.join(', ') || '—'}</td>
          </tr>))}</tbody>
      </table>
    </div>
  );
}
