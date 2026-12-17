/**
 * Sauvegarde, réinitialisation et restauration des données (administrateur national).
 * Réinitialiser exige : un aperçu, une sauvegarde préalable TÉLÉCHARGÉE, la phrase RÉINITIALISER et le mot de passe.
 */
import { useState } from 'react';
import { api, getToken } from '../../services/api';
import { useAuth } from '../../services/auth';
import { Button, Card, cx, Empty, ErrorMsg, Field, dateLocale, fmtDate, inputCls, useData } from '../../components/ui';

const TYPE_LABEL: Record<string, string> = { manuelle: 'manuelle', avant_reinitialisation: 'avant réinitialisation', avant_restauration: 'avant restauration (sécurité)' };
const TABLES: Record<string, string> = {
  alerts: 'alertes', alert_observations: 'observations d\'alerte', fires: 'incendies', fire_perimeters: 'périmètres', simulations: 'simulations',
  weather_observations: 'observations météo', weather_forecasts: 'prévisions météo', fwi_daily: 'FWI observé', fwi_forecast: 'FWI prévu',
  risk_maps: 'cartes', risk_bulletins: 'bulletins', notifications: 'notifications', weather_stations: 'stations météo', lookout_posts: 'postes de vigie',
  cameras: 'caméras', drones: 'drones', intervention_units: 'moyens de lutte', forest_massifs: 'massifs', sensitive_sites: 'enjeux', water_points: 'points d\'eau',
  assembly_points: 'points de rassemblement', restricted_airspace: 'espace aérien', satellite_detections: 'détections satellitaires', users: 'comptes',
  verification_missions: 'missions', safety_orders: 'consignes', public_reports: 'signalements citoyens', propagation_events: 'relances de simulation',
};
const tl = (t: string) => TABLES[t] ?? t;
const size = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} Mo` : `${Math.max(1, Math.round(n / 1e3))} ko`);

async function download(b: any) {
  const r = await fetch(`/api/admin/donnees/sauvegardes/${b.id}/fichier`, { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a');
  a.href = url; a.download = b.fichier; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export default function DataPanel() {
  const list = useData(() => api('/admin/donnees/sauvegardes'), []);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const make = async () => {
    setBusy(true); setErr(null);
    try { const b = await api('/admin/donnees/sauvegardes', { body: {} }); list.reload(); await download(b); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <div className="space-y-4">
      <div className="rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
        Une sauvegarde contient <b>toutes</b> les données, y compris les comptes (mots de passe chiffrés) et les identifiants des fournisseurs : conservez le fichier en lieu sûr.
        Sur un hébergement comme Render, le disque du serveur est effacé à chaque redéploiement : <b>téléchargez toujours le fichier</b>.
      </div>
      <Card title="Sauvegardes" actions={<Button size="sm" disabled={busy} onClick={make}>{busy ? 'Sauvegarde…' : 'Créer et télécharger une sauvegarde'}</Button>}>
        <ErrorMsg error={err ?? list.error} />
        {!list.data?.sauvegardes?.length ? <Empty>Aucune sauvegarde.</Empty> : (
          <table className="w-full text-xs"><thead><tr className="border-b text-left text-gray-500"><th className="py-1">Date</th><th>Type</th><th>Par</th><th>Lignes</th><th>Taille</th><th /></tr></thead>
            <tbody>{list.data.sauvegardes.map((b: any) => (
              <tr key={b.id} className="border-b border-gray-100">
                <td className="py-1">{fmtDate(b.created_at)}</td><td>{TYPE_LABEL[b.type] ?? b.type}{b.note ? ` – ${b.note}` : ''}</td><td>{b.cree_par ?? '—'}</td>
                <td>{b.lignes.toLocaleString(dateLocale())}</td><td>{size(b.taille)}</td>
                <td className="text-right">{b.present ? <Button size="sm" variant="ghost" onClick={() => download(b).catch(setErr)}>Télécharger</Button> : <span className="text-gray-400">fichier absent du serveur</span>}</td>
              </tr>))}</tbody></table>)}
      </Card>
      <ResetCard onDone={() => list.reload()} />
      <RestoreCard backups={list.data?.sauvegardes ?? []} onDone={() => list.reload()} />
    </div>
  );
}

function ResetCard({ onDone }: { onDone: () => void }) {
  const { logout } = useAuth() as any;
  const [o, setO] = useState({ mode: 'demo' as 'demo' | 'zero', moyens: false, comptes_demo: false });
  const [preview, setPreview] = useState<any>(null);
  const [bk, setBk] = useState<any>(null);
  const [downloaded, setDownloaded] = useState(false);
  const [kept, setKept] = useState(false);
  const [phrase, setPhrase] = useState('');
  const [pwd, setPwd] = useState('');
  const [done, setDone] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const change = (p: Partial<typeof o>) => { setO({ ...o, ...p }); setPreview(null); setBk(null); setDownloaded(false); setKept(false); setDone(null); };
  const step = async (fn: () => Promise<void>) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(e); } finally { setBusy(false); } };
  const total = preview ? Object.values(preview.tables as Record<string, number>).reduce((a, n) => a + n, 0) : 0;
  const real = preview ? Object.values(preview.lignes_reelles_liees as Record<string, number>).reduce((a, n) => a + n, 0) : 0;
  return (
    <Card title="Réinitialiser les données">
      <div className="space-y-3 text-sm">
        <div className="grid gap-2 md:grid-cols-2">
          {([['demo', 'Retirer les données de démonstration', 'Supprime tout ce qui est marqué « démo » (et ce qui en dépend). Les données réelles sont conservées. À faire avant la mise en service.'],
            ['zero', 'Repartir de zéro', 'Vide les alertes, incendies (y compris la base historique), observations, prévisions, simulations, cartes, missions, consignes, notifications. Conserve comptes, paramètres, clés d\'API, limites administratives et journal d\'audit.']] as const).map(([k, l, h]) => (
            <label key={k} className={cx('cursor-pointer rounded border p-2', o.mode === k ? 'border-forest-700 bg-forest-50' : 'border-gray-200')}>
              <div className="flex items-center gap-2 font-semibold"><input type="radio" checked={o.mode === k} onChange={() => change({ mode: k, moyens: false })} />{l}</div>
              <p className="mt-1 text-xs text-gray-600">{h}</p>
            </label>))}
        </div>
        {o.mode === 'zero' && <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={o.moyens} onChange={(e) => change({ moyens: e.target.checked })} />Vider aussi les moyens et référentiels métier (stations, vigies, caméras, drones, moyens de lutte, massifs, enjeux, points d'eau, espace aérien, points de rassemblement, MNT, modèles d'apprentissage)</label>}
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={o.comptes_demo} onChange={(e) => change({ comptes_demo: e.target.checked })} />Supprimer aussi les comptes de démonstration (il faut être connecté avec un compte administrateur réel)</label>

        <div className="rounded border p-2">
          <div className="mb-1 text-xs font-semibold">1. Aperçu (rien n'est modifié)</div>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => step(async () => setPreview(await api('/admin/donnees/reinitialisation/apercu', { body: o })))}>Calculer ce qui serait supprimé</Button>
          {preview && <div className="mt-2 text-xs">
            <b>{total.toLocaleString(dateLocale())} ligne(s)</b> seraient supprimées : {Object.entries(preview.tables).sort((a: any, b: any) => b[1] - a[1]).map(([t, n]: any) => `${tl(t)} ${n}`).join(' · ')}
            {real > 0 && <p className="mt-1 font-semibold text-red-700">Attention : {real} ligne(s) RÉELLES liées à des données de démonstration seraient aussi supprimées ({Object.entries(preview.lignes_reelles_liees).map(([t, n]: any) => `${tl(t)} ${n}`).join(', ')}).</p>}
            {preview.avertissements.map((a: string, i: number) => <p key={i} className="text-amber-700">{a}</p>)}
          </div>}
        </div>

        <div className={cx('rounded border p-2', !preview && 'opacity-50')}>
          <div className="mb-1 text-xs font-semibold">2. Sauvegarde préalable obligatoire</div>
          <Button size="sm" variant="secondary" disabled={busy || !preview || !!bk} onClick={() => step(async () => {
            const b = await api('/admin/donnees/reinitialisation/sauvegarde', { body: { mode: o.mode } });
            setBk(b); onDone(); await download(b); setDownloaded(true);
          })}>Sauvegarder et télécharger</Button>
          {bk && <div className="mt-2 space-y-1 text-xs">
            <p>Fichier : <code>{bk.fichier}</code> ({size(bk.taille)}) {downloaded ? '– téléchargé' : ''} <button className="text-forest-700 underline" onClick={() => download(bk).then(() => setDownloaded(true)).catch(setErr)}>télécharger à nouveau</button></p>
            <label className="flex items-center gap-2"><input type="checkbox" checked={kept} onChange={(e) => setKept(e.target.checked)} />J'ai vérifié que le fichier est enregistré sur mon ordinateur (ou un support sûr)</label>
          </div>}
        </div>

        <div className={cx('rounded border border-red-300 p-2', !(bk && kept) && 'opacity-50')}>
          <div className="mb-1 text-xs font-semibold text-red-800">3. Confirmation</div>
          <div className="grid gap-2 md:grid-cols-3">
            <Field label="Tapez RÉINITIALISER"><input className={inputCls} disabled={!(bk && kept)} value={phrase} onChange={(e) => setPhrase(e.target.value)} /></Field>
            <Field label="Votre mot de passe"><input type="password" className={inputCls} disabled={!(bk && kept)} value={pwd} onChange={(e) => setPwd(e.target.value)} /></Field>
            <div className="flex items-end"><Button disabled={busy || !(bk && kept) || phrase !== 'RÉINITIALISER' || !pwd} className="bg-red-700 hover:bg-red-800" onClick={() => step(async () => {
              const r = await api('/admin/donnees/reinitialisation', { body: { ...o, sauvegarde_id: bk.id, confirmation: phrase, mot_de_passe: pwd } });
              setDone(r); setPhrase(''); setPwd(''); setBk(null); setPreview(null); setKept(false); onDone();
            })}>Réinitialiser maintenant</Button></div>
          </div>
        </div>
        <ErrorMsg error={err} />
        {done && <div className="rounded bg-green-50 p-2 text-xs text-green-800">
          Réinitialisation faite : {Object.values(done.tables as Record<string, number>).reduce((a, n) => a + n, 0).toLocaleString(dateLocale())} ligne(s) supprimée(s). Sauvegarde préalable : <code>{done.sauvegarde}</code>.
          {o.comptes_demo && <> Les comptes de démonstration ont été supprimés. <button className="underline" onClick={() => logout?.()}>Se reconnecter</button></>}
        </div>}
      </div>
    </Card>
  );
}

function RestoreCard({ backups, onDone }: { backups: any[]; onDone: () => void }) {
  const [src, setSrc] = useState<string>('');
  const [file, setFile] = useState<File | null>(null);
  const [phrase, setPhrase] = useState('');
  const [pwd, setPwd] = useState('');
  const [res, setRes] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true); setErr(null); setRes(null);
    try {
      const fd = new FormData();
      if (file) fd.append('file', file); else fd.append('sauvegarde_id', src);
      fd.append('confirmation', phrase); fd.append('mot_de_passe', pwd);
      setRes(await api('/admin/donnees/restauration', { form: fd })); setPhrase(''); setPwd(''); onDone();
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <Card title="Restaurer une sauvegarde">
      <div className="space-y-2 text-sm">
        <p className="text-xs text-gray-600">Remplace <b>toutes</b> les données par celles de la sauvegarde. Une sauvegarde de sécurité de l'état actuel est faite automatiquement avant.
          Seule une sauvegarde de la même version de la plateforme est acceptée. En cas d'erreur, rien n'est modifié.</p>
        <div className="grid gap-2 md:grid-cols-2">
          <Field label="Sauvegarde du serveur"><select className={inputCls} value={src} onChange={(e) => { setSrc(e.target.value); setFile(null); }}>
            <option value="">—</option>{backups.filter((b) => b.present).map((b) => <option key={b.id} value={b.id}>{fmtDate(b.created_at)} – {TYPE_LABEL[b.type]}</option>)}</select></Field>
          <Field label="… ou un fichier téléchargé (.json.gz)"><input type="file" accept=".gz" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setSrc(''); }} /></Field>
          <Field label="Tapez RESTAURER"><input className={inputCls} value={phrase} onChange={(e) => setPhrase(e.target.value)} /></Field>
          <Field label="Votre mot de passe"><input type="password" className={inputCls} value={pwd} onChange={(e) => setPwd(e.target.value)} /></Field>
        </div>
        <Button disabled={busy || (!src && !file) || phrase !== 'RESTAURER' || !pwd} onClick={go}>{busy ? 'Restauration…' : 'Restaurer'}</Button>
        <ErrorMsg error={err} />
        {res && <div className="rounded bg-green-50 p-2 text-xs text-green-800">Restauration faite (sauvegarde du {fmtDate(res.sauvegarde_du)}). Sauvegarde de sécurité de l'état précédent : <code>{res.sauvegarde_de_securite}</code>. Rechargez la page ; si votre compte n'existait pas dans la sauvegarde, reconnectez-vous avec un compte qu'elle contient.</div>}
      </div>
    </Card>
  );
}
