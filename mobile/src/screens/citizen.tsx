import { useEffect, useState } from 'react';
import { Image, Linking, View } from 'react-native';
import * as Location from 'expo-location';
import * as ImagePicker from 'expo-image-picker';
import { validateReportDraft } from '@fdz/shared';
import { SightingCard, type Sighting } from '../compass';
import { api, enqueue, listQueue, myReports, onQueueChange, uuid, flushQueue } from '../core';
import { Btn, Card, Input, P, Screen, Toggle, useApp, useT } from '../ui';

const ERR: Record<string, { fr: string; ar: string }> = {
  smoke_or_flames: { fr: 'Indiquez fumée et/ou flammes', ar: 'حدد الدخان و/أو اللهب' },
  position: { fr: 'Position requise', ar: 'الموقع مطلوب' },
  position_outside: { fr: 'Position hors du territoire couvert', ar: 'الموقع خارج المنطقة المغطاة' },
  phone: { fr: 'Numéro de téléphone invalide', ar: 'رقم الهاتف غير صالح' },
  bearing: { fr: 'Direction invalide (0 à 359°)', ar: 'اتجاه غير صالح' },
  distance: { fr: 'Distance invalide (20 m à 40 km)', ar: 'مسافة غير صالحة' },
  distance_sans_direction: { fr: 'Fixez d\'abord la direction', ar: 'ثبّت الاتجاه أولا' },
};

export function ReportScreen() {
  const { t, lang } = useT();
  const { online } = useApp();
  const [smoke, setSmoke] = useState(false);
  const [flames, setFlames] = useState(false);
  const [pos, setPos] = useState<{ lon: number; lat: number; acc?: number } | null>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const [desc, setDesc] = useState('');
  const [phone, setPhone] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [sight, setSight] = useState<Sighting>({});

  // La position n'est demandée QUE sur action explicite de l'utilisateur
  const locate = async () => {
    setBusy(true);
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (!perm.granted) { setMsg(lang === 'ar' ? 'تم رفض إذن الموقع' : 'Autorisation de localisation refusée'); return; }
      const l = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      setPos({ lon: l.coords.longitude, lat: l.coords.latitude, acc: Math.round(l.coords.accuracy ?? 0) });
    } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  };
  const takePhoto = async () => {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) return;
    const r = await ImagePicker.launchCameraAsync({ quality: 0.6, exif: false });
    if (!r.canceled) setPhoto(r.assets[0].uri);
  };
  const send = () => {
    const id = uuid();
    const draft = { lon: pos?.lon, lat: pos?.lat, location_method: 'gps' as const, gps_accuracy_m: pos?.acc, smoke, flames,
      description: desc || undefined, contact_phone: phone || undefined, lang, observed_at: new Date().toISOString(), client_uuid: id, ...sight };
    const errs = validateReportDraft(draft);
    if (errs.length) { setMsg(errs.map((e) => ERR[e]?.[lang] ?? e).join(' · ')); return; }
    const { client_uuid, ...payload } = draft;
    enqueue('public_report', payload, photo, client_uuid);
    setMsg(online ? t('sent') + ' / ' + t('queued') : t('queued'));
    setSmoke(false); setFlames(false); setPhoto(null); setDesc(''); setPos(null); setSight({});
  };

  return (
    <Screen title={t('reportTitle')}>
      <Card accent="#b91c1c"><P bold color="#b91c1c">{t('emergency')}</P><Btn title="📞 14" variant="danger" onPress={() => Linking.openURL('tel:14')} /></Card>
      <P bold>{lang === 'ar' ? 'ماذا ترى؟' : 'Que voyez-vous ?'}</P>
      <View style={{ flexDirection: 'row', gap: 10 }}><Toggle label={`💨 ${t('smoke')}`} value={smoke} onChange={setSmoke} /><Toggle label={`🔥 ${t('flames')}`} value={flames} onChange={setFlames} /></View>
      <Card>
        <Btn title={`📍 ${t('useGps')}`} onPress={locate} busy={busy} />
        {pos && <P small muted>{t('positionOk')} : {pos.lat.toFixed(5)}, {pos.lon.toFixed(5)} (±{pos.acc} m)</P>}
        <P small muted>{t('privacy')}</P>
      </Card>
      <SightingCard value={sight} onChange={setSight} />
      <Card>
        <Btn title={`📷 ${t('addPhoto')}`} variant="secondary" onPress={takePhoto} />
        {photo && <Image source={{ uri: photo }} style={{ height: 140, borderRadius: 8 }} />}
        <Input label={t('description')} value={desc} onChangeText={setDesc} multiline maxLength={1000} />
        <Input label={t('phone')} value={phone} onChangeText={setPhone} keyboardType="phone-pad" />
      </Card>
      {msg ? <Card accent="#2563eb"><P>{msg}</P></Card> : null}
      <Btn title={t('send')} big variant="danger" disabled={(!smoke && !flames) || !pos} onPress={send} />
    </Screen>
  );
}

export function MyReportsScreen() {
  const { t, lang } = useT();
  const [queue, setQueue] = useState(listQueue());
  const [statuses, setStatuses] = useState<Record<string, any>>({});
  const refresh = async () => {
    await flushQueue();
    setQueue(listQueue());
    for (const r of myReports()) {
      try { const s = await api(`/public/reports/${r.reference}`); setStatuses((x) => ({ ...x, [r.reference]: s })); } catch { /* hors connexion */ }
    }
  };
  useEffect(() => { refresh(); return onQueueChange(() => setQueue(listQueue())); }, []);
  const reports = queue.filter((q) => q.kind === 'public_report');
  return (
    <Screen title={t('myReports')}>
      <Btn title={t('refresh')} variant="secondary" onPress={refresh} />
      {reports.length === 0 && <P muted>{t('none')}</P>}
      {reports.map((r) => {
        const st = r.server_ref ? statuses[r.server_ref] : null;
        return (
          <Card key={r.client_uuid} accent={r.status === 'transmis' ? '#16a34a' : r.status === 'rejete' ? '#b91c1c' : '#f59e0b'}>
            <P bold>{r.server_ref ?? '—'}</P>
            <P small muted>{new Date(r.created_at).toLocaleString(lang === 'ar' ? 'ar-DZ' : 'fr-DZ')}</P>
            <P>{r.status === 'transmis' ? t('sent') : r.status === 'rejete' ? `${t('failed')} : ${r.last_error}` : t('pending')}</P>
            {st && <P bold>{t('status')} : {st.label[lang]}</P>}
          </Card>
        );
      })}
    </Screen>
  );
}
