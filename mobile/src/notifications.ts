/**
 * Notifications : push (Expo / FCM) si un projet EAS est configuré ; sinon mécanisme alternatif
 * par interrogation périodique des consignes publiées, avec notification locale.
 */
import { Platform } from 'react-native';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { api, EAS_PROJECT_ID, PROFILE } from './core';

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }),
});

export async function setupNotifications(opts: { wilaya?: number | null; wilayas?: number[]; lang: 'fr' | 'ar' }) {
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('alertes', { name: 'Alertes incendie', importance: Notifications.AndroidImportance.MAX, vibrationPattern: [0, 400, 200, 400] });
  }
  const perm = await Notifications.requestPermissionsAsync();
  if (!perm.granted) return { push: false, reason: 'permission refusée' };
  if (!Device.isDevice || !EAS_PROJECT_ID) return { push: false, reason: EAS_PROJECT_ID ? 'émulateur' : 'projet EAS non configuré : interrogation périodique' };
  try {
    const t = await Notifications.getExpoPushTokenAsync({ projectId: EAS_PROJECT_ID });
    await api('/mobile/push-tokens', { body: { token: t.data, platform: Platform.OS === 'ios' ? 'ios' : 'android', profile: PROFILE, wilaya_code: opts.wilaya ?? null, wilaya_codes: opts.wilayas ?? [], lang: opts.lang } });
    return { push: true };
  } catch (e: any) {
    return { push: false, reason: e.message };
  }
}

/** Mécanisme alternatif : nouvelles consignes publiques → notification locale. */
let seen = new Set<number>();
let first = true;
export async function pollNotices(wilaya: number | null, lang: 'fr' | 'ar', followed?: number[]) {
  let list = await api<any[]>(`/public/notices${wilaya ? `?wilaya=${wilaya}` : ''}`);
  // Application citoyenne : messages nationaux + wilayas suivies (filtrage local)
  if (followed?.length) list = list.filter((n) => n.wilaya_code == null || followed.includes(n.wilaya_code));
  for (const n of list) {
    if (n.safety_order_id) { seen.add(n.id); continue; } // ordres de sécurité : notifiés par population.ts (sans doublon)
    if (!seen.has(n.id) && !first) {
      await Notifications.scheduleNotificationAsync({
        content: { title: lang === 'ar' && n.title_ar ? n.title_ar : n.title, body: lang === 'ar' && n.body_ar ? n.body_ar : n.body, data: { notice_id: n.id } },
        trigger: null,
      });
    }
    seen.add(n.id);
  }
  first = false;
  return list;
}
export const resetNoticeCache = () => { seen = new Set(); first = true; };
