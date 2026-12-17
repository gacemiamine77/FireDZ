import { useEffect, useState, type ReactNode } from 'react';
import { ALERT_STATUS_LABELS, SOURCE_LABELS, type AlertStatus, type PriorityLevel, type SourceType } from '@fdz/shared';
import { getLang } from '../i18n/runtime';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

export function Card({ title, actions, children, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx('rounded-lg border border-gray-200 bg-white shadow-sm', className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-2.5">
          <h2 className="text-sm font-semibold text-gray-800">{title}</h2>
          <div className="flex items-center gap-2">{actions}</div>
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

export function Button({ variant = 'primary', size = 'md', className, ...p }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost'; size?: 'sm' | 'md' }) {
  const v = {
    primary: 'bg-forest-700 text-white hover:bg-forest-800 disabled:bg-gray-300',
    secondary: 'border border-gray-300 bg-white text-gray-800 hover:bg-gray-50 disabled:text-gray-400',
    danger: 'bg-red-700 text-white hover:bg-red-800 disabled:bg-gray-300',
    ghost: 'text-gray-700 hover:bg-gray-100',
  }[variant];
  return <button {...p} className={cx('inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition disabled:cursor-not-allowed', size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3.5 py-2 text-sm', v, className)} />;
}

export const inputCls = 'w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm focus:border-forest-600 focus:outline-none focus:ring-1 focus:ring-forest-600';

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block text-sm">
      <span className="mb-1 block text-xs font-medium text-gray-600">{label}</span>
      {children}
      {hint && <span className="mt-0.5 block text-xs text-gray-500">{hint}</span>}
    </label>
  );
}

const LEVEL_CLS: Record<PriorityLevel, string> = {
  basse: 'bg-gray-100 text-gray-700 ring-gray-300',
  moyenne: 'bg-amber-50 text-amber-800 ring-amber-300',
  haute: 'bg-orange-100 text-orange-800 ring-orange-400',
  critique: 'bg-red-600 text-white ring-red-700',
};
export const LEVEL_COLORS: Record<PriorityLevel, string> = { basse: '#6b7280', moyenne: '#d97706', haute: '#ea580c', critique: '#dc2626' };

export function PriorityBadge({ level, score }: { level: PriorityLevel; score?: number }) {
  return (
    <span className={cx('inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-semibold ring-1 ring-inset', LEVEL_CLS[level])}>
      {level.toUpperCase()}{score !== undefined && <span className="font-mono">{Math.round(score)}</span>}
    </span>
  );
}

const STATUS_CLS: Partial<Record<AlertStatus, string>> = {
  nouvelle: 'bg-sky-50 text-sky-800', attente_verification: 'bg-amber-50 text-amber-800', en_verification: 'bg-violet-50 text-violet-800',
  confirmee: 'bg-orange-100 text-orange-900', incendie_actif: 'bg-red-100 text-red-800', incendie_maitrise: 'bg-emerald-50 text-emerald-800',
  non_confirmee: 'bg-gray-100 text-gray-600', faux_signalement: 'bg-gray-100 text-gray-500 line-through', cloturee: 'bg-gray-100 text-gray-500',
};
export function StatusBadge({ status }: { status: AlertStatus }) {
  return <span className={cx('rounded px-1.5 py-0.5 text-xs font-medium', STATUS_CLS[status])}>{ALERT_STATUS_LABELS[status]?.fr ?? status}</span>;
}

export function SourceChip({ s }: { s: SourceType }) {
  return <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-700">{SOURCE_LABELS[s] ?? s}</span>;
}

export function DemoTag({ show = true }: { show?: boolean }) {
  if (!show) return null;
  return <span title="Donnée fictive de démonstration" className="rounded border border-dashed border-purple-400 px-1 text-[10px] font-semibold uppercase text-purple-700">démo</span>;
}

export function Modal({ open, title, onClose, children, wide }: { open: boolean; title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4" onMouseDown={onClose}>
      <div className={cx('mt-10 w-full rounded-lg bg-white shadow-xl', wide ? 'max-w-3xl' : 'max-w-lg')} onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h3 className="font-semibold">{title}</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-800" aria-label="Fermer">✕</button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  );
}

export function ErrorMsg({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{(error as Error).message ?? String(error)}</div>;
}

/** Locale d'affichage des dates : chiffres latins dans les deux langues (usage algérien). */
export function dateLocale() {
  return getLang() === 'ar' ? 'ar-DZ-u-nu-latn' : 'fr-DZ';
}

export function fmtDate(d?: string | Date | null, withSeconds = false) {
  if (!d) return '—';
  const x = new Date(d);
  return x.toLocaleString(dateLocale(), { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(withSeconds ? { second: '2-digit' } : {}) });
}

export function ago(d?: string | Date | null) {
  if (!d) return '—';
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  const ar = getLang() === 'ar';
  if (s < 60) return ar ? 'الآن' : 'à l\'instant';
  if (s < 3600) return ar ? `منذ ${Math.round(s / 60)} د` : `il y a ${Math.round(s / 60)} min`;
  if (s < 86400) return ar ? `منذ ${Math.round(s / 3600)} سا` : `il y a ${Math.round(s / 3600)} h`;
  return ar ? `منذ ${Math.round(s / 86400)} يوم` : `il y a ${Math.round(s / 86400)} j`;
}

/** Hook de chargement de données avec rechargement manuel. */
export function useData<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    fn().then((d) => alive && (setData(d), setError(null))).catch((e) => alive && setError(e)).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [...deps, tick]);
  return { data, error, loading, reload: () => setTick((t) => t + 1), setData };
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="py-8 text-center text-sm text-gray-500">{children}</div>;
}
