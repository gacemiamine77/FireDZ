/**
 * Images d'une mission drone (v0.24) : flux vidéo en direct pendant le vol, photos du drone et de l'application,
 * et — si le télépilote a rendu un constat — la décision de la wilaya (confirmer / infirmer / nouvelle vérification).
 */
import { useEffect, useRef, useState } from 'react';
import { api, getToken, protectedMediaUrl } from '../../services/api';
import { useAuth } from '../../services/auth';
import { useRealtime } from '../../services/realtime';
import { Button, cx, ErrorMsg, fmtDate, inputCls, useData } from '../../components/ui';

const CONSTAT: Record<string, string> = { feu_confirme: 'FEU VU', pas_de_feu: 'Pas de feu', indetermine: 'Indéterminé' };

function Live({ code }: { code: string }) {
  const [frame, setFrame] = useState<{ url: string; ts: string; sim: boolean } | null>(null);
  const [msg, setMsg] = useState('');
  const last = useRef<string | null>(null);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const r = await fetch(`/api/telemetry/drones/${encodeURIComponent(code)}/frame`, { headers: { Authorization: `Bearer ${getToken()}` }, cache: 'no-store' });
        if (r.ok) {
          const ts = r.headers.get('x-frame-time') ?? '';
          if (ts !== last.current) {
            last.current = ts;
            const url = URL.createObjectURL(await r.blob());
            setFrame((old) => { if (old) URL.revokeObjectURL(old.url); return { url, ts, sim: r.headers.get('x-simulated') === 'true' }; });
          }
          setMsg('');
        } else setMsg(r.status === 404 ? 'Aucun flux vidéo reçu de ce drone (la passerelle du poste de pilotage n\'envoie pas d\'images).' : `Erreur ${r.status}`);
      } catch { setMsg('Plateforme injoignable'); }
      if (!stop) setTimeout(tick, 1000);
    };
    tick();
    return () => { stop = true; };
  }, [code]);
  const age = frame ? (Date.now() - Date.parse(frame.ts)) / 1000 : null;
  return (
    <div className="relative flex aspect-video max-h-72 items-center justify-center overflow-hidden rounded bg-gray-900">
      {frame ? <img src={frame.url} alt="Flux vidéo du drone" className="h-full w-full object-contain" /> : <span className="px-3 text-center text-xs text-gray-300">{msg || 'En attente du flux…'}</span>}
      {frame && <span className={cx('absolute left-2 top-2 rounded px-1.5 py-0.5 text-[11px] font-semibold text-white', age! < 5 ? 'bg-red-600' : 'bg-gray-600')}>
        {age! < 5 ? '● DIRECT' : `il y a ${Math.round(age!)} s`}{frame.sim ? ' · SIMULATION' : ''}</span>}
    </div>
  );
}

function Photo({ p, onOpen }: { p: any; onOpen: (url: string) => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const [lost, setLost] = useState(false);
  useEffect(() => { protectedMediaUrl(p.url.replace(/^\/api/, '')).then(setUrl).catch(() => setLost(true)); }, [p.url]);
  return (
    <button type="button" className="relative h-24 w-32 overflow-hidden rounded border bg-gray-100 text-left" onClick={() => url && onOpen(url)} title={fmtDate(p.taken_at, true)}>
      {url ? <img src={url} alt="" className="h-full w-full object-cover" /> : <span className="p-1 text-[10px] text-gray-500">{lost ? 'Photo perdue (redémarrage du serveur)' : '…'}</span>}
      <span className="absolute bottom-0 left-0 right-0 bg-black/55 px-1 text-[10px] text-white">
        {p.src === 'drone' ? (p.thermal ? 'drone · thermique' : 'drone') : `appli · ${p.par ?? ''}`}{p.simulated ? ' · SIM' : ''}
      </span>
    </button>
  );
}

export default function MissionImages({ mission, onDecided }: { mission: any; onDecided?: () => void }) {
  const { can } = useAuth();
  const data = useData(() => api<any>(`/missions/${mission.id}/images`), [mission.id]);
  useRealtime(['mission:media', 'mission:upsert'], (_e, p: any) => { if (!p?.id || p.id === mission.id) data.reload(); });
  const [big, setBig] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const decide = async (decision: 'confirmer' | 'infirmer' | 'reverifier') => {
    setErr(null); setBusy(true);
    try { await api(`/missions/${mission.id}/constat`, { body: { decision, commentaire: comment || undefined } }); onDecided?.(); data.reload(); }
    catch (e) { setErr(e); } finally { setBusy(false); }
  };
  const pending = mission.constat_statut === 'a_valider';
  return (
    <div className="space-y-2">
      {pending && (
        <div className="rounded-md border-2 border-amber-400 bg-amber-50 p-2.5 text-sm">
          <div className="font-semibold">Constat du télépilote{mission.telepilote_nom ? ` (${mission.telepilote_nom})` : ''} : <span className={mission.result === 'feu_confirme' ? 'text-red-700' : ''}>{CONSTAT[mission.result] ?? mission.result}</span></div>
          {mission.result_comment && <div className="text-xs text-gray-700">« {mission.result_comment} »</div>}
          {can('alerts.update_status') ? (
            <>
              <p className="mt-1 text-xs text-gray-700">Regardez les photos ci-dessous, puis décidez. La décision vous appartient et est tracée ; elle peut différer du constat.</p>
              <input className={cx(inputCls, 'mt-1')} placeholder="Commentaire (obligatoire pour infirmer ou demander une nouvelle vérification)" value={comment} onChange={(e) => setComment(e.target.value)} />
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" variant="danger" disabled={busy} onClick={() => decide('confirmer')}>Confirmer l'incendie</Button>
                <Button size="sm" variant="secondary" disabled={busy || comment.trim().length < 5} onClick={() => decide('infirmer')}>Infirmer</Button>
                <Button size="sm" variant="ghost" disabled={busy || comment.trim().length < 5} onClick={() => decide('reverifier')}>Nouvelle vérification</Button>
              </div>
            </>
          ) : <p className="mt-1 text-xs text-gray-600">En attente de la décision du responsable de wilaya ou du centre.</p>}
          <ErrorMsg error={err} />
        </div>
      )}
      {mission.constat_statut === 'valide' && (
        <div className="text-xs text-gray-700">Décision de la wilaya : <b>{({ confirmer: 'incendie confirmé', infirmer: 'alerte infirmée', reverifier: 'nouvelle vérification demandée' } as any)[mission.constat_decision]}</b>
          {mission.constat_valide_at ? ` le ${fmtDate(mission.constat_valide_at)}` : ''}{mission.constat_motif ? ` – ${mission.constat_motif}` : ''}</div>
      )}
      <ErrorMsg error={data.error} />
      {data.data?.en_vol && data.data.drone && <Live code={data.data.drone} />}
      <div>
        <div className="mb-1 text-xs font-semibold text-gray-600">Photos de la mission ({data.data?.photos?.length ?? 0})</div>
        {data.data?.photos?.length === 0 && <p className="text-xs text-gray-500">Aucune photo reçue pour l'instant : elles arrivent de la passerelle du poste de pilotage ou de l'application Drones.</p>}
        <div className="flex flex-wrap gap-2">{data.data?.photos?.map((p: any) => <Photo key={`${p.src}${p.id}`} p={p} onOpen={setBig} />)}</div>
      </div>
      {big && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" onClick={() => setBig(null)}>
          <img src={big} alt="" className="max-h-[85vh] max-w-full rounded" />
        </div>
      )}
    </div>
  );
}
