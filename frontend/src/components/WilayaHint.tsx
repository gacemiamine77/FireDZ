/**
 * Sous les champs de coordonnées : wilaya où tombe le point, pendant la saisie, et indices d'erreur fréquents
 * (longitude sans signe moins à l'ouest de Greenwich, latitude et longitude inversées, nom qui évoque une autre wilaya).
 */
import { useEffect, useState } from 'react';
import { api } from '../services/api';
import { cx } from './ui';

export default function WilayaHint({ lat, lon, nom, className }: { lat: unknown; lon: unknown; nom?: string; className?: string }) {
  const [r, setR] = useState<any>(null);
  const la = Number(String(lat ?? '').replace(',', '.')), lo = Number(String(lon ?? '').replace(',', '.'));
  const ok = String(lat ?? '').trim() !== '' && String(lon ?? '').trim() !== '' && Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180;
  useEffect(() => {
    if (!ok) { setR(null); return; }
    const t = setTimeout(() => {
      api('/resources/localiser', { params: { lat: la, lon: lo, ...(nom ? { nom } : {}) } }).then(setR).catch(() => setR(null));
    }, 400);
    return () => clearTimeout(t);
  }, [la, lo, nom, ok]);
  if (!ok || !r) return null;
  const warn = r.hors_territoire || r.avertissements?.length;
  return (
    <div className={cx('rounded px-2 py-1 text-xs', warn ? 'bg-amber-50 text-amber-900' : 'bg-green-50 text-green-900', className)} role="status">
      {r.hors_territoire ? <b>Point hors du territoire national</b> : <>Ce point est dans la wilaya <b>{r.wilaya} ({r.wilaya_code})</b>{r.approximatif ? ' (limites approximatives)' : ''}.</>}
      {r.avertissements?.map((a: string) => <div key={a} className="mt-0.5">⚠ {a}</div>)}
    </div>
  );
}
