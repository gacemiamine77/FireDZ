import { ADMIN_TABS } from '../services/access';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ROLE_LABELS, ROLES } from '@fdz/shared';
import { api } from '../services/api';
import { useAuth } from '../services/auth';
import { Button, Card, cx, DemoTag, ErrorMsg, Field, fmtDate, inputCls, Modal, useData } from '../components/ui';
import EnginesPanel from './admin/EnginesPanel';
import ReferentielsPanel from './admin/ReferentielsPanel';
import ApiKeysPanel from './admin/ApiKeysPanel';
import FuelsPanel from './admin/FuelsPanel';
import DataPanel from './admin/DataPanel';

type Tab = 'donnees' | 'supervision' | 'moteurs' | 'referentiels' | 'combustibles' | 'cles' | 'settings' | 'rules' | 'users' | 'audit';

export default function AdminPage() {
  const { can } = useAuth();
  const tabs: [Tab, string, boolean][] = [
    ...ADMIN_TABS.map((t) => [t.key as Tab, t.label, t.visible(can)] as [Tab, string, boolean]),
  ];
  const [tab0, setTab] = useState<Tab>(() => (new URLSearchParams(location.search).get('onglet') as Tab) || 'supervision');
  // Onglet demandé non autorisé pour ce profil : premier onglet autorisé
  const tab = tabs.some((t) => t[0] === tab0 && t[2]) ? tab0 : (tabs.find((t) => t[2])?.[0] ?? tab0);
  return (
    <div className="space-y-3 p-4">
      <h1 className="text-lg font-semibold">Administration</h1>
      <div className="flex flex-wrap gap-1 border-b">
        {tabs.filter((t) => t[2]).map(([k, l]) => <button key={k} onClick={() => setTab(k)} className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-forest-700 font-semibold text-forest-800' : 'border-transparent text-gray-600')}>{l}</button>)}
      </div>
      {tab === 'supervision' && <Supervision />}
      {tab === 'moteurs' && <EnginesPanel />}
      {tab === 'referentiels' && <ReferentielsPanel />}
      {tab === 'combustibles' && <FuelsPanel />}
      {tab === 'donnees' && <DataPanel />}
      {tab === 'cles' && <ApiKeysPanel />}
      {tab === 'settings' && <Settings />}
      {tab === 'rules' && <Rules />}
      {tab === 'users' && <Users />}
      {tab === 'audit' && <Audit />}
    </div>
  );
}

function Supervision() {
  const { can } = useAuth();
  const nav = useNavigate();
  const jobs = useData(() => api('/admin/jobs'), []);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [scenario, setScenario] = useState<any>(null);
  const run = async (fn: () => Promise<any>) => { setBusy(true); setErr(null); try { await fn(); jobs.reload(); } catch (e) { setErr(e); } finally { setBusy(false); } };
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="Mode démonstration">
        <p className="mb-3 text-sm text-gray-600">Injecte un scénario <b>fictif</b> : un poste de vigie signale une fumée, puis un citoyen, une caméra thermique et une détection VIIRS dans le même secteur, à quelques minutes d'intervalle. Le moteur doit les regrouper en <b>une seule alerte</b>, appliquer les règles et proposer des moyens de vérification.</p>
        {can('demo.run') ? <Button disabled={busy} onClick={() => run(async () => setScenario(await api('/demo/scenario', { body: {} })))}>Lancer le scénario multi-sources</Button> : <p className="text-sm text-gray-500">Réservé aux opérateurs et administrateurs.</p>}
        {scenario && (
          <div className="mt-3 rounded bg-forest-50 p-3 text-sm">
            4 observations ({scenario.lookout}) → <b>{scenario.distinctAlerts === 1 && scenario.satellite.alertes === 1 ? '1 alerte' : `${scenario.distinctAlerts} alerte(s)`}</b> {scenario.alert?.code}, score {scenario.alert?.priority_score} ({scenario.alert?.priority_level}), statut {scenario.alert?.status}.
            <Button size="sm" className="ms-2" onClick={() => nav(`/alertes/${scenario.alert.id}`)}>Ouvrir l'alerte</Button>
          </div>
        )}
      </Card>
      <Card title="Cycle opérationnel (toutes les 15 min)" actions={can('settings.manage') && <Button size="sm" disabled={busy} onClick={() => run(() => api('/scheduler/run', { body: {} }))}>Exécuter maintenant</Button>}>
        <ErrorMsg error={err || jobs.error} />
        <div className="mb-3 space-y-1 text-sm">
          {jobs.data?.connectors.map((c: any) => (
            <div key={c.name} className="flex justify-between gap-2"><span className="font-medium">{c.name}</span>
              <span className={cx('text-xs', !c.configured ? 'text-gray-500' : c.last_error_at && (!c.last_success_at || c.last_error_at > c.last_success_at) ? 'text-red-700' : 'text-emerald-700')}>
                {!c.configured ? 'non configuré' : c.last_error_at && (!c.last_success_at || c.last_error_at > c.last_success_at) ? `erreur : ${c.last_error}` : `OK ${fmtDate(c.last_success_at)}`}</span></div>
          ))}
        </div>
        <div className="max-h-80 space-y-2 overflow-y-auto">
          {jobs.data?.runs.map((r: any) => (
            <details key={r.id} className="rounded border p-2 text-xs">
              <summary className="cursor-pointer"><span className={cx('font-semibold', r.status === 'success' ? 'text-emerald-700' : r.status === 'running' ? 'text-sky-700' : 'text-amber-700')}>{r.status}</span> · {fmtDate(r.started_at, true)} · créneau {r.slot_key.startsWith('manual') ? 'manuel' : fmtDate(r.slot_key)}</summary>
              {r.steps.map((s: any) => <div key={s.name} className="ms-3">{s.status === 'ok' ? '✔' : s.status === 'skipped' ? '–' : '✖'} {s.name} ({s.ms} ms) {s.detail && <span className="text-gray-500">{typeof s.detail === 'string' ? s.detail : JSON.stringify(s.detail)}</span>}</div>)}
            </details>
          ))}
        </div>
      </Card>
    </div>
  );
}

function Settings() {
  const { can } = useAuth();
  const s = useData(() => api('/admin/settings'), []);
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [err, setErr] = useState<unknown>(null);
  const [ok, setOk] = useState('');
  return (
    <div className="space-y-3">
      <ErrorMsg error={err || s.error} />{ok && <div className="rounded bg-emerald-50 p-2 text-sm text-emerald-800">{ok}</div>}
      {s.data?.map((x: any) => (
        <Card key={x.key} title={<span><span className="font-mono">{x.key}</span> <span className="font-normal text-gray-500">– {x.description}</span></span>}
          actions={can('settings.manage') && edit[x.key] !== undefined && <Button size="sm" onClick={async () => {
            try { await api(`/admin/settings/${x.key}`, { method: 'PUT', body: { value: JSON.parse(edit[x.key]) } }); setOk(`Paramètre ${x.key} enregistré (tracé dans le journal).`); setEdit((e) => { const n = { ...e }; delete n[x.key]; return n; }); s.reload(); } catch (e) { setErr(e instanceof SyntaxError ? new Error('JSON invalide') : e); }
          }}>Enregistrer</Button>}>
          <textarea className={cx(inputCls, 'font-mono text-xs')} rows={Math.min(18, JSON.stringify(x.value, null, 2).split('\n').length)} readOnly={!can('settings.manage')}
            value={edit[x.key] ?? JSON.stringify(x.value, null, 2)} onChange={(e) => setEdit({ ...edit, [x.key]: e.target.value })} />
          <div className="mt-1 text-[11px] text-gray-500">Modifié le {fmtDate(x.updated_at)}{!can('settings.manage') && ' · lecture seule pour votre profil'}</div>
        </Card>
      ))}
    </div>
  );
}

const RULE_TEMPLATE = { name: '', description: '', enabled: true, conditions: { source_groups: [['satellite_viirs'], ['camera_thermique']], within_minutes: 60, in_forest: true }, actions: { priority_boost: 10, notify_level: 'alerte', request_verification: true } };

function Rules() {
  const { can } = useAuth();
  const r = useData(() => api('/admin/rules'), []);
  const [edit, setEdit] = useState<{ id?: number; text: string } | null>(null);
  const [err, setErr] = useState<unknown>(null);
  return (
    <Card title="Règles configurables" actions={can('settings.manage') && <Button size="sm" onClick={() => setEdit({ text: JSON.stringify(RULE_TEMPLATE, null, 2) })}>Nouvelle règle</Button>}>
      <ErrorMsg error={r.error} />
      <div className="space-y-2">
        {r.data?.map((x: any) => (
          <div key={x.id} className="rounded border p-3 text-sm">
            <div className="flex items-start justify-between gap-2">
              <div><div className="font-semibold">{x.name} {!x.enabled && <span className="text-xs text-gray-500">(désactivée)</span>}</div><div className="text-xs text-gray-600">{x.description}</div></div>
              <div className="flex items-center gap-2 text-xs text-gray-500">{x.hits} déclenchement(s)
                {can('settings.manage') && <Button size="sm" variant="secondary" onClick={() => setEdit({ id: x.id, text: JSON.stringify({ name: x.name, description: x.description, enabled: x.enabled, conditions: x.conditions, actions: x.actions }, null, 2) })}>Modifier</Button>}</div>
            </div>
            <div className="mt-1 font-mono text-[11px] text-gray-500">SI {JSON.stringify(x.conditions)} ALORS {JSON.stringify(x.actions)}</div>
          </div>
        ))}
      </div>
      <Modal open={!!edit} title={edit?.id ? 'Modifier la règle' : 'Nouvelle règle'} onClose={() => setEdit(null)} wide>
        <p className="mb-2 text-xs text-gray-600">Conditions : <code>source_groups</code> (chaque groupe doit être représenté, dans <code>within_minutes</code>), <code>in_forest</code>, ou <code>min_distinct_sources</code>. Actions : <code>priority_boost</code> (0–40), <code>notify_level</code>, <code>request_verification</code>. Sources : satellite_viirs, satellite_modis, satellite_autre, camera_thermique, camera_visible, drone, vigie, station, citoyen, ia, agent_forestier.</p>
        <textarea className={cx(inputCls, 'font-mono text-xs')} rows={16} value={edit?.text ?? ''} onChange={(e) => setEdit({ ...edit!, text: e.target.value })} />
        <ErrorMsg error={err} />
        <div className="mt-2 flex justify-end"><Button onClick={async () => {
          try { const body = JSON.parse(edit!.text); await api(edit!.id ? `/admin/rules/${edit!.id}` : '/admin/rules', { method: edit!.id ? 'PUT' : 'POST', body }); setEdit(null); setErr(null); r.reload(); } catch (e) { setErr(e instanceof SyntaxError ? new Error('JSON invalide') : e); }
        }}>Enregistrer</Button></div>
      </Modal>
    </Card>
  );
}

const TERRITOIRES: Record<string, string> = { '': 'Selon le rôle', national: 'National', wilaya: 'Sa wilaya seule', wilaya_voisines: 'Sa wilaya + voisines' };
function Users() {
  const u = useData(() => api('/admin/users'), []);
  const wl = useData(() => api<any[]>('/public/wilayas'), []);
  const wSel = (value: number | null, onChange: (v: number | null) => void, cls = 'rounded border px-1 py-0.5 text-xs') => (
    <select className={cls} value={value ?? ''} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}>
      <option value="">— aucune (national) —</option>{wl.data?.map((w) => <option key={w.code} value={w.code}>{String(w.code).padStart(2, '0')} – {w.nom_fr}</option>)}
    </select>);
  const [open, setOpen] = useState(false);
  const [v, setV] = useState<any>({ role: 'operateur_centre' });
  const [err, setErr] = useState<unknown>(null);
  const patch = async (id: string, body: any) => { try { await api(`/admin/users/${id}`, { method: 'PATCH', body }); u.reload(); } catch (e) { setErr(e); } };
  return (
    <Card title="Comptes" actions={<Button size="sm" onClick={() => setOpen(true)}>Nouveau compte</Button>}>
      <ErrorMsg error={u.error || err} />
      <table className="w-full text-sm">
        <thead><tr className="border-b text-xs text-gray-500"><th className="py-1 text-start">Nom</th><th className="text-start">Courriel</th><th className="text-start">Rôle</th><th className="text-start">Wilaya de rattachement</th><th className="text-start" title="Données visibles par le compte">Territoire</th><th className="text-start">Dernière connexion</th><th className="text-start">Actif</th></tr></thead>
        <tbody>{u.data?.map((x: any) => (
          <tr key={x.id} className="border-b last:border-0"><td className="py-1.5">{x.full_name} <DemoTag show={x.is_demo} /></td><td className="text-xs">{x.email}</td>
            <td><select className="rounded border px-1 py-0.5 text-xs" value={x.role} onChange={(e) => patch(x.id, { role: e.target.value })}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}</select></td>
            <td>{wSel(x.wilaya_code, (v) => patch(x.id, { wilaya_code: v }))}</td>
            <td><select className="rounded border px-1 py-0.5 text-xs" value={x.territoire ?? ''} disabled={!x.wilaya_code} title={!x.wilaya_code ? 'Sans wilaya de rattachement : national' : undefined}
              onChange={(e) => patch(x.id, { territoire: e.target.value || null })}>{Object.entries(TERRITOIRES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></td>
            <td className="text-xs">{fmtDate(x.last_login_at)}</td>
            <td><input type="checkbox" className="accent-forest-700" checked={x.active} onChange={(e) => patch(x.id, { active: e.target.checked })} /></td></tr>
        ))}</tbody>
      </table>
      <Modal open={open} title="Nouveau compte" onClose={() => setOpen(false)}>
        <div className="space-y-2">
          <Field label="Nom complet"><input className={inputCls} onChange={(e) => setV({ ...v, full_name: e.target.value })} /></Field>
          <Field label="Courriel"><input className={inputCls} onChange={(e) => setV({ ...v, email: e.target.value })} /></Field>
          <Field label="Rôle"><select className={inputCls} value={v.role} onChange={(e) => setV({ ...v, role: e.target.value })}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}</select></Field>
          <Field label="Wilaya de rattachement (vide = national)">{wSel(v.wilaya_code ?? null, (x) => setV({ ...v, wilaya_code: x }), inputCls)}</Field>
          <Field label="Territoire visible" hint="Par défaut : sa wilaya et les wilayas voisines pour les rôles territoriaux, national pour l'administration centrale, l'analyse SIG et l'expertise">
            <select className={inputCls} value={v.territoire ?? ''} onChange={(e) => setV({ ...v, territoire: e.target.value || null })}>{Object.entries(TERRITOIRES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
          <Field label="Mot de passe initial (10 caractères min.)"><input type="password" className={inputCls} onChange={(e) => setV({ ...v, password: e.target.value })} /></Field>
          <ErrorMsg error={err} />
          <div className="flex justify-end"><Button onClick={async () => { try { await api('/admin/users', { body: v }); setOpen(false); u.reload(); } catch (e) { setErr(e); } }}>Créer</Button></div>
        </div>
      </Modal>
    </Card>
  );
}

function Audit() {
  const [page, setPage] = useState(1);
  const [action, setAction] = useState('');
  const a = useData(() => api('/admin/audit', { params: { page, pageSize: 50, action } }), [page, action]);
  return (
    <Card title={`Journal des actions (${a.data?.total ?? '…'})`} actions={<input className="rounded border px-2 py-1 text-xs" placeholder="Filtrer par action (ex. alert)" value={action} onChange={(e) => { setPage(1); setAction(e.target.value); }} />}>
      <table className="w-full text-sm">
        <thead><tr className="border-b text-xs text-gray-500"><th className="py-1 text-start">Date</th><th className="text-start">Utilisateur</th><th className="text-start">Action</th><th className="text-start">Objet</th><th className="text-start">Détails</th></tr></thead>
        <tbody>{a.data?.items.map((x: any) => (
          <tr key={x.id} className="border-b align-top last:border-0"><td className="whitespace-nowrap py-1 text-xs">{fmtDate(x.created_at, true)}</td><td className="text-xs">{x.full_name ?? '—'}</td>
            <td className="font-mono text-xs">{x.action}</td><td className="font-mono text-[11px] text-gray-500">{x.entity_type} {x.entity_id?.slice(0, 8)}</td>
            <td className="max-w-md truncate font-mono text-[11px] text-gray-500" title={JSON.stringify(x.details)}>{x.details ? JSON.stringify(x.details) : ''}</td></tr>
        ))}</tbody>
      </table>
      <div className="mt-2 flex justify-between text-sm">
        <Button size="sm" variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Précédent</Button><span>Page {page}</span>
        <Button size="sm" variant="secondary" disabled={!a.data || page * 50 >= a.data.total} onClick={() => setPage(page + 1)}>Suivant</Button>
      </div>
    </Card>
  );
}
