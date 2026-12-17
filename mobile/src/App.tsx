import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as Localization from 'expo-localization';
import * as SecureStore from 'expo-secure-store';
import NetInfo from '@react-native-community/netinfo';
import { flushQueue, loadSession, PROFILE, PROFILE_INFO, translate, type Lang } from './core';
import * as Notifications from 'expo-notifications';
import { pollNotices, setupNotifications } from './notifications';
import { checkNewOrders, getFollowed, markOrderSeen } from './population';
import { AppCtx, TabBar } from './ui';
import { MyReportsScreen, ReportScreen } from './screens/citizen';
import { DangerScreen, SafetyScreen } from './screens/safety';
import { LoginScreen, MapScreen, NoticesScreen, SettingsScreen } from './screens/common';
import { AlertsScreen, DroneMissionsScreen, LookoutScreen, ManagementScreen, MissionsScreen, ObservationScreen } from './screens/pro';

/** Onglets par profil : chaque application n'embarque que les écrans de son public. */
const TABS: Record<string, [string, Parameters<typeof translate>[1], () => JSX.Element][]> = {
  citizen: [['report', 'report', ReportScreen], ['safety', 'safety', SafetyScreen], ['danger', 'danger', DangerScreen], ['map', 'map', MapScreen], ['mine', 'mineShort', MyReportsScreen], ['settings', 'settings', SettingsScreen]],
  'forest-agent': [['alerts', 'alerts', AlertsScreen], ['observe', 'observe', ObservationScreen], ['missions', 'missions', MissionsScreen], ['map', 'map', MapScreen], ['settings', 'settings', SettingsScreen]],
  lookout: [['lookout', 'lookout', LookoutScreen], ['alerts', 'alerts', AlertsScreen], ['notices', 'notices', NoticesScreen], ['settings', 'settings', SettingsScreen]],
  'drone-operator': [['missions', 'missions', MissionsScreen], ['map', 'map', MapScreen], ['alerts', 'alerts', AlertsScreen], ['settings', 'settings', SettingsScreen]],
  management: [['summary', 'summary', ManagementScreen], ['alerts', 'alerts', AlertsScreen], ['drones', 'drones', DroneMissionsScreen], ['map', 'map', MapScreen], ['notices', 'notices', NoticesScreen], ['settings', 'settings', SettingsScreen]],
};

export default function App() {
  const [lang, setLangState] = useState<Lang>(Localization.getLocales()[0]?.languageCode === 'ar' ? 'ar' : 'fr');
  const [online, setOnline] = useState(true);
  const [user, setUser] = useState<any>(null);
  const [ready, setReady] = useState(false);
  const tabs = TABS[PROFILE];
  const [tab, setTab] = useState(tabs[0][0]);
  const [followed, setFollowedState] = useState<number[]>(PROFILE === 'citizen' ? getFollowed() : []);

  useEffect(() => {
    (async () => {
      const l = await SecureStore.getItemAsync('lang');
      if (l === 'fr' || l === 'ar') setLangState(l);
      setUser(await loadSession());
      setReady(true);
    })();
    return NetInfo.addEventListener((st) => setOnline(!!st.isConnected));
  }, []);
  useEffect(() => {
    if (!ready || (PROFILE_INFO.requiresLogin && !user)) return;
    setupNotifications({ wilaya: user?.wilayaCode ?? null, wilayas: followed, lang }).catch(() => {});
    flushQueue().catch(() => {});
    // Mécanisme alternatif aux notifications push : consignes et ordres de mise en sécurité interrogés régulièrement
    const tick = () => {
      pollNotices(PROFILE === 'citizen' ? null : user?.wilayaCode ?? null, lang, PROFILE === 'citizen' ? followed : undefined).catch(() => {});
      if (PROFILE === 'citizen') checkNewOrders(lang).catch(() => {});
    };
    const id = setInterval(tick, 3 * 60_000);
    tick();
    // Notification (push ou locale) touchée → ouvrir l'écran des consignes
    const sub = Notifications.addNotificationResponseReceivedListener((r) => {
      const d: any = r.notification.request.content.data ?? {};
      if (d.safety_order_id) { markOrderSeen(Number(d.safety_order_id)); if (PROFILE === 'citizen') setTab('safety'); }
    });
    const recv = Notifications.addNotificationReceivedListener((n) => {
      const d: any = n.request.content.data ?? {};
      if (d.safety_order_id) markOrderSeen(Number(d.safety_order_id)); // évite la notification locale en double
    });
    return () => { clearInterval(id); sub.remove(); recv.remove(); };
  }, [ready, user, lang, followed]);

  const setLang = (l: Lang) => { setLangState(l); SecureStore.setItemAsync('lang', l); };
  if (!ready) return <View style={{ flex: 1, backgroundColor: '#163a28' }} />;
  const Current = tabs.find((x) => x[0] === tab)?.[2] ?? tabs[0][2];
  return (
    <AppCtx.Provider value={{ lang, setLang, online, user, setUser, goTab: setTab, onFollowChange: setFollowedState }}>
      <StatusBar style="light" />
      {PROFILE_INFO.requiresLogin && !user ? <LoginScreen /> : (
        <View style={{ flex: 1 }}>
          <View style={{ flex: 1 }}><Current /></View>
          <TabBar tabs={tabs.map(([k, l]) => ({ key: k, label: translate(lang, l) }))} current={tab} onChange={setTab} />
        </View>
      )}
    </AppCtx.Provider>
  );
}
