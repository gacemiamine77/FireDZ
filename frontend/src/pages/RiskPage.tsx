import { useState } from 'react';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { RISK_CLASS_COLORS, RISK_CLASS_LABELS, classIndex } from '@fdz/shared';
import { api } from '../services/api';
import { useAuth } from '../services/auth';
import { useRealtime } from '../services/realtime';
import { Button, Card, cx, DemoTag, Empty, ErrorMsg, fmtDate, inputCls, useData } from '../components/ui';

const ALGO_LABEL: Record<string, string> = { logreg: 'Régression logistique (référence)', random_forest: 'Random Forest', xgboost: 'XGBoost', lightgbm: 'LightGBM' };
const KIND_LABEL: Record<string, string> = { danger: 'Danger météorologique', susceptibilite: 'Susceptibilité', risque: 'Risque' };
const fmt = (v: any, d = 3) => (v === null || v === undefined ? '—' : typeof v === 'number' ? v.toFixed(d) : String(v));

export default function RiskPage() {
  const { can } = useAuth();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState('');
  const fwi = useData(() => api('/risk/fwi'), []);
  const models = useData(() => api('/risk/models'), []);
  const maps = useData(() => api('/risk/maps'), []);
  const sim = useData(() => api('/simulations/models'), []);
  const validation = useData(() => api('/simulations/validation'), []);
  const [selModel, setSelModel] = useState<number | null>(null);
  useRealtime('layers:refresh', () => { maps.reload(); fwi.reload(); });

  const run = async (key: string, fn: () => Promise<any>, ok: (r: any) => string) => {
    setBusy(key); setErr(null); setMsg('');
    try { const r = await fn(); setMsg(ok(r)); maps.reload(); models.reload(); fwi.reload(); validation.reload(); } catch (e) { setErr(e); } finally { setBusy(null); }
  };
  // Dernière session d'apprentissage (même transaction = même horodatage), plus le modèle actif s'il est plus ancien
  const lastBatch = models.data?.[0]?.trained_at;
  const latestSusModels = (models.data ?? []).filter((m: any) => m.trained_at === lastBatch || m.active);
  const active = (models.data ?? []).find((m: any) => m.active);
  const shown = (models.data ?? []).find((m: any) => m.id === selModel) ?? active;

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold">Danger, susceptibilité et risque d'incendie</h1>
        {can('risk.manage') && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => run('fwi', () => api('/risk/fwi/compute', { body: { days: 7 } }), (r) => `FWI calculé pour ${r.length} jour(s) ; aujourd'hui : ${r[r.length - 1].calculees} station(s)${r[r.length - 1].sans_observation.length ? `, ${r[r.length - 1].sans_observation.length} sans observation de midi (voir le diagnostic ci-dessous)` : ''}`)}>{busy === 'fwi' ? 'Calcul…' : '1. Calculer le FWI (7 j)'}</Button>
            <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => run('danger', () => api('/risk/danger/generate', { body: {} }), (r) => `Carte de danger n°${r.id} produite`)}>{busy === 'danger' ? 'Calcul…' : '2. Carte de danger'}</Button>
            <Button size="sm" variant="secondary" disabled={!!busy || !sim.data?.available} title={!sim.data?.available ? 'Moteur scientifique arrêté' : ''}
              onClick={() => run('train', () => api('/risk/susceptibility/train', { body: {} }), (r) => `4 algorithmes entraînés ; retenu : ${ALGO_LABEL[r.best]} (carte n°${r.mapId})`)}>{busy === 'train' ? 'Apprentissage…' : '3. Entraîner la susceptibilité'}</Button>
            <Button size="sm" disabled={!!busy} onClick={() => run('risk', () => api('/risk/risk/generate', { body: {} }), (r) => `Carte de risque n°${r.id} produite`)}>{busy === 'risk' ? 'Calcul…' : '4. Carte de risque'}</Button>
          </div>
        )}
      </div>
      <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
        <b>Distinctions :</b> <b>Danger</b> : dépend de la météo du jour (FWI). <b>Susceptibilité</b> : propension spatiale à l'éclosion, apprise sur l'historique.
        {' '}<b>Risque</b> : combine susceptibilité, danger et enjeux exposés. <b>Comportement</b> : potentiel du feu, relève des simulations de propagation.
        {' '}Aucune de ces classes n'est une probabilité calibrée.
      </div>
      <ErrorMsg error={err} />{msg && <div className="rounded bg-emerald-50 p-2 text-sm text-emerald-800">{msg}</div>}
      {!sim.data?.available && <div className="rounded bg-gray-100 p-2 text-xs text-gray-700">Moteur scientifique Python indisponible : apprentissage et simulations désactivés (les cartes de danger restent calculables). Démarrer avec <code>npm run science</code>.</div>}

      <FwiDiagnostic refresh={msg} />

      <div className="grid gap-4 xl:grid-cols-2">
        <Card title={`Indice forêt-météo par station – ${fwi.data?.day ? String(fwi.data.day).slice(0, 10) : '—'}`}>
          {!fwi.data?.stations?.length ? <Empty>Aucun FWI calculé</Empty> : (
            <div className="max-h-80 overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-white"><tr className="border-b text-gray-500">{['Station', 'T', 'HR', 'Vent', 'Pluie', 'FFMC', 'DMC', 'DC', 'ISI', 'BUI', 'FWI'].map((h) => <th key={h} className="px-1 py-1 text-start">{h}</th>)}</tr></thead>
                <tbody>{fwi.data.stations.map((s: any) => (
                  <tr key={s.station_id} className="border-b last:border-0">
                    <td className="px-1 py-1">{s.code}{s.startup && <span title="Codes de démarrage (pas de veille)" className="text-amber-600"> *</span>} <DemoTag show={s.is_demo} /></td>
                    {[s.temp_c, s.rh_pct, s.wind_kmh, s.rain_24h_mm].map((v, i) => <td key={i} className="px-1 tabular-nums">{fmt(v, 0)}</td>)}
                    {[s.ffmc, s.dmc, s.dc, s.isi, s.bui].map((v, i) => <td key={i} className="px-1 tabular-nums">{fmt(v, 1)}</td>)}
                    <td className="px-1 font-semibold tabular-nums" style={{ color: RISK_CLASS_COLORS[classIndex(s.fwi, [5.2, 11.2, 21.3, 38])] }}>{fmt(s.fwi, 1)}</td>
                  </tr>
                ))}</tbody>
              </table>
              <p className="mt-1 text-[11px] text-gray-500">FWI canadien (Van Wagner 1987), observation de 12 h locale. * codes initialisés par défaut (85 / 6 / 15).</p>
            </div>
          )}
        </Card>
        <Card title="Cartes produites">
          {!maps.data?.length ? <Empty>Aucune carte</Empty> : (
            <div className="max-h-80 space-y-2 overflow-y-auto">
              {maps.data.map((m: any) => (
                <details key={m.id} className="rounded border p-2 text-sm">
                  <summary className="cursor-pointer"><b>{KIND_LABEL[m.kind]}</b> n°{m.id} – {String(m.valid_date).slice(0, 10)} {m.algorithm && `(${m.algorithm})`} <DemoTag show={m.is_demo} /> <span className="text-xs text-gray-500">{fmtDate(m.created_at)}</span></summary>
                  <div className="mt-1 space-y-1 text-xs text-gray-700">
                    <div><b>Méthode :</b> {m.metadata.methode}</div>
                    <div><b>Résolution :</b> {m.metadata.resolution} · <b>Classes :</b> {m.classes.method}</div>
                    {m.metadata.limites?.length > 0 && <ul className="list-disc ps-4 text-amber-800">{m.metadata.limites.map((l: string) => <li key={l}>{l}</li>)}</ul>}
                  </div>
                  <Zonal mapId={m.id} />
                </details>
              ))}
            </div>
          )}
        </Card>
      </div>

      <Card title="Modèles de susceptibilité – comparaison (validation spatiale par blocs de 1° et validation temporelle)">
        {!latestSusModels.length ? <Empty>Aucun modèle entraîné</Empty> : (
          <>
            <table className="w-full text-sm">
              <thead><tr className="border-b text-xs text-gray-500"><th className="py-1 text-start">Algorithme</th><th className="text-end">AUC ROC spatiale</th><th className="text-end">AUC PR spatiale</th><th className="text-end">Brier (non calibré)</th><th className="text-end">AUC ROC temporelle</th><th className="text-start ps-3">Années test</th><th className="text-start ps-3">Modèle exporté</th><th></th></tr></thead>
              <tbody>{latestSusModels.map((m: any) => {
                const sp = m.metrics?.validation_spatiale ?? {}, tp = m.metrics?.validation_temporelle ?? {};
                return (
                  <tr key={m.id} className={cx('cursor-pointer border-b last:border-0 hover:bg-gray-50', shown?.id === m.id && 'bg-forest-50')} onClick={() => setSelModel(m.id)}>
                    <td className="py-1.5">{ALGO_LABEL[m.algorithm]} {m.active && <span className="rounded bg-forest-700 px-1 text-[10px] text-white">ACTIF</span>} <DemoTag show={m.is_demo} /></td>
                    <td className="text-end tabular-nums">{fmt(sp.auc_roc)}</td><td className="text-end tabular-nums">{fmt(sp.auc_pr)}</td><td className="text-end tabular-nums">{fmt(sp.brier_non_calibre)}</td>
                    <td className="text-end tabular-nums">{fmt(tp.auc_roc)}</td><td className="ps-3 text-xs">{tp.annees_test?.join(', ')}</td>
                    <td className="ps-3 font-mono text-[10px] text-gray-500">{m.artifact}</td>
                    <td>{can('risk.manage') && !m.active && sim.data?.available && <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); run('act', () => api(`/risk/models/${m.id}/activate`, { body: {} }), () => `Modèle ${m.algorithm} rechargé et activé`); }}>Activer</Button>}</td>
                  </tr>
                );
              })}</tbody>
            </table>
            {shown && (
              <div className="mt-4 grid gap-4 lg:grid-cols-2">
                <div>
                  <div className="mb-1 text-xs font-semibold text-gray-600">Contribution des variables – {ALGO_LABEL[shown.algorithm]} ({shown.importance?.methode})</div>
                  <ResponsiveContainer width="100%" height={240}>
                    <BarChart data={Object.entries(shown.importance?.valeurs ?? {}).map(([k, v]) => ({ k, v, s: shown.importance?.signes?.[k] })).sort((a: any, b: any) => b.v - a.v)} layout="vertical" margin={{ left: 70 }}>
                      <CartesianGrid strokeDasharray="3 3" horizontal={false} /><XAxis type="number" fontSize={10} /><YAxis type="category" dataKey="k" width={190} fontSize={10} /><Tooltip />
                      <Bar dataKey="v" name="Importance">{Object.entries(shown.importance?.valeurs ?? {}).sort((a: any, b: any) => b[1] - a[1]).map(([k]) => <Cell key={k} fill={shown.importance?.signes?.[k] < 0 ? '#2563eb' : '#c2410c'} />)}</Bar>
                    </BarChart>
                  </ResponsiveContainer>
                  <p className="text-[11px] text-gray-500">Orange : la variable augmente le score ; bleu : elle le diminue (sens estimé).</p>
                </div>
                <div className="space-y-2 text-xs">
                  <div><b>Variables utilisées :</b> {shown.features.join(', ')}</div>
                  <div className="text-amber-800"><b>Variables du cahier des charges indisponibles ({shown.missing_features.length}) :</b> {shown.missing_features.join(', ')}</div>
                  <div><b>Apprentissage :</b> {shown.training_summary?.cellules} cellules, {shown.training_summary?.cellules_positives} positives ; variable historique calculée sur {shown.training_summary?.annees_historiques?.join(', ')}, étiquettes {shown.training_summary?.annees_etiquettes?.join(', ')} (pas de fuite temporelle) ; {shown.training_summary?.plis} plis spatiaux sur {shown.training_summary?.blocs_spatiaux} blocs.</div>
                  {shown.is_demo && <div className="rounded bg-purple-50 p-2 text-purple-800">Entraîné sur des incendies FICTIFS : les scores élevés reflètent la construction du jeu de démonstration (feux placés dans les massifs) et n'ont aucune valeur scientifique.</div>}
                </div>
              </div>
            )}
          </>
        )}
      </Card>

      <Card title="Modèles de propagation – disponibilité et validation rétrospective">
        {!sim.data?.available ? <Empty>Moteur scientifique indisponible</Empty> : (
          <table className="w-full text-sm">
            <thead><tr className="border-b text-xs text-gray-500"><th className="py-1 text-start">Modèle</th><th className="text-start">Famille</th><th className="text-start">État</th><th className="text-end">Évaluations</th><th className="text-end">IoU moyen</th><th className="text-end">Erreur de surface</th><th className="text-end">Distance des fronts</th><th></th></tr></thead>
            <tbody>{sim.data.models.map((m: any) => {
              const v = validation.data?.[m.id];
              return (
                <tr key={m.id} className={cx('border-b align-top last:border-0', !m.disponible && 'text-gray-400')}>
                  <td className="py-1.5">{m.name ?? m.nom}<div className="text-[11px] text-gray-500">{m.disponible ? m.known_limits : m.raison}</div></td>
                  <td className="text-xs">{m.family ?? m.famille}</td>
                  <td className="text-xs">{m.disponible ? <span className="text-emerald-700">intégré · {m.validation_status?.replace('_', ' ')}</span> : 'non intégré'}</td>
                  <td className="text-end tabular-nums">{v ? v.evaluations : '—'}</td><td className="text-end tabular-nums">{fmt(v?.moyennes?.iou)}</td>
                  <td className="text-end tabular-nums">{v?.moyennes?.erreur_surface_pct !== undefined ? `${fmt(v.moyennes.erreur_surface_pct, 0)} %` : '—'}</td>
                  <td className="text-end tabular-nums">{v?.moyennes?.distance_moyenne_fronts_m !== undefined ? `${fmt(v.moyennes.distance_moyenne_fronts_m, 0)} m` : '—'}</td>
                  <td>{m.disponible && can('risk.manage') && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => run(`v${m.id}`, () => api(`/simulations/models/${m.id}/validate`, { body: {} }), (r) => `${m.id} : ${r.evaluations} évaluation(s), IoU moyen ${fmt(r.moyennes?.iou)}`)}>{busy === `v${m.id}` ? '…' : 'Valider'}</Button>}</td>
                </tr>
              );
            })}</tbody>
          </table>
        )}
        <p className="mt-2 text-[11px] text-gray-500">Validation : pour chaque incendie ayant plusieurs périmètres observés, prévision du périmètre suivant à partir du précédent. Le modèle hybride n'est calibré que sur les paires antérieures (pas de fuite). Sur données de démonstration, ces chiffres n'ont pas de valeur scientifique.</p>
      </Card>
    </div>
  );
}

/** « Pourquoi pas de FWI ? » : ce qui manque, station par station. */
function FwiDiagnostic({ refresh }: { refresh: string }) {
  const [day, setDay] = useState('');
  const d = useData(() => api('/risk/fwi/diagnostic', { params: day ? { day } : {} }), [day, refresh]);
  const [open, setOpen] = useState(true);
  const x = d.data;
  const sans = x?.stations.filter((s: any) => s.fwi == null && s.statut !== 'hors_service') ?? [];
  return (
    <Card title={`Pourquoi pas de FWI ? Diagnostic par station${x ? ` – ${x.jour}` : ''}`} actions={<>
      <input type="date" className={cx(inputCls, 'w-36 py-0.5 text-xs')} value={day} onChange={(e) => setDay(e.target.value)} />
      <Button size="sm" variant="ghost" onClick={() => setOpen(!open)}>{open ? 'Replier' : 'Déplier'}</Button></>}>
      <ErrorMsg error={d.error} />
      {x && <>
        <p className={cx('mb-2 text-xs', x.avec_fwi >= 3 ? 'text-green-800' : 'text-amber-800')}>
          {x.avec_fwi} station(s) avec un FWI ce jour, {sans.length} sans. {x.carte}. Le FWI utilise l'observation la plus proche de midi local (11 h UTC, ± 3 h)
          avec température, humidité et vent, et la pluie des 24 h précédentes. Le FWI PRÉVU part du FWI observé : une station qui ne reçoit que des prévisions (Open-Meteo) n'en a pas.</p>
        {open && <div className="overflow-x-auto"><table className="w-full text-xs">
          <thead><tr className="border-b text-left text-gray-500"><th className="py-1 pe-2">Station</th><th className="pe-2">Observation de midi</th><th className="pe-2">Pluie 24 h</th>
            <th className="pe-2">FWI</th><th className="pe-2">Prévisions</th><th>Raison</th></tr></thead>
          <tbody>{x.stations.map((s: any) => (
            <tr key={s.code} className="border-b align-top last:border-0">
              <td className="py-1 pe-2"><b className="font-mono">{s.code}</b> {s.nom}{s.wmo_id && <span className="ms-1 text-sky-700">OMM {s.wmo_id}</span>}<DemoTag show={s.is_demo} /></td>
              <td className="pe-2">{s.midi ? <>{new Date(s.midi.a).toISOString().slice(11, 16)} UTC · {s.midi.temperature_c ?? '—'} °C · {s.midi.humidity_pct ?? '—'} % · {s.midi.wind_speed_kmh ?? '—'} km/h</>
                : <span className="text-gray-400">aucune{s.derniere_observation ? ` (dernière ${fmtDate(s.derniere_observation)})` : ''}</span>}</td>
              <td className="pe-2">{s.pluie_24h != null ? `${s.pluie_24h} mm` : <span className="text-gray-400">inconnue</span>}</td>
              <td className="pe-2 font-semibold">{s.fwi ?? <span className="font-normal text-gray-400">—</span>}</td>
              <td className="pe-2">{s.sources_prevision.length ? s.sources_prevision.join(', ') : '—'}{s.fwi_prevus ? ` · FWI prévu ${s.fwi_prevus} j` : ''}</td>
              <td className={cx(s.fwi != null ? 'text-green-800' : 'text-amber-800')}>{s.raison}</td>
            </tr>))}</tbody>
        </table></div>}
      </>}
    </Card>
  );
}

function Zonal({ mapId }: { mapId: number }) {
  const [level, setLevel] = useState<'wilaya' | 'massif' | 'commune'>('wilaya');
  const z = useData(() => api(`/risk/maps/${mapId}/zonal`, { params: { level } }), [mapId, level]);
  return (
    <div className="mt-2">
      <div className="flex items-center gap-2 text-xs"><span className="font-semibold">Statistiques par</span>
        <select className={cx(inputCls, 'w-auto py-0.5 text-xs')} value={level} onChange={(e) => setLevel(e.target.value as any)}><option value="wilaya">wilaya</option><option value="massif">massif forestier</option><option value="commune">commune</option></select></div>
      {z.data?.approximation && <div className="text-[11px] text-amber-700">{z.data.approximation}</div>}
      <div className="max-h-48 overflow-y-auto">
        <table className="w-full text-xs">
          <tbody>{z.data?.zones.slice(0, 60).map((r: any) => (
            <tr key={r.id} className="border-b last:border-0"><td className="py-0.5">{r.nom}</td><td className="text-end tabular-nums">{r.moyenne}</td>
              <td className="ps-2"><span className="rounded px-1" style={{ background: RISK_CLASS_COLORS[RISK_CLASS_LABELS.indexOf(r.classe_moyenne)] + '55' }}>{r.classe_moyenne}</span></td>
              <td className="text-end text-gray-500">{r.part_eleve_ou_plus_pct} % ≥ élevé</td></tr>
          ))}</tbody>
        </table>
        {z.data && !z.data.zones.length && <div className="text-xs text-gray-500">Aucune zone (couche non importée).</div>}
      </div>
    </div>
  );
}
