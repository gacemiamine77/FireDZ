import { useState } from 'react';
import { api } from '../services/api';
import { useAuth, useTerritoryFilter } from '../services/auth';
import { useRealtime } from '../services/realtime';
import { Button, Card, cx, DemoTag, Empty, ErrorMsg, Field, fmtDate, inputCls, Modal, useData } from '../components/ui';

const LEVELS: [string, string][] = [['information', 'Information'], ['vigilance', 'Vigilance'], ['alerte', 'Alerte'], ['alerte_prioritaire', 'Alerte prioritaire'], ['consigne_officielle', 'Consigne officielle de sécurité']];
const LEVEL_CLS: Record<string, string> = { information: 'bg-sky-100 text-sky-800', vigilance: 'bg-amber-100 text-amber-800', alerte: 'bg-orange-100 text-orange-800', alerte_prioritaire: 'bg-red-600 text-white', consigne_officielle: 'bg-purple-700 text-white' };
const STATUS: Record<string, string> = { attente_validation: 'En attente de validation', publiee: 'Publiée', rejetee: 'Rejetée', retiree: 'Retirée', brouillon: 'Brouillon' };

import BulletinsPanel from './population/BulletinsPanel';
import SafetyPanel from './population/SafetyPanel';

type PTab = 'messages' | 'bulletins' | 'securite';

/** Information de la population et du personnel : messages, bulletins de danger, ordres de mise en sécurité. */
export default function NoticesPage() {
  const [tab, setTab] = useState<PTab>(() => (new URLSearchParams(location.search).get('onglet') as PTab) || 'messages');
  const tabs: [PTab, string][] = [['securite', 'Mise en sécurité (évacuation, confinement)'], ['bulletins', 'Bulletins de danger'], ['messages', 'Messages et consignes']];
  return (
    <div className="space-y-3 p-4">
      <h1 className="text-lg font-semibold">Information de la population et du personnel</h1>
      <div className="flex flex-wrap gap-1 border-b">
        {tabs.map(([k, l]) => <button key={k} onClick={() => setTab(k)} className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-forest-700 font-semibold text-forest-800' : 'border-transparent text-gray-600')}>{l}</button>)}
      </div>
      {tab === 'messages' && <MessagesTab />}
      {tab === 'bulletins' && <BulletinsPanel />}
      {tab === 'securite' && <SafetyPanel />}
    </div>
  );
}

function MessagesTab() {
  const { can, user } = useAuth();
  const [filter, setFilter] = useState({ audience: '', status: '' });
  const list = useData(() => api('/notices', { params: filter }), [filter.audience, filter.status]);
  const wilayas = useData(() => api('/public/wilayas'), []);
  const inTerritory = useTerritoryFilter();
  const [open, setOpen] = useState(false);
  const [reject, setReject] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  useRealtime(['notice:public', 'notification'], () => list.reload());
  const act = async (fn: () => Promise<any>) => { setErr(null); try { await fn(); list.reload(); } catch (e) { setErr(e); } };
  const pending = (list.data ?? []).filter((n: any) => n.status === 'attente_validation');

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Messages</h2>
        <div className="flex gap-2">
          <select className="rounded border px-2 py-1 text-sm" value={filter.audience} onChange={(e) => setFilter({ ...filter, audience: e.target.value })}><option value="">Tous publics</option><option value="public">Population</option><option value="personnel">Personnel</option></select>
          <select className="rounded border px-2 py-1 text-sm" value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value })}><option value="">Tous statuts</option>{Object.entries(STATUS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          {can('notices.create') && <Button onClick={() => setOpen(true)}>Nouveau message</Button>}
        </div>
      </div>
      <div className="rounded-md border border-purple-200 bg-purple-50 p-3 text-xs text-purple-900">
        Tout message destiné à la <b>population</b> est soumis à une <b>double validation</b> : il n'est diffusé (application citoyenne, page publique, notifications push) qu'après approbation
        par une seconde personne habilitée, distincte du rédacteur. Les messages au personnel sont diffusés immédiatement.
      </div>
      <ErrorMsg error={err} />
      {can('notices.approve') && pending.length > 0 && (
        <Card title={`À valider (${pending.length})`}>
          {pending.map((n: any) => (
            <div key={n.id} className="mb-2 rounded border border-amber-300 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2"><span className={cx('rounded px-1.5 text-xs font-semibold', LEVEL_CLS[n.level])}>{LEVELS.find((l) => l[0] === n.level)?.[1]}</span><b>{n.title}</b><span className="text-xs text-gray-500">{n.wilaya ?? 'National'} · rédigé par {n.created_by_name} {fmtDate(n.created_at)}</span><DemoTag show={n.is_demo} /></div>
              <p className="mt-1">{n.body}</p>{n.body_ar && <p className="mt-1 text-end" dir="rtl">{n.body_ar}</p>}
              <div className="mt-2 flex gap-2">
                {n.created_by === user?.id ? <span className="text-xs text-gray-500">Vous êtes le rédacteur : une autre personne doit valider.</span> : <>
                  <Button size="sm" onClick={() => act(() => api(`/notices/${n.id}/approve`, { body: {} }))}>Valider et diffuser</Button>
                  <Button size="sm" variant="secondary" onClick={() => setReject(n)}>Rejeter</Button></>}
              </div>
            </div>
          ))}
        </Card>
      )}
      <Card title="Historique">
        {!list.data?.length ? <Empty>Aucun message</Empty> : (
          <table className="w-full text-sm">
            <thead><tr className="border-b text-xs text-gray-500"><th className="py-1 text-start">Date</th><th className="text-start">Public</th><th className="text-start">Niveau</th><th className="text-start">Titre</th><th className="text-start">Zone</th><th className="text-start">Statut</th><th className="text-start">Diffusion</th><th></th></tr></thead>
            <tbody>{list.data.map((n: any) => (
              <tr key={n.id} className="border-b align-top last:border-0">
                <td className="py-1 text-xs">{fmtDate(n.created_at)}</td><td className="text-xs">{n.audience === 'public' ? 'Population' : 'Personnel'}</td>
                <td><span className={cx('rounded px-1.5 text-[11px] font-semibold', LEVEL_CLS[n.level])}>{LEVELS.find((l) => l[0] === n.level)?.[1]}</span></td>
                <td className="text-xs"><b>{n.title}</b> <DemoTag show={n.is_demo} /><div className="text-gray-600">{n.body}</div></td>
                <td className="text-xs">{n.wilaya ?? 'National'}{n.commune && ` / ${n.commune}`}</td>
                <td className="text-xs">{STATUS[n.status]}{n.approved_by_name && <div className="text-gray-500">{n.status === 'rejetee' ? 'rejeté' : 'validé'} par {n.approved_by_name}</div>}{n.rejection_reason && <div className="text-red-700">{n.rejection_reason}</div>}</td>
                <td className="text-[11px] text-gray-500">{n.delivery ? Object.entries(n.delivery).map(([k, v]) => `${k} : ${v}`).join(' · ') : '—'}</td>
                <td>{n.status === 'publiee' && can('notices.create') && <Button size="sm" variant="ghost" onClick={() => act(() => api(`/notices/${n.id}/withdraw`, { body: {} }))}>Retirer</Button>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </Card>
      <CreateNotice open={open} wilayas={inTerritory(wilayas.data)} onClose={() => setOpen(false)} onDone={() => { setOpen(false); list.reload(); }} defaultWilaya={user?.wilayaCode ?? null} />
      <Modal open={!!reject} title="Rejeter le message" onClose={() => setReject(null)}>
        <RejectForm onSubmit={(reason) => act(async () => { await api(`/notices/${reject.id}/reject`, { body: { reason } }); setReject(null); })} />
      </Modal>
    </div>
  );
}

function RejectForm({ onSubmit }: { onSubmit: (r: string) => void }) {
  const [r, setR] = useState('');
  return <div className="space-y-2"><Field label="Motif (obligatoire)"><input className={inputCls} value={r} onChange={(e) => setR(e.target.value)} /></Field><div className="flex justify-end"><Button disabled={r.length < 3} onClick={() => onSubmit(r)}>Rejeter</Button></div></div>;
}

function CreateNotice({ open, wilayas, onClose, onDone, defaultWilaya }: { open: boolean; wilayas: any[]; onClose: () => void; onDone: () => void; defaultWilaya: number | null }) {
  const [v, setV] = useState<any>({ audience: 'public', level: 'vigilance', wilaya_code: defaultWilaya });
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState('');
  const set = (k: string) => (e: any) => setV({ ...v, [k]: e.target.value });
  return (
    <Modal open={open} title="Nouveau message" onClose={onClose} wide>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Destinataires"><select className={inputCls} value={v.audience} onChange={set('audience')}><option value="public">Population (double validation)</option><option value="personnel">Personnel (diffusion immédiate)</option></select></Field>
        <Field label="Niveau"><select className={inputCls} value={v.level} onChange={set('level')}>{LEVELS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Wilaya"><select className={inputCls} value={v.wilaya_code ?? ''} onChange={(e) => setV({ ...v, wilaya_code: e.target.value ? Number(e.target.value) : null })}><option value="">National</option>{wilayas.map((w) => <option key={w.code} value={w.code}>{w.code} – {w.nom_fr}</option>)}</select></Field>
        <Field label="Commune (facultatif)"><input className={inputCls} onChange={set('commune')} /></Field>
        <Field label="Titre (FR)"><input className={inputCls} onChange={set('title')} /></Field>
        <Field label="العنوان (AR)"><input dir="rtl" className={inputCls} onChange={set('title_ar')} /></Field>
        <Field label="Message (FR)"><textarea rows={4} className={inputCls} onChange={set('body')} /></Field>
        <Field label="الرسالة (AR)"><textarea dir="rtl" rows={4} className={inputCls} onChange={set('body_ar')} /></Field>
        <Field label="Expiration"><input type="datetime-local" className={inputCls} onChange={(e) => setV({ ...v, expires_at: e.target.value ? new Date(e.target.value).toISOString() : undefined })} /></Field>
        <Field label="Actions recommandées (une par ligne)"><textarea rows={2} className={inputCls} onChange={(e) => setV({ ...v, recommended_actions: e.target.value.split('\n').filter(Boolean) })} /></Field>
      </div>
      <ErrorMsg error={err} />{msg && <div className="mt-2 rounded bg-amber-50 p-2 text-sm">{msg}</div>}
      <div className="mt-2 flex justify-end"><Button onClick={async () => {
        try {
          const body = { ...v }; if (!body.commune) delete body.commune; if (!body.title_ar) delete body.title_ar; if (!body.body_ar) delete body.body_ar;
          const r = await api('/notices', { body }); if (r.message) { setMsg(r.message); setTimeout(onDone, 1800); } else onDone();
        } catch (e) { setErr(e); }
      }}>{v.audience === 'public' ? 'Soumettre à validation' : 'Diffuser au personnel'}</Button></div>
    </Modal>
  );
}
