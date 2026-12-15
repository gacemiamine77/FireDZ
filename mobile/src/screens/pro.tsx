import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import * as Location from 'expo-location';
import * as ImagePicker from 'expo-image-picker';
import { api, enqueue, getUser } from '../core';
import { Btn, Card, Input, P, Screen, Toggle, useApp, useT } from '../ui';

const LEVEL_COLOR: Record<string, string> = { basse: '#6b7280', moyenne: '#d97706', haute: '#ea580c', critique: '#dc2626' };

async function currentPosition() {
  const perm = await Location.requestForegroundPermissionsAsync();
  if (!perm.granted) throw new Error('Autorisation de localisation refusée');
  const l = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
  return { lon: l.coords.longitude, lat: l.coords.latitude, accuracy_m: Math.round(l.coords.accuracy ?? 30) };
}

/** Alertes du secteur (wilaya de l'agent, ou 50 km autour de sa position). */
export function AlertsScreen() {
  const { t } = useT();
  const [list, setList] = useState<any[]>([]);
  const [err, setErr] = useState('');
  const load = async (near = false) => {
    setErr('');
    try {
      const q = near ? await currentPosition() : null;
      setList(await api(`/mobile/alerts${q ? `?lon=${q.lon}&lat=${q.lat}&radius_km=50` : ''}`));
    } catch (e: any) { setErr(e.message); }
  };
  useEffect(() => { load(); }, []);
  return (
    <Screen title={t('alerts')}>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <View style={{ flex: 1 }}><Btn title="Ma wilaya" variant="secondary" onPress={() => load(false)} /></View>
        <View style={{ flex: 1 }}><Btn title="Autour de moi (50 km)" variant="secondary" onPress={() => load(true)} /></View>
      </View>
      {err ? <P color="#b91c1c">{err}</P> : null}
      {list.length === 0 && <P muted>{t('none')}</P>}
      {list.map((a) => (
        <Card key={a.id} accent={LEVEL_COLOR[a.priority_level]}>
          <P bold>{a.code} – {a.priority_level.toUpperCase()} ({Math.round(a.priority_score)})</P>
          <P small>{a.status.replace(/_/g, ' ')} · {a.wilaya ?? ''}{a.distance_km != null ? ` · ${a.distance_km} km` : ''}{a.is_demo ? ' · démo' : ''}</P>
          <P small muted>{a.source_types.join(', ')} · {new Date(a.last_observed_at).toLocaleString()}</P>
        </Card>
      ))}
    </Screen>
  );
}

/** Observation de terrain géolocalisée (hors connexion possible). */
export function ObservationScreen() {
  const { t } = useT();
  const [desc, setDesc] = useState('');
  const [pos, setPos] = useState<any>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const send = () => {
    const id = enqueue('sync_item', { type: 'observation', payload: { source_type: 'agent_forestier', ...pos, description: desc || 'Départ de feu constaté', observed_at: new Date().toISOString(), confidence: 0.95 } });
    if (photo) enqueue('media', { owner_type: 'observation', owner_id: id, kind: 'photo', lon: pos.lon, lat: pos.lat, taken_at: new Date().toISOString() }, photo);
    setMsg(t('queued')); setDesc(''); setPhoto(null);
  };
  return (
    <Screen title={t('observe')}>
      <Card>
        <Btn title={`📍 ${t('useGps')}`} onPress={async () => { try { setPos(await currentPosition()); } catch (e: any) { setMsg(e.message); } }} />
        {pos && <P small muted>{pos.lat.toFixed(5)}, {pos.lon.toFixed(5)} ±{pos.accuracy_m} m</P>}
        <Btn title={`📷 ${t('addPhoto')}`} variant="secondary" onPress={async () => { const r = await ImagePicker.launchCameraAsync({ quality: 0.6 }); if (!r.canceled) setPhoto(r.assets[0].uri); }} />
        <Input label={t('description')} value={desc} onChangeText={setDesc} multiline />
      </Card>
      {msg ? <P>{msg}</P> : null}
      <Btn title={t('send')} big disabled={!pos} onPress={send} />
    </Screen>
  );
}

/** Interface simplifiée du poste de vigie : grands boutons, visée par la boussole du téléphone. */
export function LookoutScreen() {
  const { t } = useT();
  const [posts, setPosts] = useState<any[]>([]);
  const [post, setPost] = useState<any>(null);
  const [smoke, setSmoke] = useState(true);
  const [flames, setFlames] = useState(false);
  const [az, setAz] = useState('');
  const [dist, setDist] = useState('');
  const [vis, setVis] = useState<'bonne' | 'moyenne' | 'mauvaise'>('bonne');
  const [msg, setMsg] = useState('');
  const sub = useRef<Location.LocationSubscription | null>(null);
  useEffect(() => {
    api<any[]>('/resources/lookouts').then((l) => {
      const ops = l.filter((x) => x.status === 'operationnel');
      setPosts(ops);
      const u = getUser();
      setPost(ops.find((x) => x.wilaya_code === u?.wilayaCode) ?? ops[0] ?? null);
    }).catch((e) => setMsg(e.message));
    return () => sub.current?.remove();
  }, []);
  const aim = async () => {
    const perm = await Location.requestForegroundPermissionsAsync();
    if (!perm.granted) return;
    sub.current?.remove();
    sub.current = await Location.watchHeadingAsync((h) => setAz(String(Math.round(h.trueHeading >= 0 ? h.trueHeading : h.magHeading))));
    setTimeout(() => { sub.current?.remove(); sub.current = null; }, 8000);
  };
  const send = () => {
    enqueue('sync_item', { type: 'lookout_observation', payload: { lookout_id: post.id, smoke, flames, azimuth_deg: Number(az) % 360, distance_km: Number(dist), visibility: vis, observed_at: new Date().toISOString() } });
    setMsg(`${t('queued')} – ${new Date().toLocaleTimeString()}`); setAz(''); setDist('');
  };
  return (
    <Screen title={t('lookout')}>
      <Card><P bold>{post ? post.nom : '—'}</P>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>{posts.slice(0, 8).map((p) => <Btn key={p.id} title={p.code} variant={post?.id === p.id ? 'primary' : 'secondary'} onPress={() => setPost(p)} />)}</View></Card>
      <View style={{ flexDirection: 'row', gap: 10 }}><Toggle label={t('smoke')} value={smoke} onChange={setSmoke} /><Toggle label={t('flames')} value={flames} onChange={setFlames} /></View>
      <Card>
        <Btn title={`🧭 ${t('aim')}`} variant="secondary" onPress={aim} />
        <Input label={t('azimuth')} value={az} onChangeText={setAz} keyboardType="numeric" style={{ fontSize: 28 }} />
        <Input label={t('distance')} value={dist} onChangeText={setDist} keyboardType="decimal-pad" style={{ fontSize: 28 }} />
        <View style={{ flexDirection: 'row', gap: 6 }}>{(['bonne', 'moyenne', 'mauvaise'] as const).map((v) => <View key={v} style={{ flex: 1 }}><Btn title={v} variant={vis === v ? 'primary' : 'secondary'} onPress={() => setVis(v)} /></View>)}</View>
      </Card>
      {msg ? <Card accent="#16a34a"><P>{msg}</P></Card> : null}
      <Btn title={t('send')} big variant="danger" disabled={!post || !az || !dist || (!smoke && !flames)} onPress={send} />
    </Screen>
  );
}

/** Missions de reconnaissance (agents et télépilotes) : démarrage, photos, relevé GPS du front, résultat. */
export function MissionsScreen() {
  const { t } = useT();
  const [list, setList] = useState<any[]>([]);
  const [err, setErr] = useState('');
  const [track, setTrack] = useState<{ mission: string; pts: [number, number][] } | null>(null);
  const watch = useRef<Location.LocationSubscription | null>(null);
  const load = () => api<any[]>('/mobile/missions').then(setList).catch((e) => setErr(e.message));
  useEffect(() => { load(); return () => watch.current?.remove(); }, []);

  const startTrack = async (m: any) => {
    const perm = await Location.requestForegroundPermissionsAsync();
    if (!perm.granted) return;
    setTrack({ mission: m.id, pts: [] });
    watch.current = await Location.watchPositionAsync({ accuracy: Location.Accuracy.BestForNavigation, distanceInterval: 15 },
      (l) => setTrack((tr) => tr && { ...tr, pts: [...tr.pts, [l.coords.longitude, l.coords.latitude]] }));
  };
  const stopTrack = (m: any) => {
    watch.current?.remove(); watch.current = null;
    if (track && track.pts.length >= 3) {
      const ring = [...track.pts, track.pts[0]];
      // Contour du front relevé en marchant ou à partir des positions du drone → périmètre observé
      api('/alerts/' + m.alert_id).then((a) => {
        if (a.fire_id) enqueue('sync_item', { type: 'perimeter', payload: { fire_id: a.fire_id, observed_at: new Date().toISOString(), source: 'gps_terrain', geometry: { type: 'Polygon', coordinates: [ring] }, comment: `Relevé GPS mission ${m.id.slice(0, 8)}` } });
      }).catch(() => {});
    }
    setTrack(null);
  };
  return (
    <Screen title={t('missions')}>
      <Btn title={t('refresh')} variant="secondary" onPress={load} />
      {err ? <P color="#b91c1c">{err}</P> : null}
      {list.length === 0 && <P muted>{t('none')}</P>}
      {list.map((m) => (
        <Card key={m.id} accent={m.status === 'en_cours' ? '#7c3aed' : '#0e7490'}>
          <P bold>{m.alert_code} – {m.resource_type} {m.proposal?.code ?? ''}</P>
          <P small>{m.status} · cible {m.lat.toFixed(4)}, {m.lon.toFixed(4)} ±{Math.round(m.location_uncertainty_m)} m{m.is_demo ? ' · démo' : ''}</P>
          {(m.proposal?.warnings ?? []).map((w: string) => <P key={w} small color="#b45309">⚠ {w}</P>)}
          {m.status === 'validee' && <Btn title={t('start')} onPress={() => { enqueue('sync_item', { type: 'mission_start', payload: { mission_id: m.id } }); setTimeout(load, 1500); }} />}
          <Btn title={`📷 ${t('addPhoto')}`} variant="secondary" onPress={async () => {
            const r = await ImagePicker.launchCameraAsync({ quality: 0.7 });
            if (r.canceled) return;
            let pos: any = {}; try { pos = await currentPosition(); } catch { /* sans position */ }
            enqueue('media', { owner_type: 'mission', owner_id: m.id, kind: 'photo', lon: pos.lon, lat: pos.lat, taken_at: new Date().toISOString() }, r.assets[0].uri);
          }} />
          {track?.mission === m.id
            ? <Btn title={`■ Terminer le relevé (${track?.pts.length ?? 0} points)`} variant="danger" onPress={() => stopTrack(m)} />
            : <Btn title="Relever le contour du feu (GPS)" variant="secondary" disabled={!!track} onPress={() => startTrack(m)} />}
          <View style={{ flexDirection: 'row', gap: 6 }}>
            {([['feu_confirme', t('fireConfirmed')], ['pas_de_feu', t('noFire')], ['indetermine', t('undetermined')]] as const).map(([k, l]) => (
              <View key={k} style={{ flex: 1 }}><Btn title={l} variant={k === 'feu_confirme' ? 'danger' : 'secondary'} onPress={() => { enqueue('sync_item', { type: 'mission_result', payload: { mission_id: m.id, result: k, comment: `${l} (application mobile)` } }); setTimeout(load, 1500); }} /></View>
            ))}
          </View>
        </Card>
      ))}
      <P small muted>Aucune commande n'est envoyée au drone : le pilotage relève du télépilote et des procédures réglementaires.</P>
    </Screen>
  );
}

/** Synthèse pour les responsables (ne remplace pas l'interface du centre de surveillance). */
export function ManagementScreen() {
  const { t } = useT();
  const { user } = useApp();
  const [d, setD] = useState<any>(null);
  const [fires, setFires] = useState<any[]>([]);
  const [alerts, setAlerts] = useState<any[]>([]);
  const [risk, setRisk] = useState<any[]>([]);
  const [err, setErr] = useState('');
  const load = async () => {
    try {
      const [s, f, a, r] = await Promise.all([api('/dashboard/summary'), api('/fires?status=actif&historical=false'), api('/alerts?level=critique,haute&open=true&pageSize=20'), api('/risk/maps/latest')]);
      setD(s); setFires(f.items); setAlerts(a.items); setRisk(r);
    } catch (e: any) { setErr(e.message); }
  };
  useEffect(() => { load(); }, []);
  const k = d?.kpi;
  return (
    <Screen title={t('summary')}>
      <Btn title={t('refresh')} variant="secondary" onPress={load} />
      {err ? <P color="#b91c1c">{err}</P> : null}
      {k && (
        <Card>
          <P bold>Incendies actifs : {k.active_fires} · Alertes en attente : {k.pending_alerts}</P>
          <P>Missions ouvertes : {k.open_missions} · Drones disponibles : {k.drones_available}/{k.drones_total}</P>
          <P>Stations opérationnelles : {k.stations_operational}/{k.stations_total}</P>
          <P>Surface brûlée (saison) : {Math.round(k.burned_season_ha)} ha</P>
        </Card>
      )}
      <P bold>Incendies actifs</P>
      {fires.map((f) => <Card key={f.id} accent="#b91c1c"><P bold>{f.code} – {f.wilaya}</P><P small>{f.last_area_ha ? `${Number(f.last_area_ha).toFixed(1)} ha observés` : 'pas de périmètre'} · détecté {new Date(f.first_detected_at).toLocaleString()}</P></Card>)}
      <P bold>Alertes prioritaires</P>
      {alerts.map((a) => <Card key={a.id} accent={LEVEL_COLOR[a.priority_level]}><P bold>{a.code} ({Math.round(a.priority_score)})</P><P small>{a.status.replace(/_/g, ' ')} · {a.wilaya}</P></Card>)}
      <P bold>Cartes de danger et de risque</P>
      {risk.map((m) => <Card key={m.id}><P>{m.metadata?.titre}</P><P small muted>{m.classes?.method} – non calibré</P></Card>)}
      <P small muted>{user?.fullName}</P>
    </Screen>
  );
}
