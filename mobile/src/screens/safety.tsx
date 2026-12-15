/**
 * Écrans citoyens : danger du jour, consignes de sécurité (« Suis-je concerné ? », itinéraire désigné),
 * choix des wilayas suivies. Toutes les données restent consultables hors réseau (dernière version reçue).
 */
import { useEffect, useMemo, useState } from 'react';
import { Linking, Pressable, Text, View } from 'react-native';
import { cardinal, DANGER_COLORS, fmtDistance, navigationUrl, nearestWilayaApprox, SAFETY_LABELS, WILAYAS } from '@fdz/shared';
import { api } from '../core';
import { pollNotices } from '../notifications';
import {
  getAutoCheck, getFollowed, setLastPosition, loadDanger, loadGuidance, loadSafety, loadWilayas, readPositionOnce, setAutoCheck, setFollowed,
  situationFor, type SafetyOrder, type Situation,
} from '../population';
import { Btn, Card, Input, P, Screen, useApp, useT } from '../ui';

const tr = (lang: 'fr' | 'ar', fr?: string | null, ar?: string | null) => (lang === 'ar' && ar ? ar : fr ?? '');
const when = (iso: string | null, lang: 'fr' | 'ar') => (iso ? new Date(iso).toLocaleString(lang === 'ar' ? 'ar-DZ' : 'fr-DZ', { dateStyle: 'short', timeStyle: 'short' }) : '');

function Stamp({ at, offline }: { at: string | null; offline: boolean }) {
  const { t, lang } = useT();
  if (!at) return null;
  return <P small muted>{t('lastUpdate')} : {when(at, lang)}{offline ? ` – ${t('offlineData')}` : ''}</P>;
}

function Bullets({ items }: { items: string[] }) {
  return <View style={{ gap: 4 }}>{items.map((x, i) => <P key={i}>• {x}</P>)}</View>;
}

// ------------------------------------------------------------------ Danger du jour
export function DangerScreen() {
  const { t, lang } = useT();
  const [d, setD] = useState<any>(null);
  const [g, setG] = useState<any>(null);
  const load = async () => { setD(await loadDanger()); setG((await loadGuidance()).data); };
  useEffect(() => { load(); }, []);
  const b = d?.data;
  return (
    <Screen title={t('dangerTitle')}>
      <Btn title={t('refresh')} variant="secondary" onPress={load} />
      {d && <Stamp at={d.at} offline={d.offline} />}
      {!b?.bulletin ? <Card><P>{t('dangerNone')}</P></Card> : (
        <>
          <P small muted>{b.bulletin.date}{b.bulletin.is_demo ? ' [démo]' : ''}</P>
          {getFollowed().length === 0 && <Card accent="#2563eb"><P small>{t('followHint')}</P></Card>}
          {b.niveaux.filter((z: any) => getFollowed().length === 0 ? z.niveau >= 3 : true).map((z: any) => (
            <Card key={z.code} accent={z.niveau == null ? '#9ca3af' : DANGER_COLORS[z.niveau]}>
              <View style={{ flexDirection: lang === 'ar' ? 'row-reverse' : 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <P bold>{lang === 'ar' ? z.nom_ar ?? z.nom : z.nom}</P>
                <View style={{ backgroundColor: z.niveau == null ? '#9ca3af' : DANGER_COLORS[z.niveau], borderRadius: 6, paddingHorizontal: 10, paddingVertical: 4 }}>
                  <Text style={{ color: '#fff', fontWeight: '700' }}>{lang === 'ar' ? z.libelle_ar : z.libelle_fr}</Text>
                </View>
              </View>
              {z.niveau != null && g?.niveaux?.[z.niveau] && <Bullets items={g.niveaux[z.niveau][lang] ?? g.niveaux[z.niveau].fr} />}
            </Card>
          ))}
          <P small muted>{t('dangerMethod')}</P>
        </>
      )}
      <Card accent="#b91c1c"><P bold>{t('emergency')}</P><Btn title="📞 14" variant="danger" onPress={() => Linking.openURL('tel:14')} /></Card>
    </Screen>
  );
}

// ------------------------------------------------------------------ Consignes de sécurité
export function SafetyScreen() {
  const { t, lang } = useT();
  const { goTab } = useApp();
  const [s, setS] = useState<{ data: { ordres: SafetyOrder[] } | null; at: string | null; offline: boolean } | null>(null);
  const [g, setG] = useState<any>(null);
  const [notices, setNotices] = useState<any[]>([]);
  const [pos, setPos] = useState<{ lon: number; lat: number; acc: number } | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const load = async () => {
    setS(await loadSafety());
    setG((await loadGuidance()).data);
    pollNotices(null, lang, getFollowed()).then((l) => setNotices(l.filter((n: any) => !n.safety_order_id))).catch(() => {});
  };
  useEffect(() => { load(); const id = setInterval(load, 2 * 60_000); return () => clearInterval(id); }, [lang]);
  const orders = s?.data?.ordres ?? [];
  const active = orders.filter((o) => o.status === 'publiee');
  const situations: Situation[] = useMemo(() => (pos ? situationFor(pos, active) : []), [pos, s]);

  const locate = async () => {
    setBusy(true); setMsg('');
    try {
      const p = await readPositionOnce();
      if ('error' in p) setMsg(lang === 'ar' ? 'تم رفض إذن الموقع' : 'Autorisation de localisation refusée');
      else { setPos(p); setLastPosition(p); }
    } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  };

  return (
    <Screen title={t('safetyTitle')}>
      <Btn title={t('refresh')} variant="secondary" onPress={load} />
      {s && <Stamp at={s.at} offline={s.offline} />}
      {active.length === 0 && <Card accent="#15803d"><P>{t('noOrders')}</P>{getFollowed().length === 0 && <P small muted>{t('followHint')}</P>}</Card>}

      {active.map((o) => {
        const L = SAFETY_LABELS[o.instruction];
        const sit = situations.find((x) => x.order.id === o.id);
        return (
          <View key={o.id} style={{ backgroundColor: '#fff', borderRadius: 12, overflow: 'hidden', borderWidth: 2, borderColor: L.color }}>
            <View style={{ backgroundColor: L.color, padding: 12 }}>
              <Text style={{ color: '#fff', fontSize: 20, fontWeight: '800', textAlign: lang === 'ar' ? 'right' : 'left' }}>{L.icon} {tr(lang, o.title, o.title_ar)}</Text>
              <Text style={{ color: '#fff', fontSize: 12, textAlign: lang === 'ar' ? 'right' : 'left' }}>{t('issued')} {when(o.approved_at, lang)} · {o.reference}{o.is_demo ? ' [démo]' : ''}</Text>
            </View>
            <View style={{ padding: 12, gap: 8 }}>
              <P>{tr(lang, o.message, o.message_ar)}</P>
              {o.communes.length > 0 && <P small muted>{t('sector')} : {o.communes.join(', ')}</P>}
              {sit && (
                <View style={{ backgroundColor: sit.inside ? '#fee2e2' : '#ecfdf5', borderRadius: 8, padding: 10, gap: 6 }}>
                  <Text style={{ fontWeight: '800', fontSize: 17, color: sit.inside ? '#991b1b' : '#065f46', textAlign: lang === 'ar' ? 'right' : 'left' }}>
                    {sit.inside ? `⚠️ ${t('inside')}` : `${t('outside')} (${fmtDistance(sit.distanceToZoneM)} ${t('fromZone')})`}
                  </Text>
                  {o.instruction === 'evacuer' && sit.route && (
                    <>
                      <P bold>➜ {t('route')} : {tr(lang, sit.route.nom, sit.route.nom_ar)}</P>
                      {sit.route.consignes && <P small>{tr(lang, sit.route.consignes, sit.route.consignes_ar)}</P>}
                      <P small muted>{t('routeStart')} : {t('at')} {fmtDistance(sit.route.distanceToStartM)}</P>
                    </>
                  )}
                  {sit.point && (o.instruction === 'evacuer' || o.instruction === 'se_preparer') && (
                    <P>📍 {t('assembly')} : <Text style={{ fontWeight: '700' }}>{tr(lang, sit.point.nom, sit.point.nom_ar)}</Text> – {fmtDistance(sit.point.distanceM)} {t('toward')} {cardinal(sit.point.bearing, lang)}
                      {sit.point.adresse ? ` (${sit.point.adresse})` : ''}</P>
                  )}
                  {o.instruction === 'evacuer' && (sit.route || sit.point) && (
                    <>
                      <Btn title={`🧭 ${t('openNav')}`} onPress={() => Linking.openURL(navigationUrl(pos, sit.route?.coordinates ?? [[sit.point!.lon, sit.point!.lat]], sit.point ? { lon: sit.point.lon, lat: sit.point.lat } : null))} />
                      <P small muted>{t('navWarning')}</P>
                    </>
                  )}
                </View>
              )}
              {!sit && o.routes.length > 0 && <P small>➜ {t('route')} : {o.routes.map((r) => tr(lang, r.nom, r.nom_ar)).join(' · ')}</P>}
              {!sit && o.points.length > 0 && <P small>📍 {t('assembly')} : {o.points.map((p) => tr(lang, p.nom, p.nom_ar)).join(' · ')}</P>}
              {g?.instructions?.[o.instruction] && (
                <View style={{ gap: 4 }}><P bold>{t('whatToDo')}</P><Bullets items={g.instructions[o.instruction][lang] ?? g.instructions[o.instruction].fr} /></View>
              )}
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <View style={{ flex: 1 }}><Btn title={`🗺️ ${t('map')}`} variant="secondary" onPress={() => goTab?.('map')} /></View>
                <View style={{ flex: 1 }}><Btn title="📞 14" variant="danger" onPress={() => Linking.openURL('tel:14')} /></View>
              </View>
            </View>
          </View>
        );
      })}

      {active.length > 0 && (
        <Card>
          <Btn title={`📍 ${t('amIConcerned')}`} big onPress={locate} busy={busy} />
          {pos && <P small muted>±{pos.acc} m</P>}
          {msg ? <P color="#b91c1c">{msg}</P> : null}
          <P small muted>{t('positionLocal')}</P>
        </Card>
      )}

      {orders.filter((o) => o.status === 'levee').map((o) => (
        <Card key={o.id} accent="#15803d"><P bold>{SAFETY_LABELS.fin_alerte.icon} {tr(lang, SAFETY_LABELS.fin_alerte.fr, SAFETY_LABELS.fin_alerte.ar)} – {o.reference}</P>
          <P small muted>{t('lifted')} {when(o.lifted_at, lang)} · {o.communes.slice(0, 5).join(', ')}</P></Card>
      ))}

      {notices.map((n) => (
        <Card key={n.id} accent={['consigne_officielle', 'alerte_prioritaire', 'alerte'].includes(n.level) ? '#b91c1c' : '#f59e0b'}>
          <P bold>{tr(lang, n.title, n.title_ar)}</P><P>{tr(lang, n.body, n.body_ar)}</P>
          <P small muted>{(lang === 'ar' ? n.wilaya_ar : n.wilaya) ?? 'National'} · {when(n.created_at, lang)}{n.is_demo ? ' [démo]' : ''}</P>
        </Card>
      ))}

      {g?.toujours && <Card accent="#b91c1c"><P bold>{t('always')}</P><Bullets items={g.toujours[lang] ?? g.toujours.fr} /></Card>}
    </Screen>
  );
}

// ------------------------------------------------------------------ Wilayas suivies (dans Réglages)
export function FollowedWilayas() {
  const { t, lang } = useT();
  const { onFollowChange } = useApp();
  const [all, setAll] = useState<any[]>(WILAYAS); // référentiel embarqué : la liste s'affiche même sans connexion
  const [sel, setSel] = useState<number[]>(getFollowed());
  const [q, setQ] = useState('');
  const [auto, setAuto] = useState(getAutoCheck());
  const [msg, setMsg] = useState('');
  useEffect(() => { loadWilayas().then((r) => setAll(r.data ?? [])); }, []);
  const update = (w: number[]) => { setSel(w); setFollowed(w); onFollowChange?.(w); };
  const suggest = async () => {
    setMsg('');
    const p = await readPositionOnce().catch((e) => ({ error: e.message }));
    if ('error' in p) { setMsg(String(p.error)); return; }
    try {
      const r = await api('/public/locate', { body: { lon: p.lon, lat: p.lat } });
      if (r.wilaya_code) { update([...new Set([...sel, r.wilaya_code])]); setMsg(`✓ ${lang === 'ar' ? r.wilaya_ar : r.wilaya}${r.commune ? ` (${r.commune})` : ''}`); }
      else setMsg(lang === 'ar' ? 'خارج الولايات المعروفة' : 'Position hors des wilayas connues');
    } catch {
      // Hors connexion : chef-lieu le plus proche (approximation signalée ; à corriger si besoin dans la liste)
      const w = nearestWilayaApprox(p);
      update([...new Set([...sel, w.code])]);
      setMsg(lang === 'ar' ? `✓ ${w.nom_ar} (تقريبي، دون اتصال: أقرب مقر ولاية)` : `✓ ${w.nom_fr} (approximatif, hors connexion : chef-lieu le plus proche à ${w.distance_km} km – vérifiez)`);
    }
  };
  const shown = all.filter((w) => !q || `${w.code} ${w.nom_fr} ${w.nom_ar}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <Card>
      <P bold>{t('followed')} ({sel.length})</P>
      {sel.length === 0 && <P small muted>{t('followAll')}</P>}
      <Btn title={`📍 ${t('suggest')}`} variant="secondary" onPress={suggest} />
      {msg ? <P small>{msg}</P> : null}
      <Input label={t('search')} value={q} onChangeText={setQ} />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
        {shown.map((w) => {
          const on = sel.includes(w.code);
          return (
            <Pressable key={w.code} onPress={() => update(on ? sel.filter((x) => x !== w.code) : [...sel, w.code])} accessibilityRole="checkbox" accessibilityState={{ checked: on }}
              style={{ borderWidth: 1, borderColor: on ? '#b91c1c' : '#d1d5db', backgroundColor: on ? '#fee2e2' : '#fff', borderRadius: 16, paddingHorizontal: 10, paddingVertical: 6 }}>
              <Text style={{ fontSize: 13, color: on ? '#991b1b' : '#374151', fontWeight: on ? '700' : '400' }}>{String(w.code).padStart(2, '0')} {lang === 'ar' ? w.nom_ar : w.nom_fr}</Text>
            </Pressable>
          );
        })}
      </View>
      <Pressable onPress={() => { setAuto(!auto); setAutoCheck(!auto); }} accessibilityRole="switch" accessibilityState={{ checked: auto }} style={{ flexDirection: 'row', gap: 8, alignItems: 'center', paddingTop: 6 }}>
        <Text style={{ fontSize: 20 }}>{auto ? '☑️' : '⬜'}</Text><View style={{ flex: 1 }}><P small>{t('autoCheck')}</P></View>
      </Pressable>
    </Card>
  );
}
