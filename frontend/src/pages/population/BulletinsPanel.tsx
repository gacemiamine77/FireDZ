import { useState } from 'react';
import { DANGER_COLORS, DANGER_LEVELS_FR } from '@fdz/shared';
import { api } from '../../services/api';
import { useAuth } from '../../services/auth';
import { Button, Card, cx, DemoTag, Empty, ErrorMsg, fmtDate, useData } from '../../components/ui';

const STATUS: Record<string, string> = { attente_validation: 'À valider', publiee: 'Publié', rejetee: 'Rejeté', retiree: 'Retiré', remplacee: 'Remplacé' };

export default function BulletinsPanel() {
  const { can } = useAuth();
  const list = useData(() => api('/population/bulletins'), []);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const act = async (fn: () => Promise<any>, ok: (r: any) => string) => { setErr(null); setMsg(''); try { setMsg(ok(await fn())); list.reload(); } catch (e) { setErr(e); } };
  return (
    <div className="space-y-3">
      <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
        Le bulletin est préparé automatiquement chaque jour à partir de la carte de danger météorologique (FWI) : niveau de chaque wilaya = classe atteinte par au moins 10 % de son territoire.
        Il n'est <b>visible du public qu'après validation</b> ; les wilayas au niveau « Élevé » ou plus reçoivent alors une notification avec les conseils adaptés.
        Ce n'est pas une prévision (météo observée du jour) et les seuils de classes ne sont pas calibrés pour l'Algérie.
      </div>
      <ErrorMsg error={err} />
      {msg && <div className="rounded border border-green-200 bg-green-50 px-2 py-1 text-sm text-green-800">{msg}</div>}
      <div className="flex justify-end">{can('notices.create') && <Button size="sm" variant="secondary" onClick={() => act(() => api('/population/bulletins/generate', { body: {} }), (r) => (r.deja ? 'Bulletin déjà préparé pour la dernière carte.' : 'Bulletin préparé : en attente de validation.'))}>Préparer depuis la dernière carte de danger</Button>}</div>
      <Card title="Bulletins de danger">
        {!list.data?.length ? <Empty>Aucun bulletin (calculer le FWI et la carte de danger : page Risque &amp; IA).</Empty> : list.data.map((b: any) => {
          const lv = b.niveaux.filter((z: any) => z.niveau != null);
          const counts = DANGER_LEVELS_FR.map((_, i) => lv.filter((z: any) => z.niveau === i).length);
          return (
            <div key={b.id} className="border-b py-2 last:border-0">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-semibold">{String(b.valid_date).slice(0, 10)}</span>
                <span className={cx('rounded px-1.5 py-0.5 text-xs', b.status === 'publiee' ? 'bg-green-100 text-green-800' : b.status === 'attente_validation' ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-600')}>{STATUS[b.status]}</span>
                <DemoTag show={b.is_demo} />
                <span className="flex gap-1 text-xs">{counts.map((n, i) => n > 0 && <span key={i} className="rounded px-1.5 py-0.5 text-white" style={{ background: DANGER_COLORS[i] }}>{DANGER_LEVELS_FR[i]} : {n}</span>)}</span>
                <span className="ms-auto flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setOpen(open === b.id ? null : b.id)}>{open === b.id ? 'Masquer' : 'Détail'}</Button>
                  {b.status === 'attente_validation' && can('notices.approve') && <>
                    <Button size="sm" onClick={() => act(() => api(`/population/bulletins/${b.id}/approve`, { method: 'POST' }), (r) => `Publié : ${r.delivery.messages} message(s) de vigilance, push ${r.delivery.push} (${r.delivery.destinataires} téléphone(s)).`)}>Valider et publier</Button>
                    <Button size="sm" variant="secondary" onClick={() => { const reason = window.prompt('Motif du rejet'); if (reason) act(() => api(`/population/bulletins/${b.id}/reject`, { body: { reason } }), () => 'Rejeté.'); }}>Rejeter</Button>
                  </>}
                </span>
              </div>
              {b.status === 'publiee' && <div className="text-xs text-gray-500">Validé par {b.approved_by_name} le {fmtDate(b.approved_at)}{b.delivery && ` · ${b.delivery.messages} message(s), push ${b.delivery.push}`}</div>}
              {open === b.id && (
                <div className="mt-2">
                  <p className="mb-1 text-xs text-gray-500">{b.methode}</p>
                  <div className="grid grid-cols-2 gap-x-4 text-xs sm:grid-cols-3 lg:grid-cols-4">
                    {b.niveaux.map((z: any) => (
                      <div key={z.code} className="flex items-center gap-1.5 py-0.5">
                        <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: z.niveau == null ? '#d1d5db' : DANGER_COLORS[z.niveau] }} />
                        <span className="w-6 text-gray-500">{String(z.code).padStart(2, '0')}</span><span className="flex-1 truncate">{z.nom}</span>
                        <span>{z.niveau == null ? 'non évalué' : DANGER_LEVELS_FR[z.niveau]}</span>{z.fwi_stat != null && <span className="text-gray-400">({z.fwi_stat})</span>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </Card>
    </div>
  );
}
