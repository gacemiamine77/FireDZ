import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ALERT_STATUS_LABELS, ALERT_STATUSES, SOURCE_LABELS, SOURCE_TYPES, type AlertStatus } from '@fdz/shared';
import { api, protectedMediaUrl } from '../services/api';
import { useAuth, useTerritoryFilter } from '../services/auth';
import { useRealtime } from '../services/realtime';
import { NewOrder } from './drones/DroneOrders';
import MissionImages from './drones/MissionImages';
import { ago, Button, Card, cx, DemoTag, Empty, ErrorMsg, Field, fmtDate, inputCls, LEVEL_COLORS, Modal, PriorityBadge, SourceChip, StatusBadge, useData } from '../components/ui';

export default function AlertsPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const [f, setF] = useState({ open: 'true', status: '', level: '', wilaya: '', source: '', sort: 'priority' });
  const [page, setPage] = useState(1);
  const list = useData(() => api('/alerts', { params: { ...f, open: f.status ? undefined : f.open, page, pageSize: 50 } }), [JSON.stringify(f), page]);
  const wilayas = useData(() => api('/public/wilayas'), []);
  const inTerritory = useTerritoryFilter();
  useRealtime('alert:upsert', () => list.reload());

  return (
    <div className="flex h-full">
      <div className={cx('flex shrink-0 flex-col border-e bg-white', id ? 'hidden w-[420px] xl:flex' : 'w-full xl:w-[420px]')}>
        <div className="space-y-2 border-b p-3">
          <div className="flex items-center justify-between">
            <h1 className="font-semibold">Alertes {list.data && <span className="text-sm font-normal text-gray-500">({list.data.total})</span>}</h1>
            <select className="rounded border px-2 py-1 text-xs" value={f.sort} onChange={(e) => setF({ ...f, sort: e.target.value })}>
              <option value="priority">Tri : priorité</option><option value="recent">Tri : plus récentes</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <select className={inputCls} value={f.status} onChange={(e) => { setPage(1); setF({ ...f, status: e.target.value }); }}>
              <option value="">{f.open === 'true' ? 'Statut : ouvertes' : 'Statut : tous'}</option>
              {ALERT_STATUSES.map((s) => <option key={s} value={s}>{ALERT_STATUS_LABELS[s].fr}</option>)}
            </select>
            <select className={inputCls} value={f.level} onChange={(e) => { setPage(1); setF({ ...f, level: e.target.value }); }}>
              <option value="">Toutes priorités</option><option value="critique,haute">Haute et critique</option>
              <option value="critique">Critique</option><option value="moyenne">Moyenne</option><option value="basse">Basse</option>
            </select>
            <select className={inputCls} value={f.wilaya} onChange={(e) => { setPage(1); setF({ ...f, wilaya: e.target.value }); }}>
              <option value="">Toutes wilayas</option>
              {inTerritory(wilayas.data).map((w: any) => <option key={w.code} value={w.code}>{w.code} – {w.nom_fr}</option>)}
            </select>
            <select className={inputCls} value={f.source} onChange={(e) => { setPage(1); setF({ ...f, source: e.target.value }); }}>
              <option value="">Toutes sources</option>
              {SOURCE_TYPES.map((s) => <option key={s} value={s}>{SOURCE_LABELS[s]}</option>)}
            </select>
            <label className="col-span-2 flex items-center gap-2"><input type="checkbox" className="accent-forest-700" checked={f.open === 'true'} disabled={!!f.status} onChange={(e) => setF({ ...f, open: e.target.checked ? 'true' : '' })} />Masquer les alertes clôturées / infirmées</label>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto">
          <ErrorMsg error={list.error} />
          {list.data?.items.length === 0 && <Empty>Aucune alerte pour ces critères</Empty>}
          {list.data?.items.map((a: any) => (
            <button key={a.id} onClick={() => nav(`/alertes/${a.id}`)}
              className={cx('block w-full border-b border-s-4 px-3 py-2.5 text-start hover:bg-gray-50', a.id === id && 'bg-forest-50')}
              style={{ borderInlineStartColor: LEVEL_COLORS[a.priority_level as keyof typeof LEVEL_COLORS] }}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-sm font-semibold">{a.code}</span>
                <PriorityBadge level={a.priority_level} score={a.priority_score} />
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                <StatusBadge status={a.status} /><span className="text-gray-600">{a.wilaya ?? '—'}</span>
                <span className="text-gray-400">·</span><span className="text-gray-600">{ago(a.last_observed_at)}</span>
                <span className="text-gray-400">·</span><span className="text-gray-600">{a.observation_count} obs.</span><DemoTag show={a.is_demo} />
              </div>
              <div className="mt-1 flex flex-wrap gap-1">{a.source_types.map((s: any) => <SourceChip key={s} s={s} />)}</div>
            </button>
          ))}
          {list.data && list.data.total > 50 && (
            <div className="flex justify-between p-2 text-sm">
              <Button size="sm" variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Précédent</Button>
              <span>Page {page} / {Math.ceil(list.data.total / 50)}</span>
              <Button size="sm" variant="secondary" disabled={page * 50 >= list.data.total} onClick={() => setPage(page + 1)}>Suivant</Button>
            </div>
          )}
        </div>
      </div>
      <div className={cx('min-w-0 flex-1 overflow-y-auto', !id && 'hidden xl:block')}>
        {id ? <AlertDetail id={id} onBack={() => nav('/alertes')} /> : <Empty>Sélectionnez une alerte pour afficher son dossier.</Empty>}
      </div>
    </div>
  );
}

function ScoreBars({ breakdown }: { breakdown: any }) {
  if (!breakdown) return null;
  return (
    <div className="space-y-1.5">
      {breakdown.components.map((c: any) => (
        <div key={c.key} className="text-xs">
          <div className="flex justify-between"><span className="font-medium">{c.label}</span><span className="font-mono">{c.contribution.toFixed(1)} / {c.weight}</span></div>
          <div className="h-1.5 rounded bg-gray-100"><div className="h-1.5 rounded bg-forest-600" style={{ width: `${(c.contribution / Math.max(1, c.weight)) * 100}%` }} /></div>
          <div className="text-gray-500">{c.explanation}</div>
        </div>
      ))}
      {breakdown.rules.map((r: any) => (
        <div key={r.ruleId} className="flex justify-between text-xs"><span>Règle : {r.name}</span><span className="font-mono text-orange-700">+{r.boost}</span></div>
      ))}
      <p className="pt-1 text-[11px] text-gray-500">Indicateur de priorité configurable (Administration › Paramètres). Ce n'est pas une probabilité calibrée d'incendie.</p>
    </div>
  );
}

function Photo({ file }: { file: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => { protectedMediaUrl(`/media/reports/${file}`).then(setUrl).catch(() => {}); }, [file]);
  return url ? <a href={url} target="_blank" rel="noreferrer"><img src={url} className="mt-1 h-24 rounded border object-cover" alt="Photo du signalement" /></a> : null;
}

function AlertDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const { can } = useAuth();
  const nav = useNavigate();
  const a = useData(() => api(`/alerts/${id}`), [id]);
  const [comment, setComment] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [candidates, setCandidates] = useState<any[] | null>(null);
  const [ordre, setOrdre] = useState(false);
  const [validate, setValidate] = useState<any | null>(null);
  const [result, setResult] = useState<any | null>(null);
  const [fireOpen, setFireOpen] = useState(false);
  useRealtime('alert:upsert', (p) => p.id === id && a.reload());

  const act = async (fn: () => Promise<any>) => {
    setBusy(true); setErr(null);
    try { await fn(); a.reload(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };

  if (a.error) return <div className="p-4"><ErrorMsg error={a.error} /></div>;
  if (!a.data) return <Empty>Chargement…</Empty>;
  const d = a.data;
  const transitions: AlertStatus[] = (d.allowedTransitions ?? []).filter((s: AlertStatus) => s !== 'incendie_actif');

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <button onClick={onBack} className="mb-1 text-xs text-gray-500 hover:underline xl:hidden">← Liste</button>
          <h1 className="flex items-center gap-2 text-xl font-semibold"><span className="font-mono">{d.code}</span><StatusBadge status={d.status} /><PriorityBadge level={d.priority_level} score={d.priority_score} /><DemoTag show={d.is_demo} /></h1>
          <div className="mt-1 text-sm text-gray-600">
            {d.wilaya ?? 'Wilaya inconnue'}{d.wilaya_is_approx && <span title="Rattachement au chef-lieu le plus proche : limites officielles non importées" className="text-xs text-gray-400"> (approx.)</span>}
            {' · '}{d.lat.toFixed(5)}, {d.lon.toFixed(5)} ± {Math.round(d.location_uncertainty_m)} m{' · '}{d.in_forest === true ? 'en massif forestier' : d.in_forest === false ? 'hors massif recensé' : ''}
          </div>
          <div className="text-xs text-gray-500">Première observation {fmtDate(d.first_observed_at)} · dernière {fmtDate(d.last_observed_at)}</div>
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => nav(`/carte?alert=${d.id}`)}>Voir sur la carte</Button>
          {d.fire_id && <Button onClick={() => nav(`/incendies/${d.fire_id}`)}>Dossier incendie</Button>}
        </div>
      </div>
      <ErrorMsg error={err} />

      <div className="grid gap-4 2xl:grid-cols-3">
        <Card title="Qualification" className="2xl:col-span-1">
          {can('alerts.update_status') && transitions.length > 0 ? (
            <div className="space-y-2">
              <textarea className={inputCls} rows={2} placeholder="Commentaire (obligatoire pour infirmer)" value={comment} onChange={(e) => setComment(e.target.value)} />
              <div className="flex flex-wrap gap-1.5">
                {transitions.map((s) => (
                  <Button key={s} size="sm" disabled={busy} variant={['faux_signalement', 'non_confirmee'].includes(s) ? 'secondary' : s === 'confirmee' ? 'danger' : 'primary'}
                    onClick={() => act(async () => { await api(`/alerts/${id}/status`, { body: { status: s, comment: comment || undefined } }); setComment(''); })}>
                    → {ALERT_STATUS_LABELS[s].fr}
                  </Button>
                ))}
              </div>
            </div>
          ) : <p className="text-sm text-gray-500">Aucune action de statut disponible pour votre profil ou ce statut.</p>}
          {d.status === 'confirmee' && can('fires.manage') && (
            <Button className="mt-3 w-full" variant="danger" onClick={() => setFireOpen(true)}>Ouvrir un dossier incendie</Button>
          )}
          <p className="mt-3 text-[11px] text-gray-500">Distinction : alerte détectée → vérifiée (mission) → incendie confirmé. Chaque décision est horodatée et nominative.</p>
        </Card>

        <Card title={`Score de priorité : ${Math.round(d.priority_score)}/100`} className="2xl:col-span-2"><ScoreBars breakdown={d.score_breakdown} /></Card>
      </div>

      <Card title={`Observations corrélées (${d.observations.length})`}>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="border-b text-start text-xs text-gray-500"><th className="py-1 text-start">Source</th><th className="text-start">Observé</th><th className="text-start">Reçu</th><th className="text-start">Position ± incertitude</th><th className="text-start">Confiance</th><th className="text-start">Rattachement</th></tr></thead>
            <tbody>
              {d.observations.map((o: any) => (
                <tr key={o.id} className="border-b align-top last:border-0">
                  <td className="py-1.5"><SourceChip s={o.source_type} /><div className="text-xs text-gray-600">{o.description}</div>
                    {o.payload?.photo && <Photo file={o.payload.photo} />}
                    {o.payload?.contact_phone && <div className="text-xs text-gray-500">Tél. : {o.payload.contact_phone}</div>}</td>
                  <td className="whitespace-nowrap text-xs">{fmtDate(o.observed_at)}</td>
                  <td className="whitespace-nowrap text-xs text-gray-500">{fmtDate(o.received_at)}</td>
                  <td className="whitespace-nowrap font-mono text-xs">{o.lat.toFixed(4)}, {o.lon.toFixed(4)} ±{Math.round(o.location_uncertainty_m)} m</td>
                  <td className="text-xs">{Math.round(o.confidence * 100)} %</td>
                  <td className="text-xs text-gray-600">{o.correlation?.rattachement === 'alerte_existante' ? `à ${o.correlation.distance_m} m, écart ${o.correlation.ecart_min} min` : 'création'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Vérification" actions={can('missions.propose') && !['cloturee', 'faux_signalement', 'incendie_maitrise'].includes(d.status) && <div className="flex gap-1">
        {['nouvelle', 'attente_verification', 'en_verification'].includes(d.status) &&
          <Button size="sm" variant="secondary" title="Ordre de mission au responsable des drones, qui choisit l'appareil et le télépilote" onClick={() => setOrdre(true)}>Demander un drone</Button>}
        <Button size="sm" onClick={() => act(async () => setCandidates((await api(`/alerts/${id}/verification-candidates`)).candidates))}>Proposer des moyens</Button>
      </div>}>
        <NewOrder open={ordre} preset={{ kind: 'verification', alert_id: id, titre: `Vérification de l'alerte ${d.code}` }} onClose={() => setOrdre(false)} onDone={() => { setOrdre(false); a.reload(); }} />
        {candidates && (
          <div className="mb-4 space-y-1.5">
            <div className="text-xs font-semibold uppercase text-gray-500">Moyens proposés (classement indicatif – décision humaine requise)</div>
            {candidates.length === 0 && <p className="text-sm text-gray-500">Aucun moyen disponible à proximité.</p>}
            {candidates.map((c) => (
              <div key={c.resourceType + c.resourceId} className={cx('flex items-start justify-between gap-3 rounded border p-2 text-sm', !c.feasible && 'opacity-60')}>
                <div>
                  <div className="font-medium"><span className="me-1 rounded bg-gray-100 px-1 text-xs uppercase">{c.resourceType}</span>{c.code} – {c.name}</div>
                  <div className="text-xs text-gray-600">{c.distanceKm} km{c.eta_min !== undefined && ` · ~${c.eta_min} min de vol`}{c.azimuthDeg !== undefined && ` · azimut ${c.azimuthDeg}°`} · adéquation {c.suitability}/100</div>
                  <div className="text-xs text-gray-600">{c.reasons.join(' · ')}</div>
                  {c.warnings.map((w: string) => <div key={w} className="text-xs text-amber-700">⚠ {w}</div>)}
                </div>
                <Button size="sm" disabled={!c.feasible || busy} onClick={() => act(async () => { await api(`/alerts/${id}/missions`, { body: { resourceType: c.resourceType, resourceId: c.resourceId } }); setCandidates(null); })}>Proposer</Button>
              </div>
            ))}
          </div>
        )}
        {d.missions.length === 0 ? <p className="text-sm text-gray-500">Aucune mission.</p> : (
          <div className="space-y-2">
            {d.missions.map((m: any) => (
              <div key={m.id} className="rounded border p-2 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div><span className="font-medium uppercase">{m.resource_type ?? 'ordre drone'}</span> {m.proposal?.code ?? ''} – <span className="font-semibold">{m.status === 'demandee' ? 'à affecter par le responsable des drones' : m.status}</span>
                    {m.result && (m.constat_statut === 'a_valider'
                      ? <span> · constat du télépilote : <b>{({ feu_confirme: 'feu vu', pas_de_feu: 'pas de feu', indetermine: 'indéterminé' } as any)[m.result] ?? m.result}</b> <span className="text-amber-700">(décision à prendre)</span></span>
                      : <span> · résultat : <b>{m.result.replace(/_/g, ' ')}</b></span>)}</div>
                  <div className="flex gap-1">
                    {m.status === 'proposee' && can('missions.validate') && <Button size="sm" onClick={() => setValidate(m)}>Valider / rejeter</Button>}
                    {m.status === 'validee' && can('missions.record_result') && <Button size="sm" onClick={() => act(() => api(`/missions/${m.id}/start`, { body: {} }))}>Déclarer démarrée</Button>}
                    {['validee', 'en_cours'].includes(m.status) && can('missions.record_result') && <Button size="sm" variant="secondary" onClick={() => setResult(m)}>Saisir le résultat</Button>}
                    {['proposee', 'validee'].includes(m.status) && can('missions.propose') && <Button size="sm" variant="ghost" onClick={() => act(() => api(`/missions/${m.id}/cancel`, { body: {} }))}>Annuler</Button>}
                  </div>
                </div>
                <div className="text-xs text-gray-500">Proposée {fmtDate(m.proposed_at)} par {m.proposed_by_name ?? 'système'}{m.validated_at && ` · ${m.status === 'rejetee' ? 'rejetée' : 'validée'} ${fmtDate(m.validated_at)} par ${m.validated_by_name}`}{m.result_comment && ` · « ${m.result_comment} »`}</div>
                {m.resource_type === 'drone' && ['validee', 'en_cours', 'terminee'].includes(m.status) && (
                  <details className="mt-2" open={m.status === 'en_cours' || m.constat_statut === 'a_valider'}>
                    <summary className="cursor-pointer text-xs font-semibold text-forest-700">Images du drone{m.constat_statut === 'a_valider' ? ' et décision à prendre' : ''}</summary>
                    <div className="mt-2"><MissionImages mission={m} onDecided={() => a.reload()} /></div>
                  </details>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Historique des statuts">
          <ol className="space-y-1.5 text-sm">
            {d.history.map((h: any) => (
              <li key={h.id} className="border-s-2 border-forest-200 ps-3">
                <div><StatusBadge status={h.to_status} /> <span className="text-xs text-gray-500">{fmtDate(h.created_at, true)} · {h.automatic ? 'automatique' : h.user_name}</span></div>
                {h.comment && <div className="text-xs text-gray-600">{h.comment}</div>}
              </li>
            ))}
          </ol>
        </Card>
        <Card title="Règles déclenchées">
          {d.rules.length === 0 ? <p className="text-sm text-gray-500">Aucune.</p> : d.rules.map((r: any) => (
            <div key={r.name} className="mb-2 text-sm"><div className="font-medium">{r.name} <span className="text-xs text-gray-500">({fmtDate(r.created_at)})</span></div><div className="text-xs text-gray-600">{r.description}</div></div>
          ))}
        </Card>
      </div>

      <ValidateModal mission={validate} onClose={() => setValidate(null)} onDone={() => { setValidate(null); a.reload(); }} />
      <ResultModal mission={result} onClose={() => setResult(null)} onDone={() => { setResult(null); a.reload(); }} />
      <FireModal open={fireOpen} alertId={id} onClose={() => setFireOpen(false)} onDone={(fid) => nav(`/incendies/${fid}`)} />
    </div>
  );
}

function ValidateModal({ mission, onClose, onDone }: { mission: any; onClose: () => void; onDone: () => void }) {
  const [c, setC] = useState({ authorisations: false, meteo: false, deconfliction: false });
  const [comment, setComment] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [notice, setNotice] = useState('');
  useEffect(() => { setC({ authorisations: false, meteo: false, deconfliction: false }); setErr(null); setNotice(''); }, [mission?.id]);
  if (!mission) return null;
  const isDrone = mission.resource_type === 'drone';
  const send = async (decision: 'validee' | 'rejetee') => {
    try {
      const r = await api(`/missions/${mission.id}/validate`, { body: { decision, comment: comment || undefined, confirmations: isDrone ? c : undefined } });
      if (r.notice) { setNotice(r.notice); return; }
      onDone();
    } catch (e) { setErr(e); }
  };
  return (
    <Modal open title="Validation de la mission" onClose={onClose}>
      {notice ? (
        <div className="space-y-3"><div className="rounded bg-amber-50 p-3 text-sm text-amber-900">{notice}</div><Button onClick={onDone}>Compris</Button></div>
      ) : (
        <div className="space-y-3 text-sm">
          {isDrone && (
            <>
              {(mission.proposal?.warnings ?? []).map((w: string) => <div key={w} className="text-xs text-amber-700">⚠ {w}</div>)}
              <p className="font-medium">Confirmations obligatoires avant validation d'une mission drone :</p>
              {([['authorisations', 'Autorisations réglementaires vérifiées (zones, plafonds, télépilote habilité)'], ['meteo', 'Conditions météorologiques compatibles avec le vol'], ['deconfliction', 'Déconfliction avec les moyens aériens de lutte effectuée']] as const).map(([k, l]) => (
                <label key={k} className="flex items-start gap-2"><input type="checkbox" className="mt-0.5 accent-forest-700" checked={c[k]} onChange={(e) => setC({ ...c, [k]: e.target.checked })} />{l}</label>
              ))}
              <p className="text-xs text-gray-500">La plateforme n'envoie aucune commande de vol : le décollage relève du télépilote.</p>
            </>
          )}
          <Field label="Commentaire"><input className={inputCls} value={comment} onChange={(e) => setComment(e.target.value)} /></Field>
          <ErrorMsg error={err} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => send('rejetee')}>Rejeter</Button>
            <Button disabled={isDrone && !(c.authorisations && c.meteo && c.deconfliction)} onClick={() => send('validee')}>Valider la mission</Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function ResultModal({ mission, onClose, onDone }: { mission: any; onClose: () => void; onDone: () => void }) {
  const [r, setR] = useState('feu_confirme');
  const [comment, setComment] = useState('');
  const [err, setErr] = useState<unknown>(null);
  if (!mission) return null;
  return (
    <Modal open title="Résultat de la vérification" onClose={onClose}>
      <div className="space-y-3 text-sm">
        {[['feu_confirme', 'Feu confirmé'], ['pas_de_feu', 'Pas de feu constaté'], ['indetermine', 'Indéterminé (nouvelle vérification nécessaire)']].map(([k, l]) => (
          <label key={k} className="flex items-center gap-2"><input type="radio" name="r" className="accent-forest-700" checked={r === k} onChange={() => setR(k)} />{l}</label>
        ))}
        <Field label="Constat (obligatoire)"><textarea className={inputCls} rows={3} value={comment} onChange={(e) => setComment(e.target.value)} /></Field>
        <ErrorMsg error={err} />
        <div className="flex justify-end"><Button disabled={comment.length < 3} onClick={async () => { try { await api(`/missions/${mission.id}/result`, { body: { result: r, comment } }); onDone(); } catch (e) { setErr(e); } }}>Enregistrer</Button></div>
      </div>
    </Modal>
  );
}

function FireModal({ open, alertId, onClose, onDone }: { open: boolean; alertId: string; onClose: () => void; onDone: (id: string) => void }) {
  const [v, setV] = useState({ vegetationType: '', commune: '', comment: '' });
  const [err, setErr] = useState<unknown>(null);
  return (
    <Modal open={open} title="Ouvrir un dossier incendie" onClose={onClose}>
      <div className="space-y-3">
        <Field label="Type de végétation"><input className={inputCls} value={v.vegetationType} onChange={(e) => setV({ ...v, vegetationType: e.target.value })} placeholder="ex. chêne-liège, maquis, pin d'Alep" /></Field>
        <Field label="Commune"><input className={inputCls} value={v.commune} onChange={(e) => setV({ ...v, commune: e.target.value })} /></Field>
        <Field label="Commentaire"><input className={inputCls} value={v.comment} onChange={(e) => setV({ ...v, comment: e.target.value })} /></Field>
        <ErrorMsg error={err} />
        <div className="flex justify-end"><Button variant="danger" onClick={async () => { try { const r = await api(`/alerts/${alertId}/fire`, { body: v }); onDone(r.id); } catch (e) { setErr(e); } }}>Créer le dossier</Button></div>
      </div>
    </Modal>
  );
}

