import { ROUTE_ACCESS } from '../services/access';
import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { ROLE_LABELS } from '@fdz/shared';
import { useAuth } from '../services/auth';
import { useI18n, type I18nKey } from '../i18n';
import { api } from '../services/api';
import { beep, disconnectSocket, useRealtime } from '../services/realtime';
import { ago, cx } from './ui';
import ErrorBoundary from './ErrorBoundary';

const ICONS: Record<string, string> = {
  dashboard: 'M3 13h8V3H3v10zm0 8h8v-6H3v6zm10 0h8V11h-8v10zm0-18v6h8V3h-8z',
  map: 'M15 5.1 9 3 3 5v16l6-2.1 6 2.1 6-2V3l-6 2.1zM15 19l-6-2.1V5l6 2.1V19z',
  alerts: 'M12 22a2 2 0 0 0 2-2h-4a2 2 0 0 0 2 2zm6-6V11c0-3.1-1.6-5.6-4.5-6.3V4a1.5 1.5 0 0 0-3 0v.7C7.6 5.4 6 7.9 6 11v5l-2 2v1h16v-1l-2-2z',
  resources: 'M12 2 4 6v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V6l-8-4zm0 4a3 3 0 1 1 0 6 3 3 0 0 1 0-6z',
  risk: 'M3 3v18h18v-2H5V3H3zm4 12h2v-5H7v5zm4 0h2V7h-2v8zm4 0h2v-3h-2v3z',
  notices: 'M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-7 12h-2v-2h2v2zm0-4h-2V6h2v4z',
  fires: 'M13.5.7s.7 2.6.7 4.7c0 2-1.3 3.7-3.4 3.7S7.3 7.4 7.3 5.4l.1-.4A13.3 13.3 0 0 0 4 14a8 8 0 0 0 16 0C20 8.6 17.4 3.8 13.5.7zM11.7 19c-1.8 0-3.2-1.4-3.2-3.1 0-1.6 1-2.8 2.8-3.1 1.8-.4 3.6-1.2 4.6-2.6.4 1.3.6 2.7.6 4.1 0 2.6-2.1 4.7-4.8 4.7z',
  satellite: 'M5 2 2 5l4 4 3-3-4-4zm9.5 9.5-3 3 4 4 3-3-4-4zM8.5 8.5l-1 1 7 7 1-1-7-7zM18 13a5 5 0 0 1-5 5v2a7 7 0 0 0 7-7h-2zm4 0a9 9 0 0 1-9 9v2c6.1 0 11-4.9 11-11h-2z',
  occurrence: 'M12 2c1 3 4 5 4 9a4 4 0 0 1-8 0c0-2 1-3 2-4 0 2 1 3 2 3 0-3-1-5 0-8zM5 20h14v2H5z',
  forecast: 'M6.5 19a4.5 4.5 0 0 1-.42-8.98A6 6 0 0 1 17.7 8.5 5 5 0 0 1 17.5 19h-11zM12 2v2M4.2 5.2l1.4 1.4M2 12h2',
  prevention: 'M12 1 3 5v6c0 5.6 3.8 10.7 9 12 5.2-1.3 9-6.4 9-12V5l-9-4zm-2 16-4-4 1.4-1.4 2.6 2.6 6.6-6.6L18 9l-8 8z',
  followup: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm0-14a6 6 0 1 0 0 12 6 6 0 0 0 0-12zm0 10a4 4 0 1 1 0-8 4 4 0 0 1 0 8zm0-6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  admin: 'M19.1 12.9a7 7 0 0 0 0-1.8l2-1.6-2-3.4-2.4 1a7 7 0 0 0-1.6-.9L14.8 3h-4l-.4 2.6a7 7 0 0 0-1.5.9l-2.4-1-2 3.4 2 1.6a7 7 0 0 0 0 1.8l-2 1.6 2 3.4 2.4-1c.5.4 1 .7 1.5.9l.4 2.6h4l.4-2.6c.6-.2 1.1-.5 1.6-.9l2.4 1 2-3.4-2-1.6zM12.8 15a3 3 0 1 1 0-6 3 3 0 0 1 0 6z',
};

function Icon({ name }: { name: string }) {
  return <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0 fill-current"><path d={ICONS[name]} /></svg>;
}

function Notifications() {
  const [items, setItems] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [flash, setFlash] = useState<any | null>(null);
  const nav = useNavigate();
  const ref = useRef<HTMLDivElement>(null);
  const load = () => api('/admin/notifications').then(setItems).catch(() => {});
  useEffect(() => { load(); }, []);
  useEffect(() => {
    const h = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  useRealtime('notification', (n) => {
    setItems((x) => [{ ...n, read: false }, ...x].slice(0, 100));
    if (n.level === 'alerte_prioritaire' || n.level === 'alerte') {
      beep(n.level === 'alerte_prioritaire' ? 3 : 1);
      setFlash(n);
      setTimeout(() => setFlash(null), 9000);
    }
  });
  const unread = items.filter((i) => !i.read);
  const markAll = async () => {
    if (!unread.length) return;
    await api('/admin/notifications/read', { body: { ids: unread.map((i) => i.id) } });
    setItems((x) => x.map((i) => ({ ...i, read: true })));
  };
  const levelCls: Record<string, string> = { alerte_prioritaire: 'border-l-red-600', alerte: 'border-l-orange-500', vigilance: 'border-l-amber-400', information: 'border-l-sky-400', consigne_officielle: 'border-l-purple-600' };
  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen((o) => !o)} className="relative rounded-md p-2 text-gray-600 hover:bg-gray-100" aria-label="Notifications">
        <Icon name="alerts" />
        {unread.length > 0 && <span className="absolute -right-0.5 -top-0.5 min-w-[18px] rounded-full bg-red-600 px-1 text-center text-[11px] font-bold text-white">{unread.length > 99 ? '99+' : unread.length}</span>}
      </button>
      {open && (
        <div className="absolute end-0 z-50 mt-1 max-h-[70vh] w-96 overflow-y-auto rounded-lg border bg-white shadow-xl">
          <div className="flex items-center justify-between border-b px-3 py-2 text-sm font-semibold">
            Notifications <button className="text-xs font-normal text-forest-700 hover:underline" onClick={markAll}>Tout marquer comme lu</button>
          </div>
          {items.length === 0 && <div className="p-4 text-sm text-gray-500">Aucune notification</div>}
          {items.map((n) => (
            <button key={n.id} onClick={() => { setOpen(false); if (n.alert_id) nav(`/alertes/${n.alert_id}`); }}
              className={cx('block w-full border-b border-l-4 px-3 py-2 text-start text-sm hover:bg-gray-50', levelCls[n.level], !n.read && 'bg-amber-50/40')}>
              <div className="flex justify-between gap-2"><span className="font-medium">{n.title}</span><span className="shrink-0 text-xs text-gray-500">{ago(n.created_at)}</span></div>
              <div className="text-xs text-gray-600">{n.body}</div>
              {n.delivery && <div className="mt-0.5 text-[10px] text-gray-400">Canaux : {Object.entries(n.delivery).map(([k, v]) => `${k} ${v === 'non_configure' ? '(non configuré)' : ''}`).join(' · ')}</div>}
            </button>
          ))}
        </div>
      )}
      {flash && (
        <button onClick={() => { setFlash(null); flash.alert_id && nav(`/alertes/${flash.alert_id}`); }}
          className="fixed bottom-4 end-4 z-50 w-96 animate-pulse rounded-lg border-l-8 border-red-600 bg-white p-4 text-start shadow-2xl">
          <div className="text-xs font-bold uppercase text-red-700">{flash.level.replace('_', ' ')}</div>
          <div className="font-semibold">{flash.title}</div>
          <div className="text-sm text-gray-600">{flash.body}</div>
        </button>
      )}
    </div>
  );
}

export default function Layout() {
  const { user, logout, can, territory } = useAuth();
  const { t, lang, setLang } = useI18n();
  const [demo, setDemo] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const loc = useLocation();
  useEffect(() => { api('/demo/status').then((r) => setDemo(r.demoMode || Number(r.stations) > 0)).catch(() => {}); }, []);
  type NavItem = { to: string; key: I18nKey; icon: string };
  const allSections: { title?: I18nKey; items: NavItem[] }[] = [
    { items: [{ to: '/', key: 'dashboard', icon: 'dashboard' }, { to: '/carte', key: 'map', icon: 'map' }] },
    { title: 'secPrevention', items: [{ to: '/prevention', key: 'prevention', icon: 'prevention' }, { to: '/risque', key: 'riskModels', icon: 'risk' }, { to: '/previsions', key: 'forecasts', icon: 'forecast' }, { to: '/eclosion', key: 'occurrence', icon: 'occurrence' }] },
    { title: 'secAlert', items: [{ to: '/alertes', key: 'alerts', icon: 'alerts' }, { to: '/satellites', key: 'satellites', icon: 'satellite' }] },
    ...(can('fires.read') ? [{ title: 'secFollowUp' as I18nKey, items: [{ to: '/suivi', key: 'followUp' as I18nKey, icon: 'followup' }, { to: '/incendies', key: 'fireRegistry' as I18nKey, icon: 'fires' }] }] : []),
    { title: 'secMeans', items: [{ to: '/moyens', key: 'resources', icon: 'resources' }] },
    { title: 'secPopulation', items: [{ to: '/consignes', key: 'notices', icon: 'notices' }] },
    { items: [{ to: '/admin', key: 'admin', icon: 'admin' }] },
  ];
  // le menu ne montre que les rubriques autorisées (le serveur filtre de toute façon les données)
  const sections = allSections.map((sec) => ({ ...sec, items: sec.items.filter((n) => ROUTE_ACCESS[n.to]?.(can) ?? true) })).filter((sec) => sec.items.length > 0);
  return (
    <div className="flex h-screen overflow-hidden">
      <aside className={cx('flex shrink-0 flex-col bg-forest-900 text-forest-50 transition-all', collapsed ? 'w-16' : 'w-60')}>
        <div className="flex items-center gap-2 border-b border-forest-800 px-3 py-3">
          <img src="/favicon.svg" className="h-9 w-9" alt="" />
          {!collapsed && <div className="leading-tight"><div className="text-sm font-bold">{t('appTitle')}</div><div className="text-[11px] text-forest-300">{t('appSubtitle')}</div></div>}
        </div>
        <nav className="flex-1 space-y-0.5 overflow-y-auto p-2">
          {sections.map((sec, i) => (
            <div key={i} className={cx(i > 0 && 'pt-2')}>
              {sec.title && (collapsed ? <div className="mx-3 mb-1 border-t border-forest-800" /> :
                <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-forest-400">{t(sec.title)}</div>)}
              {sec.items.map((n) => (
                <NavLink key={n.to} to={n.to} end={n.to === '/'} title={t(n.key)}
                  className={({ isActive }) => cx('flex items-center gap-3 rounded-md px-3 py-1.5 text-sm', isActive ? 'bg-forest-700 text-white' : 'text-forest-100 hover:bg-forest-800')}>
                  <Icon name={n.icon} />{!collapsed && t(n.key)}
                </NavLink>
              ))}
            </div>
          ))}
          <a href="/signaler" target="_blank" rel="noreferrer" className="flex items-center gap-3 rounded-md px-3 py-2 text-sm text-forest-100 hover:bg-forest-800" title={t('reportFire')}>
            <span className="grid h-5 w-5 place-items-center text-base">＋</span>{!collapsed && <>{t('reportFire')} <span className="text-[10px] opacity-70">(public)</span></>}
          </a>
        </nav>
        <button onClick={() => setCollapsed((c) => !c)} className="border-t border-forest-800 py-2 text-xs text-forest-300 hover:text-white">{collapsed ? '»' : '« Réduire'}</button>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        {demo && <div className="bg-purple-700 px-4 py-1 text-center text-xs font-medium text-white">{t('demoBanner')}</div>}
        <header className="flex h-14 shrink-0 items-center gap-3 border-b bg-white px-4">
          {/* Emplacement d'outils propres à la page (ex. carte nationale : fond, mesure, wilaya, période) */}
          <div id="header-tools" className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto" />
          {territory && (
            <span title={territory.wilayas ? `Territoire visible : ${territory.wilayas.map((w) => w.nom).join(', ')}` : 'Territoire national'}
              className={cx('hidden shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs lg:flex', territory.mode === 'national' ? 'bg-gray-100 text-gray-700' : 'bg-forest-50 text-forest-800 ring-1 ring-forest-200')}>
              🗺 {territory.libelle}{territory.wilayas && territory.wilayas.length > 1 ? ` (${territory.wilayas.length})` : ''}
            </span>
          )}
          <select value={lang} onChange={(e) => setLang(e.target.value as any)} className="rounded border px-2 py-1 text-sm" aria-label="Langue">
            <option value="fr">Français</option><option value="ar">العربية</option>
          </select>
          <Notifications />
          <div className="text-end text-sm leading-tight">
            <div className="font-medium">{user?.fullName}</div>
            <div className="text-xs text-gray-500">{user && ROLE_LABELS[user.role]}{user?.wilayaCode ? ` · W${user.wilayaCode}` : ''}</div>
          </div>
          <button onClick={() => { disconnectSocket(); logout(); }} className="rounded-md border px-2.5 py-1 text-sm hover:bg-gray-50">{t('logout')}</button>
        </header>
        <main className="min-h-0 flex-1 overflow-auto"><ErrorBoundary key={loc.pathname}><Outlet /></ErrorBoundary></main>
      </div>
    </div>
  );
}
