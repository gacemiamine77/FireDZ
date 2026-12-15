/**
 * Caméra d'un drone : flux vidéo (images successives reçues de la passerelle), demande de photo
 * (visible ou thermique) et galerie. Les images issues d'un simulateur sont marquées « SIMULÉ ».
 */
import { useEffect, useRef, useState } from 'react';
import { api, getToken, protectedMediaUrl } from '../services/api';
import { useAuth } from '../services/auth';
import { useRealtime } from '../services/realtime';
import { Button, cx, ErrorMsg, fmtDate, Modal, useData } from '../components/ui';

const SimBadge = () => <span className="rounded bg-fuchsia-700 px-1.5 py-0.5 text-[10px] font-bold text-white">SIMULÉ</span>;
const REQ: Record<string, string> = { en_attente: 'en attente', transmise: 'transmise au drone', recue: 'reçue', expiree: 'expirée', annulee: 'annulée' };

function Thumb({ m, onOpen }: { m: any; onOpen: (url: string, m: any) => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => { let u: string | null = null; protectedMediaUrl(`/telemetry/media/${m.id}`).then((x) => { u = x; setUrl(x); }).catch(() => {}); return () => { if (u) URL.revokeObjectURL(u); }; }, [m.id]);
  return (
    <button className="relative overflow-hidden rounded border" onClick={() => url && onOpen(url, m)}>
      {url ? <img src={url} alt="" className="h-24 w-32 object-cover" /> : <div className="h-24 w-32 bg-gray-100" />}
      <div className="absolute left-1 top-1 flex gap-1">{m.simulated && <SimBadge />}{m.thermal && <span className="rounded bg-orange-600 px-1 text-[10px] text-white">IR</span>}</div>
      <div className="bg-white/80 px-1 text-[10px]">{fmtDate(m.taken_at)}</div>
    </button>
  );
}

export default function DroneCamera({ code, onClose }: { code: string; onClose: () => void }) {
  const { can } = useAuth();
  const info = useData(() => api(`/telemetry/drones/${code}/media`), [code]);
  const [live, setLive] = useState(true);
  const [frame, setFrame] = useState<{ url: string; ts: string; sim: boolean } | null>(null);
  const [frameErr, setFrameErr] = useState('');
  const [big, setBig] = useState<{ url: string; m: any } | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState('');
  const last = useRef<string | null>(null);
  useRealtime(['drone:media'], (_e, p: any) => { if (p?.drone === code) info.reload(); });

  // Flux : récupération de la dernière image toutes les 0,7 s tant que la fenêtre est ouverte
  useEffect(() => {
    if (!live) return;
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
          setFrameErr('');
        } else setFrameErr(r.status === 404 ? 'Aucun flux vidéo reçu de ce drone.' : `Erreur ${r.status}`);
      } catch { setFrameErr('Plateforme injoignable'); }
      if (!stop) setTimeout(tick, 700);
    };
    tick();
    return () => { stop = true; };
  }, [live, code]);

  const request = async (thermal: boolean) => {
    setErr(null);
    try { await api(`/telemetry/drones/${code}/photo-request`, { body: { thermal } }); setMsg(`Demande de photo ${thermal ? 'thermique' : 'visible'} envoyée : elle sera prise à la prochaine interrogation de la passerelle.`); info.reload(); }
    catch (e) { setErr(e); }
  };
  const age = frame ? (Date.now() - Date.parse(frame.ts)) / 1000 : null;

  return (
    <Modal open title={`Caméra – ${code}`} onClose={onClose} wide>
      <ErrorMsg error={err ?? info.error} />
      {msg && <div className="mb-2 rounded border border-green-200 bg-green-50 px-2 py-1 text-sm text-green-800">{msg}</div>}
      <div className="grid gap-3 lg:grid-cols-[1fr_300px]">
        <div>
          <div className="relative flex aspect-video items-center justify-center overflow-hidden rounded bg-gray-900">
            {frame ? <img src={frame.url} alt="Flux vidéo" className="h-full w-full object-contain" /> : <span className="text-sm text-gray-300">{frameErr || 'En attente du flux…'}</span>}
            {frame && (
              <div className="absolute left-2 top-2 flex items-center gap-2">
                {frame.sim && <SimBadge />}
                <span className={cx('rounded px-1.5 py-0.5 text-[11px] font-semibold text-white', age! < 5 ? 'bg-red-600' : 'bg-gray-600')}>{age! < 5 ? '● DIRECT' : `il y a ${Math.round(age!)} s`}</span>
              </div>
            )}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
            <Button size="sm" variant="secondary" onClick={() => setLive(!live)}>{live ? 'Pause du flux' : 'Reprendre le flux'}</Button>
            {can('missions.propose') && <>
              <Button size="sm" onClick={() => request(false)}>📷 Demander une photo</Button>
              <Button size="sm" variant="secondary" onClick={() => request(true)}>🌡️ Photo thermique</Button>
            </>}
            {info.data?.flux && <span className="text-xs text-gray-500">{info.data.flux.images} image(s) reçues</span>}
          </div>
          <p className="mt-1 text-xs text-gray-500">Flux à faible cadence (images successives envoyées par la passerelle, ~1 à 2 par seconde). Une vraie vidéo (RTSP/WebRTC) nécessite un serveur vidéo dédié.</p>
        </div>
        <div className="space-y-2">
          <div className="text-xs font-semibold text-gray-600">Demandes récentes</div>
          {(info.data?.demandes ?? []).slice(0, 6).map((r: any) => (
            <div key={r.id} className="text-xs">#{r.id} {r.thermal ? 'thermique' : 'visible'} – <b>{REQ[r.status] ?? r.status}</b> <span className="text-gray-500">{fmtDate(r.requested_at)}</span></div>
          ))}
        </div>
      </div>
      <div className="mt-3">
        <div className="mb-1 text-xs font-semibold text-gray-600">Photos ({info.data?.media?.length ?? 0})</div>
        <div className="flex flex-wrap gap-2">{(info.data?.media ?? []).map((m: any) => <Thumb key={m.id} m={m} onOpen={(url, mm) => setBig({ url, m: mm })} />)}</div>
      </div>
      {big && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" onClick={() => setBig(null)}>
          <div className="max-h-full max-w-5xl" onClick={(e) => e.stopPropagation()}>
            <img src={big.url} alt="" className="max-h-[80vh] rounded" />
            <div className="mt-1 flex items-center gap-2 text-sm text-white">{big.m.simulated && <SimBadge />} {fmtDate(big.m.taken_at)} · {big.m.lat != null ? `${Number(big.m.lat).toFixed(5)}, ${Number(big.m.lon).toFixed(5)}` : 'position inconnue'}
              {big.m.alt_m != null && ` · ${Math.round(big.m.alt_m)} m`}{big.m.heading_deg != null && ` · cap ${Math.round(big.m.heading_deg)}°`}
              <a href={big.url} download={`photo_${code}_${big.m.id}.jpg`} className="ms-auto underline">Télécharger</a></div>
          </div>
        </div>
      )}
    </Modal>
  );
}
