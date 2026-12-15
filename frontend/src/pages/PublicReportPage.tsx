/** Interface publique de signalement, adaptée au téléphone, en français et en arabe (RTL). */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Fill, Stroke, Style, Circle as CircleStyle, RegularShape } from 'ol/style';
import MapView from '../maps/MapView';
import { useI18n } from '../i18n';
import { api } from '../services/api';
import { cx, fmtDate, inputCls } from '../components/ui';

const NO_LAYERS = new Set<string>();

export default function PublicReportPage() {
  const { t, lang, setLang } = useI18n();
  const [params] = useSearchParams();
  const [pos, setPos] = useState<{ lon: number; lat: number; method: 'gps' | 'carte'; acc?: number } | null>(null);
  const [smoke, setSmoke] = useState(false);
  const [flames, setFlames] = useState(false);
  const [desc, setDesc] = useState('');
  const [when, setWhen] = useState(() => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); });
  const [photo, setPhoto] = useState<File | null>(null);
  const [phone, setPhone] = useState('');
  const [hp, setHp] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [done, setDone] = useState<any>(null);
  const [gpsErr, setGpsErr] = useState('');
  const [ref, setRef] = useState(params.get('ref') ?? '');
  const [track, setTrack] = useState<any>(null);
  const [fires, setFires] = useState<any[]>([]);
  const [notices, setNotices] = useState<any[]>([]);
  const [vig, setVig] = useState<any>(null);

  useEffect(() => {
    api('/public/fires').then(setFires).catch(() => {});
    api('/public/notices').then(setNotices).catch(() => {});
    api('/public/vigilance').then(setVig).catch(() => {});
  }, []);
  useEffect(() => { if (params.get('ref')) doTrack(params.get('ref')!); }, []);

  const gps = () => {
    setGpsErr('');
    if (!navigator.geolocation) { setGpsErr('GPS indisponible'); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => setPos({ lon: p.coords.longitude, lat: p.coords.latitude, method: 'gps', acc: Math.round(p.coords.accuracy) }),
      (e) => setGpsErr(e.message), { enableHighAccuracy: true, timeout: 15000 });
  };

  const overlays = useMemo(() => {
    const feats: any[] = fires.map((f) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [Number(f.lon), Number(f.lat)] }, properties: { fire: true } }));
    if (pos) feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [pos.lon, pos.lat] }, properties: { me: true } });
    return [{ id: 'pub', geojson: { type: 'FeatureCollection', features: feats }, style: (f: any) => f.get('me')
      ? new Style({ image: new CircleStyle({ radius: 9, fill: new Fill({ color: '#ea580c' }), stroke: new Stroke({ color: '#fff', width: 3 }) }) })
      : new Style({ image: new RegularShape({ points: 3, radius: 8, fill: new Fill({ color: '#b91c1c' }), stroke: new Stroke({ color: '#fff', width: 1.5 }) }) }) }];
  }, [pos, fires]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pos) { setErr(t('where')); return; }
    setBusy(true); setErr('');
    const fd = new FormData();
    fd.append('lon', String(pos.lon)); fd.append('lat', String(pos.lat)); fd.append('location_method', pos.method);
    if (pos.acc) fd.append('gps_accuracy_m', String(pos.acc));
    fd.append('smoke', String(smoke)); fd.append('flames', String(flames)); fd.append('lang', lang);
    if (desc) fd.append('description', desc);
    if (when) fd.append('observed_at', new Date(when).toISOString());
    if (phone) fd.append('contact_phone', phone);
    if (photo) fd.append('photo', photo);
    fd.append('website', hp);
    try { setDone(await api('/public/reports', { form: fd })); } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  async function doTrack(r: string) {
    try { setTrack(await api(`/public/reports/${encodeURIComponent(r.trim())}`)); } catch (e: any) { setTrack({ error: e.message }); }
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="sticky top-0 z-20 flex items-center justify-between bg-forest-900 px-4 py-3 text-white">
        <div className="flex items-center gap-2"><img src="/favicon.svg" className="h-8 w-8" alt="" /><span className="font-semibold">{t('publicTitle')}</span></div>
        <button onClick={() => setLang(lang === 'fr' ? 'ar' : 'fr')} className="rounded border border-forest-600 px-2 py-1 text-sm">{lang === 'fr' ? 'العربية' : 'Français'}</button>
      </header>
      <main className="mx-auto max-w-xl space-y-4 p-4">
        <div className="rounded-lg bg-red-700 p-3 text-sm font-medium text-white">{t('publicIntro')}</div>
        {notices.length > 0 && (
          <div className="space-y-2 rounded-lg bg-white p-4 shadow">
            <div className="font-semibold">{t('officialNotices')}</div>
            {notices.map((n) => (
              <div key={n.id} className={cx('rounded border-s-4 p-2 text-sm', n.level === 'consigne_officielle' || n.level === 'alerte_prioritaire' ? 'border-red-600 bg-red-50' : 'border-amber-500 bg-amber-50')}>
                <div className="font-semibold">{lang === 'ar' && n.title_ar ? n.title_ar : n.title}</div>
                <div>{lang === 'ar' && n.body_ar ? n.body_ar : n.body}</div>
                <div className="text-[11px] text-gray-500">{(lang === 'ar' ? n.wilaya_ar : n.wilaya) ?? (lang === 'ar' ? 'وطني' : 'National')} · {fmtDate(n.created_at)} · {n.source}{n.is_demo && ' [démo]'}</div>
              </div>
            ))}
          </div>
        )}
        {done ? (
          <div className="space-y-3 rounded-lg bg-white p-5 text-center shadow">
            <div className="text-4xl">✓</div>
            <div className="text-lg font-semibold">{t('thanks')}</div>
            <div className="text-sm text-gray-600">{t('yourRef')}</div>
            <div className="font-mono text-2xl font-bold tracking-wider">{done.reference}</div>
            <div className="flex justify-center gap-2">
              <button className="rounded-md border px-3 py-2 text-sm" onClick={() => { setRef(done.reference); doTrack(done.reference); }}>{t('track')}</button>
              <button className="rounded-md bg-forest-700 px-3 py-2 text-sm text-white" onClick={() => { setDone(null); setPos(null); setSmoke(false); setFlames(false); setDesc(''); setPhoto(null); }}>{t('newReport')}</button>
            </div>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-4 rounded-lg bg-white p-4 shadow">
            <div>
              <div className="mb-2 font-semibold">1. {t('whatDoYouSee')}</div>
              <div className="grid grid-cols-2 gap-2">
                {([['smoke', smoke, setSmoke], ['flames', flames, setFlames]] as const).map(([k, v, set]) => (
                  <button type="button" key={k} onClick={() => set(!v)} className={cx('rounded-xl border-2 py-5 text-lg font-bold', v ? 'border-orange-600 bg-orange-50 text-orange-800' : 'border-gray-200 text-gray-500')}>{t(k)}</button>
                ))}
              </div>
            </div>
            <div>
              <div className="mb-2 font-semibold">2. {t('where')}</div>
              <button type="button" onClick={gps} className="mb-2 w-full rounded-md bg-forest-700 py-2.5 font-medium text-white">📍 {t('useGps')}</button>
              {gpsErr && <div className="mb-1 text-xs text-red-700">{gpsErr}</div>}
              <div className="mb-1 text-xs text-gray-600">{t('orTapMap')}</div>
              <div className="h-64 overflow-hidden rounded-md border">
                <MapView visible={NO_LAYERS} overlays={overlays} initialView={{ lon: 3.5, lat: 36.3, zoom: 7 }} onClickMap={([lon, lat]) => setPos({ lon, lat, method: 'carte' })} />
              </div>
              {pos && <div className="mt-1 text-xs text-emerald-700">{t('positionSet')} : {pos.lat.toFixed(5)}, {pos.lon.toFixed(5)} {pos.method === 'gps' && `(GPS ±${pos.acc} m)`}</div>}
              {pos?.method === 'gps' && <div className="text-xs text-amber-700">{t('gpsNote')}</div>}
            </div>
            <div className="space-y-2">
              <div className="font-semibold">3. {t('description')}</div>
              <label className="block text-xs text-gray-600">{t('when')}<input type="datetime-local" className={inputCls} value={when} onChange={(e) => setWhen(e.target.value)} /></label>
              <textarea className={inputCls} rows={2} maxLength={1000} value={desc} onChange={(e) => setDesc(e.target.value)} />
              <label className="block text-xs text-gray-600">{t('photo')}<input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" className="mt-1 block w-full text-sm" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} /></label>
              <label className="block text-xs text-gray-600">{t('phone')}<input type="tel" className={inputCls} value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
              <input type="text" name="website" tabIndex={-1} autoComplete="off" className="hidden" value={hp} onChange={(e) => setHp(e.target.value)} aria-hidden />
            </div>
            {err && <div className="rounded bg-red-50 p-2 text-sm text-red-800">{err}</div>}
            <button type="submit" disabled={busy || !pos || (!smoke && !flames)} className="w-full rounded-lg bg-red-700 py-3.5 text-lg font-bold text-white disabled:bg-gray-300">{busy ? t('sending') : t('send')}</button>
            <p className="text-xs text-gray-500">{t('privacy')}</p>
          </form>
        )}
        <div className="space-y-2 rounded-lg bg-white p-4 shadow">
          <div className="font-semibold">{t('track')}</div>
          <div className="flex gap-2"><input className={inputCls} placeholder="SIG-XXXXXXXX" value={ref} onChange={(e) => setRef(e.target.value)} /><button className="rounded-md bg-forest-700 px-3 text-sm text-white" onClick={() => doTrack(ref)}>{t('check')}</button></div>
          {track && (track.error ? <div className="text-sm text-red-700">{track.error}</div> : (
            <div className="text-sm"><span className="font-mono">{track.reference}</span> – <b>{track.label[lang]}</b><div className="text-xs text-gray-500">{fmtDate(track.received_at)}</div></div>
          ))}
        </div>
        <div className="rounded-lg bg-white p-4 shadow">
          <div className="mb-1 font-semibold">{t('activeFires')}</div>
          {fires.length === 0 ? <div className="text-sm text-gray-500">{t('none')}</div> : fires.map((f) => (
            <div key={f.code} className="border-b py-1 text-sm last:border-0">{lang === 'ar' ? f.wilaya_ar : f.wilaya} – {({ actif: { fr: 'en cours', ar: 'جارٍ' }, maitrise: { fr: 'maîtrisé', ar: 'تمت السيطرة عليه' } } as any)[f.status]?.[lang] ?? f.status} <span className="text-xs text-gray-500">({fmtDate(f.first_detected_at)})</span>{f.is_demo && <span className="ms-1 text-[10px] text-purple-700">[démo]</span>}</div>
          ))}
        </div>
        {vig?.wilayas?.length > 0 && (
          <div className="rounded-lg bg-white p-4 shadow">
            <div className="mb-1 font-semibold">{t('vigilance')} – {String(vig.date).slice(0, 10)}{vig.is_demo && <span className="ms-1 text-[10px] text-purple-700">[démo]</span>}</div>
            <div className="flex flex-wrap gap-1">{vig.wilayas.filter((w: any) => ['Élevé', 'Très élevé'].includes(w.classe)).map((w: any) => (
              <span key={w.code} className={cx('rounded px-1.5 py-0.5 text-xs', w.classe === 'Très élevé' ? 'bg-red-600 text-white' : 'bg-orange-200')}>{lang === 'ar' && w.nom_ar ? w.nom_ar : w.nom} · {lang === 'ar' ? w.classe_ar : w.classe}</span>))}
              {!vig.wilayas.some((w: any) => ['Élevé', 'Très élevé'].includes(w.classe)) && <span className="text-sm text-gray-500">{t('none')}</span>}</div>
            {vig.approximation && <div className="mt-1 text-[10px] text-gray-400">Rattachement approximatif aux wilayas.</div>}
          </div>
        )}
        <div className="text-center"><Link to="/connexion" className="text-xs text-gray-500 hover:underline">{t('staffAccess')}</Link></div>
      </main>
    </div>
  );
}
