/** Registre des moyens de lutte (CCF, colonnes mobiles, équipes, patrouilles, moyens aériens…). */
import { useState, type FormEvent } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../services/auth';
import WilayaHint from '../../components/WilayaHint';
import { Button, Card, DemoTag, Empty, ErrorMsg, Field, dateLocale, fmtDate, inputCls, Modal, useData } from '../../components/ui';
import { UNIT_STATUS_COLORS } from '../../maps/catalog';

export const UNIT_TYPES: Record<string, string> = {
  ccf: 'Camion-citerne feux de forêts (CCF)', colonne_mobile: 'Colonne mobile', premiere_intervention: 'Équipe de première intervention',
  patrouille: 'Patrouille de surveillance', helicoptere: 'Hélicoptère bombardier d\'eau', avion_bombardier: 'Avion bombardier d\'eau', engin: 'Engin de terrassement',
};
export const UNIT_STATUS: Record<string, string> = { disponible: 'Disponible', prepositionne: 'Prépositionné', engage: 'Engagé', indisponible: 'Indisponible' };

export function UnitStatus({ s }: { s: string }) {
  return <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: UNIT_STATUS_COLORS[s] ?? '#6b7280' }} />{UNIT_STATUS[s] ?? s}</span>;
}

export default function UnitsPanel() {
  const { can } = useAuth();
  const units = useData(() => api<any[]>('/prevention/units'), []);
  const [type, setType] = useState('');
  const [statut, setStatut] = useState('');
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState<any | null>(null);
  const { user } = useAuth();
  const wilayaAccount = can('referentiels.wilaya') && !can('referentiels.manage');
  const mine = (u: any) => !wilayaAccount || u.wilaya_code === user?.wilayaCode;
  const [err, setErr] = useState<unknown>(null);
  const rows = (units.data ?? []).filter((u) => (!type || u.type === type) && (!statut || u.statut === statut));
  const counts: Record<string, number> = {};
  for (const u of units.data ?? []) counts[u.statut] = (counts[u.statut] ?? 0) + 1;
  const setStatus = async (u: any, s: string) => {
    setErr(null);
    try { await api(`/prevention/units/${u.id}`, { method: 'PATCH', body: { statut: s } }); units.reload(); } catch (e) { setErr(e); }
  };
  const remove = async (u: any) => {
    if (!confirm(`Supprimer ${u.code} du registre ?`)) return;
    try { await api(`/prevention/units/${u.id}`, { method: 'DELETE' }); units.reload(); } catch (e) { setErr(e); }
  };
  return (
    <Card title={<>Moyens de lutte <span className="font-normal text-gray-500">({units.data?.length ?? '…'})</span></>}
      actions={can('units.manage') && <Button size="sm" onClick={() => setOpen(true)}>+ Nouveau moyen</Button>}>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
        <select className={inputCls + ' !w-auto'} value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">Tous les types</option>{Object.entries(UNIT_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select className={inputCls + ' !w-auto'} value={statut} onChange={(e) => setStatut(e.target.value)}>
          <option value="">Tous les statuts</option>{Object.entries(UNIT_STATUS).map(([k, v]) => <option key={k} value={k}>{v} ({counts[k] ?? 0})</option>)}
        </select>
        <span className="text-gray-500">« Engagé » se gère depuis <b>Incendies en cours</b> ; « Prépositionné » depuis un plan validé.</span>
      </div>
      <ErrorMsg error={err ?? units.error} />
      {!rows.length ? <Empty>{units.loading ? 'Chargement…' : 'Aucun moyen enregistré.'}</Empty> : (
        <div className="max-h-[60vh] overflow-auto">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-gray-50 text-left text-gray-500"><tr>
              <th className="px-2 py-1.5">Code</th><th className="px-2">Nom</th><th className="px-2">Type</th><th className="px-2">Organisme</th><th className="px-2">Statut</th>
              <th className="px-2">Base</th><th className="px-2">Affectation</th><th className="px-2 text-right">Effectif</th><th className="px-2 text-right">Eau (L)</th><th className="px-2 text-right">Vitesse</th><th className="px-2">Position du</th><th />
            </tr></thead>
            <tbody>{rows.map((u) => (
              <tr key={u.id} className="border-t border-gray-100">
                <td className="px-2 py-1 font-mono">{u.code} <DemoTag show={u.is_demo} /></td>
                <td className="px-2">{u.nom}</td><td className="px-2">{u.type_label}</td><td className="px-2">{u.organisme}</td>
                <td className="px-2"><UnitStatus s={u.statut} /></td>
                <td className="px-2">{u.base_nom ?? '—'}{u.wilaya && <span className="text-gray-400"> · {u.wilaya}</span>}</td>
                <td className="px-2">{u.fire_code ? <a className="text-red-700 underline" href={`/suivi/${u.fire_id}`}>{u.fire_code}</a> : u.plan_reference ?? '—'}</td>
                <td className="px-2 text-right">{u.effectif ?? '—'}</td><td className="px-2 text-right">{u.capacite_eau_l?.toLocaleString(dateLocale()) ?? '—'}</td>
                <td className="px-2 text-right">{u.vitesse_kmh ? `${Math.round(u.vitesse_kmh)} km/h` : 'défaut'}</td>
                <td className="px-2 text-gray-500">{fmtDate(u.position_at)}</td>
                <td className="whitespace-nowrap px-2 text-right">
                  {can('units.manage') && mine(u) && <Button size="sm" variant="ghost" onClick={() => setEdit(u)}>Modifier</Button>}
                  {can('units.manage') && mine(u) && u.statut !== 'engage' && (u.statut === 'indisponible'
                    ? <Button size="sm" variant="ghost" onClick={() => setStatus(u, 'disponible')}>Rendre disponible</Button>
                    : <Button size="sm" variant="ghost" onClick={() => setStatus(u, 'indisponible')}>Indisponible</Button>)}
                  {can('units.manage') && mine(u) && u.statut !== 'engage' && <Button size="sm" variant="ghost" className="text-red-700" onClick={() => remove(u)}>✕</Button>}
                </td>
              </tr>))}
            </tbody>
          </table>
        </div>)}
      <CreateUnit open={open} onClose={() => setOpen(false)} onDone={() => { setOpen(false); units.reload(); }} />
      <CreateUnit open={!!edit} unit={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); units.reload(); }} />
    </Card>
  );
}

function CreateUnit({ open, unit, onClose, onDone }: { open: boolean; unit?: any; onClose: () => void; onDone: () => void }) {
  const fromUnit = (u: any) => Object.fromEntries(Object.entries({ code: u.code, nom: u.nom, type: u.type, organisme: u.organisme, base_nom: u.base_nom, base_lon: u.base_lon, base_lat: u.base_lat,
    effectif: u.effectif, capacite_eau_l: u.capacite_eau_l, vitesse_kmh: u.vitesse_kmh, telephone: u.telephone, commentaire: u.commentaire }).map(([k, v]) => [k, v == null ? '' : String(v)]));
  const [f, setF] = useState<Record<string, string>>(() => (unit ? fromUnit(unit) : { type: 'ccf', organisme: 'Protection civile' }));
  const [key, setKey] = useState<string | null>(unit?.id ?? null);
  if (unit && key !== unit.id) { setKey(unit.id); setF(fromUnit(unit)); }
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: string) => (e: any) => setF((x) => ({ ...x, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(null); setBusy(true);
    try {
      const body: any = { ...f };
      for (const k of ['effectif', 'capacite_eau_l', 'vitesse_kmh']) if (body[k] === '' || body[k] === undefined) body[k] = unit ? null : undefined;
      for (const k of ['base_lon', 'base_lat']) if (body[k] === '' || body[k] === undefined) delete body[k];
      for (const k of ['base_nom', 'telephone', 'commentaire']) if (unit && body[k] === '') body[k] = null;
      if (unit) await api(`/prevention/units/${unit.id}`, { method: 'PATCH', body });
      else await api('/prevention/units', { body });
      if (!unit) setF({ type: 'ccf', organisme: 'Protection civile' });
      onDone();
    } catch (x) { setErr(x); } finally { setBusy(false); }
  };
  return (
    <Modal open={open} title={unit ? `Modifier le moyen ${unit.code}` : 'Nouveau moyen de lutte'} onClose={onClose}>
      <form onSubmit={submit} className="grid grid-cols-2 gap-3">
        <Field label="Code (unique)"><input required className={inputCls} value={f.code ?? ''} onChange={set('code')} placeholder="CCF-15-03" /></Field>
        <Field label="Type"><select className={inputCls} value={f.type} onChange={set('type')}>{Object.entries(UNIT_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        <div className="col-span-2"><Field label="Nom"><input required className={inputCls} value={f.nom ?? ''} onChange={set('nom')} /></Field></div>
        <Field label="Organisme"><input required className={inputCls} value={f.organisme ?? ''} onChange={set('organisme')} /></Field>
        <Field label="Nom de la base"><input className={inputCls} value={f.base_nom ?? ''} onChange={set('base_nom')} placeholder="Unité secondaire de …" /></Field>
        <Field label="Longitude de la base"><input required type="number" step="any" className={inputCls} value={f.base_lon ?? ''} onChange={set('base_lon')} /></Field>
        <Field label="Latitude de la base"><input required type="number" step="any" className={inputCls} value={f.base_lat ?? ''} onChange={set('base_lat')} /></Field>
        <WilayaHint className="col-span-2" lat={f.base_lat} lon={f.base_lon} nom={`${f.nom ?? ''} ${f.base_nom ?? ''}`} />
        <Field label="Effectif"><input type="number" className={inputCls} value={f.effectif ?? ''} onChange={set('effectif')} /></Field>
        <Field label="Capacité en eau (L)"><input type="number" className={inputCls} value={f.capacite_eau_l ?? ''} onChange={set('capacite_eau_l')} /></Field>
        <Field label="Vitesse moyenne (km/h)" hint="Vide = valeur par défaut du type (paramètres de prévention)"><input type="number" className={inputCls} value={f.vitesse_kmh ?? ''} onChange={set('vitesse_kmh')} /></Field>
        <Field label="Téléphone"><input className={inputCls} value={f.telephone ?? ''} onChange={set('telephone')} /></Field>
        <div className="col-span-2"><ErrorMsg error={err} /></div>
        <div className="col-span-2 flex justify-end gap-2"><Button type="button" variant="secondary" onClick={onClose}>Annuler</Button><Button disabled={busy}>Enregistrer</Button></div>
      </form>
    </Modal>
  );
}
