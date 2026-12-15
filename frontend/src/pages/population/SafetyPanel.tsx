import { useMemo, useState } from 'react';
import { SAFETY_LABELS, type SafetyInstruction } from '@fdz/shared';
import { api } from '../../services/api';
import { useAuth } from '../../services/auth';
import { useRealtime } from '../../services/realtime';
import { Button, Card, cx, DemoTag, Empty, ErrorMsg, Field, fmtDate, inputCls, Modal, useData } from '../../components/ui';
import SafetyMap, { type EditMode, type RouteDraft } from './SafetyMap';

const STATUS: Record<string, [string, string]> = {
  brouillon: ['Brouillon', 'bg-gray-100 text-gray-700'], attente_validation: ['À valider', 'bg-amber-100 text-amber-800'],
  publiee: ['Diffusé', 'bg-red-100 text-red-800'], levee: ['Levé', 'bg-green-100 text-green-800'], rejetee: ['Rejeté', 'bg-gray-200 text-gray-600'],
};
const GRAV: Record<string, string> = { bloquant: 'text-red-700', avertissement: 'text-amber-700', info: 'text-gray-600' };

export default function SafetyPanel() {
  const { can, user } = useAuth();
  const list = useData(() => api('/population/orders'), []);
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  const [view, setView] = useState<number | null>(null);
  useRealtime(['safety:order'], () => list.reload());
  return (
    <div className="space-y-3">
      <div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-900">
        Les ordres <b>Se préparer / Évacuer / Se confiner / Fin d'alerte</b> sont dessinés par le centre (zone, <b>itinéraires désignés</b>, points de rassemblement),
        contrôlés automatiquement, puis <b>validés par une seconde autorité</b> avant diffusion. La plateforme ne calcule aucun itinéraire : seuls ceux désignés ici sont montrés à la population.
        Sur le téléphone, l'appartenance à la zone est calculée localement ; la position n'est jamais transmise.
      </div>
      <div className="flex justify-end">{can('safety.manage') && <Button onClick={() => setEditing('new')}>Nouvel ordre</Button>}</div>
      <ErrorMsg error={list.error} />
      <Card title="Ordres de mise en sécurité">
        {!list.data?.length ? <Empty>Aucun ordre.</Empty> : (
          <table className="w-full text-sm">
            <thead><tr className="border-b text-left text-xs text-gray-500"><th className="py-1">Référence</th><th>Consigne</th><th>Statut</th><th>Secteur</th><th>Contrôles</th><th>Créé</th><th /></tr></thead>
            <tbody>
              {list.data.map((o: any) => {
                const L = SAFETY_LABELS[o.instruction as SafetyInstruction];
                const [sl, sc] = STATUS[o.status] ?? [o.status, ''];
                const bl = o.checks.filter((c: any) => c.gravite === 'bloquant').length, av = o.checks.filter((c: any) => c.gravite === 'avertissement').length;
                return (
                  <tr key={o.id} className="border-b last:border-0">
                    <td className="py-1.5 font-mono text-xs">{o.reference}<DemoTag show={o.is_demo} /></td>
                    <td><span className="rounded px-1.5 py-0.5 text-xs font-semibold text-white" style={{ background: L.color }}>{L.icon} {L.fr}</span></td>
                    <td><span className={cx('rounded px-1.5 py-0.5 text-xs', sc)}>{sl}</span></td>
                    <td className="max-w-xs truncate text-xs" title={o.communes.join(', ')}>{o.surface_km2} km² · {o.communes.slice(0, 3).join(', ')}{o.communes.length > 3 ? '…' : ''} · {o.itineraires} itinéraire(s)</td>
                    <td className="text-xs">{bl > 0 && <span className="text-red-700">{bl} bloquant(s) </span>}{av > 0 && <span className="text-amber-700">{av} avertissement(s)</span>}{!bl && !av && <span className="text-green-700">OK</span>}</td>
                    <td className="text-xs">{fmtDate(o.created_at)}<div className="text-gray-500">{o.created_by_name}</div></td>
                    <td className="whitespace-nowrap text-right">
                      <Button size="sm" variant="ghost" onClick={() => setView(o.id)}>Voir</Button>
                      {can('safety.manage') && ['brouillon', 'rejetee', 'attente_validation'].includes(o.status) && <Button size="sm" variant="ghost" onClick={() => setEditing(o.id)}>Modifier</Button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
      {editing !== null && <OrderEditor id={editing === 'new' ? null : editing} onClose={() => { setEditing(null); list.reload(); }} />}
      {view !== null && <OrderView id={view} userId={user?.id} onClose={() => { setView(null); list.reload(); }} />}
    </div>
  );
}

function OrderEditor({ id, onClose }: { id: number | null; onClose: () => void }) {
  const points = useData(() => api('/population/assembly-points'), []);
  const fires = useData(() => api('/fires', { params: { status: 'actif' } }).then((r: any) => r.items ?? r).catch(() => []), []);
  const [instruction, setInstruction] = useState<SafetyInstruction>('evacuer');
  const [title, setTitle] = useState(''); const [message, setMessage] = useState('');
  const [titleAr, setTitleAr] = useState(''); const [messageAr, setMessageAr] = useState('');
  const [zone, setZone] = useState<any>(null);
  const [routes, setRoutes] = useState<RouteDraft[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [fireId, setFireId] = useState(''); const [buffer, setBuffer] = useState(1500);
  const [mode, setMode] = useState<EditMode>('zone');
  const [saved, setSaved] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [fit, setFit] = useState(0);
  const [loaded, setLoaded] = useState(id === null);

  if (!loaded && id !== null) {
    setLoaded(true);
    api(`/population/orders/${id}`).then((o) => {
      setInstruction(o.instruction); setTitle(o.title); setMessage(o.message); setTitleAr(o.title_ar ?? ''); setMessageAr(o.message_ar ?? '');
      setZone(o.zone); setRoutes(o.routes.map((r: any) => ({ nom: r.nom, nom_ar: r.nom_ar ?? undefined, consignes: r.consignes ?? undefined, geometry: r.geometry, assembly_point_id: r.assembly_point_id })));
      setSelected(o.assembly_points.map((p: any) => p.id)); setFireId(o.fire_id ?? ''); setSaved(o); setMode('aucun'); setFit((x) => x + 1);
    }).catch(setErr);
  }

  const body = () => ({
    instruction, zone, fire_id: fireId || undefined, assembly_point_ids: selected,
    title: title || undefined, message: message || undefined, title_ar: titleAr || undefined, message_ar: messageAr || undefined,
    routes: routes.map((r) => ({ ...r, assembly_point_id: r.assembly_point_id || undefined })),
  });
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const o = saved?.id ? await api(`/population/orders/${saved.id}`, { method: 'PUT', body: body() }) : await api('/population/orders', { body: body() });
      setSaved(o); setTitle(o.title); setMessage(o.message); setTitleAr(o.title_ar ?? ''); setMessageAr(o.message_ar ?? '');
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  const submit = async () => {
    setBusy(true); setErr(null);
    try { await api(`/population/orders/${saved.id}/submit`, { method: 'POST' }); onClose(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  const propose = async () => {
    setErr(null);
    try { const r = await api('/population/orders/propose-zone', { body: { fire_id: fireId || undefined, buffer_m: buffer } }); setZone(r.zone); setFit((x) => x + 1); setMode('aucun'); }
    catch (e) { setErr(e); }
  };
  const newPoint = async (lon: number, lat: number) => {
    const nom = window.prompt('Nom du nouveau point de rassemblement (laisser vide pour annuler) :');
    if (!nom) return;
    try { const r = await api('/population/assembly-points', { body: { nom, lon, lat } }); await points.reload(); setSelected((s) => [...s, r.id]); } catch (e) { setErr(e); }
  };
  const selPts = (points.data ?? []).filter((p: any) => selected.includes(p.id));
  const blocking = saved?.checks?.filter((c: any) => c.gravite === 'bloquant') ?? [];

  return (
    <Modal open title={saved ? `Ordre ${saved.reference}` : 'Nouvel ordre de mise en sécurité'} onClose={onClose} wide>
      <ErrorMsg error={err} />
      <div className="grid gap-3 lg:grid-cols-[1fr_380px]">
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1 text-sm">
            {([['zone', '✏️ Dessiner la zone'], ['itineraire', '➜ Tracer un itinéraire'], ['point', '📍 Points de rassemblement'], ['aucun', '✋ Ajuster']] as [EditMode, string][]).map(([k, l]) => (
              <button key={k} onClick={() => setMode(k)} className={cx('rounded border px-2 py-1', mode === k ? 'border-forest-700 bg-forest-50 font-semibold' : 'bg-white')}>{l}</button>
            ))}
          </div>
          <p className="text-xs text-gray-500">
            {mode === 'zone' && 'Cliquez pour poser les sommets de la zone, double-cliquez pour terminer (remplace la zone actuelle).'}
            {mode === 'itineraire' && 'Tracez l\'itinéraire depuis la zone vers le point de rassemblement, double-cliquez pour terminer. Ne suivez que des routes reconnues praticables.'}
            {mode === 'point' && 'Cliquez sur un point existant (gris) pour le sélectionner ou le retirer ; cliquez ailleurs pour créer un nouveau point.'}
            {mode === 'aucun' && 'Faites glisser les sommets de la zone ou des itinéraires pour les ajuster.'}
          </p>
          <SafetyMap zone={zone} routes={routes} points={points.data ?? []} selected={selected} mode={mode} instruction={instruction} fitKey={fit}
            onZone={(g) => { setZone(g); setMode('aucun'); }}
            onRoute={(g) => { setRoutes((r) => [...r, { nom: `Itinéraire ${r.length + 1}`, geometry: g, assembly_point_id: selected[0] ?? null }]); setMode('aucun'); }}
            onRouteGeom={(i, g) => setRoutes((r) => r.map((x, k) => (k === i ? { ...x, geometry: g } : x)))}
            onTogglePoint={(pid) => setSelected((s) => (s.includes(pid) ? s.filter((x) => x !== pid) : [...s, pid]))}
            onNewPoint={newPoint} />
          <div className="flex flex-wrap items-end gap-2 text-sm">
            <Field label="Feu concerné (facultatif)">
              <select className={cx(inputCls, 'w-56')} value={fireId} onChange={(e) => setFireId(e.target.value)}>
                <option value="">—</option>{(fires.data ?? []).map((f: any) => <option key={f.id} value={f.id}>{f.code} {f.commune ?? ''}</option>)}
              </select>
            </Field>
            <Field label="Tampon (m)"><input type="number" className={cx(inputCls, 'w-24')} value={buffer} onChange={(e) => setBuffer(Number(e.target.value))} /></Field>
            <Button size="sm" variant="secondary" disabled={!fireId} onClick={propose}>Proposer la zone depuis le feu</Button>
          </div>
        </div>
        <div className="space-y-2 text-sm">
          <Field label="Consigne">
            <select className={inputCls} value={instruction} onChange={(e) => setInstruction(e.target.value as SafetyInstruction)}>
              {(Object.keys(SAFETY_LABELS) as SafetyInstruction[]).filter((k) => k !== 'fin_alerte').map((k) => <option key={k} value={k}>{SAFETY_LABELS[k].icon} {SAFETY_LABELS[k].fr}</option>)}
            </select>
          </Field>
          <Field label="Titre" hint="vide = texte type"><input className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
          <Field label="Message" hint="vide = conseils types"><textarea className={inputCls} rows={3} value={message} onChange={(e) => setMessage(e.target.value)} /></Field>
          <Field label="العنوان (arabe)"><input dir="rtl" className={inputCls} value={titleAr} onChange={(e) => setTitleAr(e.target.value)} /></Field>
          <Field label="الرسالة (arabe)"><textarea dir="rtl" className={inputCls} rows={2} value={messageAr} onChange={(e) => setMessageAr(e.target.value)} /></Field>
          <div>
            <div className="text-xs font-semibold text-gray-600">Itinéraires désignés ({routes.length})</div>
            {routes.map((r, i) => (
              <div key={i} className="mt-1 grid grid-cols-[1fr_1fr_auto] gap-1">
                <input className={inputCls} value={r.nom} onChange={(e) => setRoutes((x) => x.map((y, k) => (k === i ? { ...y, nom: e.target.value } : y)))} />
                <select className={inputCls} value={r.assembly_point_id ?? ''} onChange={(e) => setRoutes((x) => x.map((y, k) => (k === i ? { ...y, assembly_point_id: Number(e.target.value) || null } : y)))}>
                  <option value="">→ point ?</option>{selPts.map((p: any) => <option key={p.id} value={p.id}>{p.nom}</option>)}
                </select>
                <button className="px-1 text-red-700" onClick={() => setRoutes((x) => x.filter((_, k) => k !== i))} aria-label="Supprimer">✕</button>
              </div>
            ))}
          </div>
          <div>
            <div className="text-xs font-semibold text-gray-600">Points de rassemblement ({selPts.length})</div>
            {selPts.map((p: any) => <div key={p.id} className="text-xs">• {p.nom}{p.capacite ? ` (${p.capacite} pers.)` : ''}<DemoTag show={p.is_demo} /></div>)}
          </div>
          {saved?.checks && (
            <div className="rounded border p-2">
              <div className="text-xs font-semibold text-gray-600">Contrôles automatiques</div>
              {saved.checks.map((c: any, i: number) => <div key={i} className={cx('text-xs', GRAV[c.gravite])}>{c.gravite === 'bloquant' ? '⛔' : c.gravite === 'avertissement' ? '⚠️' : 'ℹ️'} {c.message}</div>)}
              <div className="mt-1 text-xs text-gray-500">Wilayas ciblées : {saved.wilaya_codes.join(', ') || '—'}</div>
            </div>
          )}
          <div className="flex gap-2 pt-1">
            <Button disabled={!zone || busy} onClick={save}>{saved ? 'Enregistrer et contrôler' : 'Créer et contrôler'}</Button>
            <Button variant="secondary" disabled={!saved || busy || blocking.length > 0 || saved.status === 'attente_validation'} onClick={submit}>Soumettre à validation</Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function OrderView({ id, userId, onClose }: { id: number; userId?: string; onClose: () => void }) {
  const { can } = useAuth();
  const o = useData(() => api(`/population/orders/${id}`), [id]);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState('');
  const act = async (fn: () => Promise<any>, ok: (r: any) => string) => { setErr(null); try { setMsg(ok(await fn())); o.reload(); } catch (e) { setErr(e); } };
  const x = o.data;
  const routes = useMemo(() => x?.routes?.map((r: any) => ({ nom: r.nom, geometry: r.geometry })) ?? [], [x]);
  if (!x) return null;
  const L = SAFETY_LABELS[x.instruction as SafetyInstruction];
  return (
    <Modal open title={`${x.reference} – ${L.icon} ${L.fr}`} onClose={onClose} wide>
      <ErrorMsg error={err} />
      {msg && <div className="mb-2 rounded border border-green-200 bg-green-50 px-2 py-1 text-sm text-green-800">{msg}</div>}
      <div className="grid gap-3 lg:grid-cols-[1fr_360px]">
        <SafetyMap zone={x.zone} routes={routes} points={x.assembly_points} selected={x.assembly_points.map((p: any) => p.id)} mode="aucun" instruction={x.instruction} readOnly fitKey={x.id} />
        <div className="space-y-2 text-sm">
          <div className="font-semibold">{x.title}</div><div>{x.message}</div>
          {x.title_ar && <div dir="rtl" className="text-right"><div className="font-semibold">{x.title_ar}</div><div>{x.message_ar}</div></div>}
          <div className="text-xs text-gray-600">{x.surface_km2} km² · wilayas {x.wilaya_codes.join(', ')} · communes : {x.communes.join(', ') || '—'}</div>
          <div className="text-xs">Itinéraires : {x.routes.map((r: any) => `${r.nom} (${(r.longueur_m / 1000).toFixed(1)} km)`).join(' ; ') || 'aucun'}</div>
          <div className="text-xs">Points : {x.assembly_points.map((p: any) => p.nom).join(' ; ') || 'aucun'}</div>
          <div className="rounded border p-2">{x.checks.map((c: any, i: number) => <div key={i} className={cx('text-xs', GRAV[c.gravite])}>{c.gravite === 'bloquant' ? '⛔' : c.gravite === 'avertissement' ? '⚠️' : 'ℹ️'} {c.message}</div>)}</div>
          <div className="text-xs text-gray-500">Rédigé par {x.created_by_name} le {fmtDate(x.created_at)}{x.approved_by_name && <> · validé par {x.approved_by_name} le {fmtDate(x.approved_at)}</>}</div>
          {x.delivery && <div className="text-xs">Diffusion : application {x.delivery.in_app}, push {x.delivery.push} ({x.delivery.push_destinataires} téléphone(s))</div>}
          {x.rejection_reason && <div className="text-xs text-red-700">Rejet : {x.rejection_reason}</div>}
          <div className="flex flex-wrap gap-2">
            {x.status === 'attente_validation' && can('notices.approve') && (x.created_by === userId
              ? <span className="text-xs text-gray-500">Vous êtes le rédacteur : une autre autorité doit valider.</span>
              : <>
                  <Button onClick={() => act(() => api(`/population/orders/${id}/approve`, { method: 'POST' }), (r) => `Diffusé : push ${r.delivery.push} (${r.delivery.push_destinataires} téléphone(s)).`)}>Valider et diffuser</Button>
                  <Button variant="secondary" onClick={() => { const reason = window.prompt('Motif du rejet'); if (reason) act(() => api(`/population/orders/${id}/reject`, { body: { reason } }), () => 'Rejeté.'); }}>Rejeter</Button>
                </>)}
            {x.status === 'publiee' && can('notices.approve') && <Button variant="secondary" onClick={() => { if (window.confirm('Lever l\'ordre et diffuser la fin d\'alerte ?')) act(() => api(`/population/orders/${id}/lift`, { method: 'POST' }), () => 'Ordre levé, fin d\'alerte diffusée.'); }}>Lever l'ordre (fin d'alerte)</Button>}
          </div>
        </div>
      </div>
    </Modal>
  );
}
