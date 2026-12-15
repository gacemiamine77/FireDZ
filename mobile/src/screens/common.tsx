import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { WebView } from 'react-native-webview';
import * as SecureStore from 'expo-secure-store';
import { api, COLOR, CONFIG_PIN, DEFAULT_API_URL, flushQueue, getApiUrl, listQueue, normalizeServerUrl, onQueueChange, PROFILE, PROFILE_INFO, saveSession, setApiUrl, testServer } from '../core';
import { pollNotices, resetNoticeCache } from '../notifications';
import { Btn, Card, Input, P, Screen, useApp, useT } from '../ui';
import { FollowedWilayas } from './safety';
import { getLastPosition, loadFires, loadSafety, readPositionOnce, setLastPosition } from '../population';
import { WILAYAS } from '@fdz/shared';
import { OL_CSS, OL_JS } from '../vendor/openlayers';

export function LoginScreen() {
  const { t } = useT();
  const { setUser } = useApp();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const login = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api('/auth/login', { body: { email: email.trim(), password } });
      await saveSession(r.token, { ...r.user, permissions: r.permissions });
      setUser({ ...r.user, permissions: r.permissions });
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <Screen title={PROFILE_INFO.name}>
      <Card>
        <P bold>{t('login')}</P>
        <Input label={t('email')} value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" />
        <Input label={t('password')} value={password} onChangeText={setPassword} secureTextEntry />
        {err ? <P color="#b91c1c">{err}</P> : null}
        <Btn title={t('login')} onPress={login} busy={busy} />
      </Card>
      <ServerCard compact />
    </Screen>
  );
}

export function NoticesScreen() {
  const { t, lang } = useT();
  const { user } = useApp();
  const [list, setList] = useState<any[]>([]);
  const [err, setErr] = useState('');
  const load = () => pollNotices(user?.wilayaCode ?? null, lang).then(setList).catch((e) => setErr(e.message));
  useEffect(() => { load(); const id = setInterval(load, 5 * 60_000); return () => clearInterval(id); }, [lang]);
  return (
    <Screen title={t('notices')}>
      <Btn title={t('refresh')} variant="secondary" onPress={load} />
      {err ? <P muted>{err}</P> : null}
      {list.length === 0 && <P muted>{t('none')}</P>}
      {list.map((n) => (
        <Card key={n.id} accent={['consigne_officielle', 'alerte_prioritaire'].includes(n.level) ? '#b91c1c' : '#f59e0b'}>
          <P bold>{lang === 'ar' && n.title_ar ? n.title_ar : n.title}</P>
          <P>{lang === 'ar' && n.body_ar ? n.body_ar : n.body}</P>
          <P small muted>{(lang === 'ar' ? n.wilaya_ar : n.wilaya) ?? 'National'} · {new Date(n.created_at).toLocaleString()} · {n.source}{n.is_demo ? ' [démo]' : ''}</P>
        </Card>
      ))}
    </Screen>
  );
}

/**
 * Carte OpenLayers embarquée (WebView) : incendies confirmés, zones de mise en sécurité, itinéraires désignés,
 * points de rassemblement ; pour le personnel, alertes et périmètres. La position de l'utilisateur, si elle a été
 * lue à sa demande, est dessinée localement (elle ne quitte pas le téléphone).
 */
export function MapScreen() {
  const { t, lang } = useT();
  const { online } = useApp();
  const [token, setToken] = useState<string | null>(null);
  const [data, setData] = useState<{ fires: any[]; orders: any[]; at: string | null; offline: boolean } | null>(null);
  const web = useRef<any>(null);
  useEffect(() => { SecureStore.getItemAsync('token').then(setToken); }, []);
  // Données chargées par l'application (avec cache) puis transmises à la carte : la dernière situation connue
  // reste affichée hors connexion.
  useEffect(() => {
    Promise.all([loadFires(), loadSafety()]).then(([f, s]) => setData({
      fires: f.data ?? [], orders: (s.data?.ordres ?? []).filter((o: any) => o.status === 'publiee'),
      at: f.offline ? f.at : s.offline ? s.at : new Date().toISOString(), offline: f.offline || s.offline,
    }));
  }, [online]);
  const showMe = async () => {
    const p = await readPositionOnce().catch(() => null);
    if (p && !('error' in p)) { setLastPosition(p); web.current?.injectJavaScript(`window.showMe(${p.lon},${p.lat});true;`); }
  };
  const html = useMemo(() => !data ? null : `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${OL_CSS}</style><script>${OL_JS}</script>
<style>html,body,#m{margin:0;height:100%;background:#eef2f0}#i{position:absolute;bottom:8px;left:8px;right:8px;background:#fff;padding:6px;border-radius:6px;font:12px sans-serif;box-shadow:0 1px 4px #0003}</style></head>
<body><div id="m"></div><div id="i">…</div><script>
const TOKEN=${JSON.stringify(token)}, PRO=${JSON.stringify(PROFILE !== 'citizen')};
const DATA=${JSON.stringify(data)}, WIL=${JSON.stringify(WILAYAS)}, ME=${JSON.stringify(getLastPosition())}, AR=${JSON.stringify(lang === 'ar')};
const fmt=new ol.format.GeoJSON({featureProjection:'EPSG:3857'});
const S=ol.style;
const map=new ol.Map({target:'m',layers:[new ol.layer.Tile({source:new ol.source.OSM()})],view:new ol.View({center:ol.proj.fromLonLat([3.5,36.2]),zoom:7})});
function layer(fc,style,z){const s=new ol.source.Vector({features:fmt.readFeatures(fc)});map.addLayer(new ol.layer.Vector({source:s,style,zIndex:z||10}));return s;}
function dot(color,r){return new S.Style({image:new S.Circle({radius:r||7,fill:new S.Fill({color}),stroke:new S.Stroke({color:'#fff',width:2})}),stroke:new S.Stroke({color,width:2}),fill:new S.Fill({color:color+'33'})});}
// Repères embarqués (chefs-lieux) : la carte reste lisible sans fond de carte (hors connexion)
layer({type:'FeatureCollection',features:WIL.map(w=>({type:'Feature',geometry:{type:'Point',coordinates:[w.lon,w.lat]},properties:{n:AR?w.nom_ar:w.nom_fr}}))},
  (f,res)=>new S.Style({image:new S.Circle({radius:3,fill:new S.Fill({color:'#6b7280'})}),text:res<1500?new S.Text({text:f.get('n'),offsetY:-10,font:'11px sans-serif',fill:new S.Fill({color:'#374151'}),stroke:new S.Stroke({color:'#fff',width:3})}):undefined}),1);
const COL={evacuer:'#dc2626',se_confiner:'#7c2d12',se_preparer:'#d97706'};
const me=new ol.source.Vector();map.addLayer(new ol.layer.Vector({source:me,zIndex:99,style:new S.Style({image:new S.Circle({radius:8,fill:new S.Fill({color:'#2563eb'}),stroke:new S.Stroke({color:'#fff',width:3})})})}));
window.showMe=function(lon,lat){me.clear();me.addFeature(new ol.Feature(new ol.geom.Point(ol.proj.fromLonLat([lon,lat]))));map.getView().animate({center:ol.proj.fromLonLat([lon,lat]),zoom:13});};
const fires=DATA.fires, act=DATA.orders;
layer({type:'FeatureCollection',features:fires.map(f=>({type:'Feature',geometry:{type:'Point',coordinates:[+f.lon,+f.lat]},properties:f}))},dot('#b91c1c',9),20);
let txt=fires.length+' incendie(s) confirmé(s)';
const zs=layer({type:'FeatureCollection',features:act.map(o=>({type:'Feature',geometry:o.zone,properties:{i:o.instruction}}))},f=>new S.Style({fill:new S.Fill({color:(COL[f.get('i')]||'#d97706')+'40'}),stroke:new S.Stroke({color:COL[f.get('i')]||'#d97706',width:3})}));
layer({type:'FeatureCollection',features:act.flatMap(o=>o.routes.map(r=>({type:'Feature',geometry:{type:'LineString',coordinates:r.coordinates},properties:{nom:r.nom}})))},f=>new S.Style({stroke:new S.Stroke({color:'#1d4ed8',width:6}),text:new S.Text({text:f.get('nom'),placement:'line',font:'bold 13px sans-serif',fill:new S.Fill({color:'#1e3a8a'}),stroke:new S.Stroke({color:'#fff',width:3})})}));
layer({type:'FeatureCollection',features:act.flatMap(o=>o.points.map(p=>({type:'Feature',geometry:{type:'Point',coordinates:[p.lon,p.lat]},properties:{nom:p.nom}})))},f=>new S.Style({image:new S.RegularShape({points:4,radius:10,angle:Math.PI/4,fill:new S.Fill({color:'#15803d'}),stroke:new S.Stroke({color:'#fff',width:2})}),text:new S.Text({text:f.get('nom'),offsetY:-18,font:'bold 12px sans-serif',fill:new S.Fill({color:'#14532d'}),stroke:new S.Stroke({color:'#fff',width:3})})}));
if(act.length){txt+=' · '+act.length+' zone(s) de consigne (rouge : évacuation, brun : confinement, orange : se préparer) · bleu : itinéraire désigné · vert : point de rassemblement';map.getView().fit(zs.getExtent(),{padding:[50,50,90,50],maxZoom:14});}
if(DATA.offline) txt+=' · HORS CONNEXION : dernière situation connue'+(DATA.at?' ('+new Date(DATA.at).toLocaleString('fr-FR')+')':' (aucune donnée reçue)')+' ; fond de carte indisponible';
if(ME) window.showMe(ME.lon,ME.lat);
document.getElementById('i').textContent=txt;
(async()=>{ if(!(PRO&&TOKEN)) return; try{const h={Authorization:'Bearer '+TOKEN};
  const a=await (await fetch('/api/layers/alerts',{headers:h})).json(); layer(a,dot('#ea580c',6),15);
  const p=await (await fetch('/api/layers/perimeters',{headers:h})).json(); layer(p,dot('#c2410c'),12);
  const s=await (await fetch('/api/layers/simulated',{headers:h})).json(); layer(s,dot('#7c3aed'),11);
  document.getElementById('i').textContent=txt+' · '+a.features.length+' alerte(s) · violet : périmètres SIMULÉS';
}catch(e){} })();
</script></body></html>`, [token, data, lang]);
  return (
    <View style={{ flex: 1 }}>
      <View style={{ backgroundColor: COLOR, paddingTop: 44, paddingBottom: 8, paddingHorizontal: 16, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
        <P color="#fff" bold>{t('map')}</P>
        <Pressable onPress={showMe} accessibilityRole="button" style={{ backgroundColor: '#ffffff22', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6 }}><P color="#fff">📍</P></Pressable>
      </View>
      {/* baseUrl = serveur de la plateforme : requêtes de la carte « même origine » (pas de blocage CORS), en-tête Referer pour les tuiles OSM */}
      {html ? <WebView ref={web} originWhitelist={['*']} source={{ html, baseUrl: getApiUrl() }} style={{ flex: 1 }} mixedContentMode="always" />
        : <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}><P muted>…</P></View>}
    </View>
  );
}

export function SettingsScreen() {
  const { t, lang } = useT();
  const { setLang, online, user, setUser } = useApp();
  const [queue, setQueue] = useState(listQueue());
  useEffect(() => onQueueChange(() => setQueue(listQueue())), []);
  const pending = queue.filter((q) => q.status !== 'transmis');
  return (
    <Screen title={t('settings')}>
      <Card>
        <P bold>{t('language')}</P>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <View style={{ flex: 1 }}><Btn title="Français" variant={lang === 'fr' ? 'primary' : 'secondary'} onPress={() => { setLang('fr'); resetNoticeCache(); }} /></View>
          <View style={{ flex: 1 }}><Btn title="العربية" variant={lang === 'ar' ? 'primary' : 'secondary'} onPress={() => { setLang('ar'); resetNoticeCache(); }} /></View>
        </View>
      </Card>
      {PROFILE === 'citizen' && <FollowedWilayas />}
      <Card>
        <P bold>{t('queue')} – {online ? t('online') : t('offline')}</P>
        <P>{pending.length} {t('pending').toLowerCase()} · {queue.length - pending.length} {t('sent').toLowerCase()}</P>
        {pending.slice(0, 10).map((q) => <P key={q.client_uuid} small muted>{q.kind} – {new Date(q.created_at).toLocaleString()} – {q.status}{q.last_error ? ` (${q.last_error})` : ''}</P>)}
        <Btn title={t('syncNow')} variant="secondary" onPress={() => flushQueue()} />
      </Card>
      {user && <Card><P>{user.fullName}</P><P small muted>{user.role}</P><Btn title={t('logout')} variant="secondary" onPress={async () => { await saveSession(null, null); setUser(null); }} /></Card>}
      <ServerCard />
      <P small muted>{PROFILE_INFO.name} · {getApiUrl()}</P>
    </Screen>
  );
}

/**
 * Adresse du serveur de la plateforme. Applications professionnelles : modifiable (après test).
 * Application citoyenne : modifiable seulement avec le code fixé à la compilation (CONFIG_PIN), pour éviter qu'un
 * tiers détourne les signalements vers un faux serveur ; sans code, l'adresse est fixée par l'organisme diffuseur.
 */
export function ServerCard({ compact }: { compact?: boolean }) {
  const { lang } = useT();
  const { setUser } = useApp();
  const ar = lang === 'ar';
  const current = getApiUrl();
  const changed = current !== DEFAULT_API_URL;
  // Application citoyenne : code exigé, sauf en mode développement (debug, Metro) pour faciliter les essais
  const locked = PROFILE === 'citizen' && !__DEV__;
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState('');
  const [unlocked, setUnlocked] = useState(!locked);
  const [url, setUrl] = useState(current);
  const [test, setTest] = useState<{ ok: boolean; message: string; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const doTest = async () => {
    setMsg(''); setTest(null);
    const n = normalizeServerUrl(url);
    if (typeof n !== 'string') { setTest({ ok: false, message: n.error, url }); return; }
    setBusy(true); setUrl(n);
    const r = await testServer(n); setTest({ ...r, url: n }); setBusy(false);
  };
  const save = async (u: string | null) => {
    await setApiUrl(u);
    setOpen(false); setTest(null); setUrl(getApiUrl());
    setMsg(ar ? 'تم الحفظ' : `Serveur enregistré : ${getApiUrl()}${PROFILE_INFO.requiresLogin ? ' – reconnectez-vous.' : ''}`);
    setUser(null);
  };
  if (locked && !CONFIG_PIN) return compact ? null : (
    <Card><P bold>{ar ? 'الخادم' : 'Serveur de la plateforme'}</P><P small muted>{current}</P>
      <P small muted>{ar ? 'العنوان محدد من طرف الهيئة الناشرة للتطبيق.' : 'Adresse fixée par l\'organisme qui diffuse l\'application (pour la rendre modifiable : code CONFIG_PIN à la compilation).'}</P></Card>);
  if (compact && !open) return (
    <Pressable onPress={() => setOpen(true)} accessibilityRole="button"><P small muted>{ar ? 'الخادم' : 'Serveur'} : {current} · <P small color="#1d4ed8">{ar ? 'تغيير' : 'changer'}</P></P></Pressable>);
  return (
    <Card>
      <P bold>{ar ? 'خادم المنصة' : 'Serveur de la plateforme'}</P>
      <P small>{current}{changed ? (ar ? ' (معدَّل)' : ' (modifié)') : (ar ? ' (العنوان الأصلي)' : ' (adresse d\'origine)')}</P>
      {msg ? <P small color="#15803d">{msg}</P> : null}
      {!open ? <Btn title={ar ? 'تغيير الخادم' : 'Changer de serveur'} variant="secondary" onPress={() => setOpen(true)} /> : !unlocked ? (
        <>
          <Input label={ar ? 'رمز الإعداد' : 'Code de configuration'} value={pin} onChangeText={setPin} secureTextEntry keyboardType="number-pad" />
          <Btn title={ar ? 'متابعة' : 'Déverrouiller'} onPress={() => { if (pin === CONFIG_PIN) setUnlocked(true); else setMsg(ar ? 'رمز خاطئ' : 'Code incorrect'); }} />
        </>
      ) : (
        <>
          <Input label={ar ? 'عنوان الخادم' : 'Adresse du serveur'} value={url} onChangeText={(v) => { setUrl(v); setTest(null); }} autoCapitalize="none" keyboardType="url" placeholder="https://feux.mondomaine.dz" />
          <Btn title={ar ? 'اختبار الاتصال' : 'Tester la connexion'} variant="secondary" onPress={doTest} busy={busy} />
          {test && <P small color={test.ok ? '#15803d' : '#b91c1c'}>{test.ok ? '✓ ' : '✗ '}{test.message}</P>}
          <Btn title={ar ? 'حفظ' : 'Enregistrer'} disabled={!test?.ok || test.url !== url} onPress={() => save(url)} />
          {changed && <Btn title={ar ? 'العودة إلى العنوان الأصلي' : `Revenir à l'adresse d'origine (${DEFAULT_API_URL})`} variant="secondary" onPress={() => save(null)} />}
          <Btn title={ar ? 'إلغاء' : 'Annuler'} variant="secondary" onPress={() => { setOpen(false); setTest(null); setUrl(current); }} />
          <P small muted>{ar ? 'يتم الاحتفاظ بالبلاغات المنتظرة وإرسالها إلى الخادم الجديد.' : 'Enregistrer ferme la session ; les signalements en attente sont conservés et seront transmis au nouveau serveur.'}</P>
        </>
      )}
    </Card>
  );
}
