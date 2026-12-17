/**
 * Noyau de l'application mobile : configuration du profil, API, session, langue, file d'attente hors connexion.
 */
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';
import * as Crypto from 'expo-crypto';
import { Paths, File, Directory } from 'expo-file-system';
import NetInfo from '@react-native-community/netinfo';
import { MOBILE_PROFILES, type MobileProfile, type SyncItem, type SyncResult } from '@fdz/shared';

const extra = (Constants.expoConfig?.extra ?? {}) as { profile: MobileProfile; apiUrl: string; color: string; configPin?: string; allowHttp?: boolean; eas?: { projectId?: string } };
export const PROFILE: MobileProfile = extra.profile ?? 'citizen';
export const PROFILE_INFO = MOBILE_PROFILES[PROFILE];
/** Adresse d'origine, fixée à la compilation. Elle peut être remplacée dans les réglages (voir setApiUrl). */
export const DEFAULT_API_URL = (extra.apiUrl ?? 'http://10.0.2.2:4000').replace(/\/+$/, '');
/** Code exigé pour changer l'adresse dans l'application CITOYENNE (absent = changement impossible pour le public). */
export const CONFIG_PIN = extra.configPin || null;
export const ALLOW_HTTP = !!extra.allowHttp || DEFAULT_API_URL.startsWith('http://');
let apiUrlCache: string | null = null;
/** Adresse du serveur en vigueur : celle des réglages si elle a été changée, sinon celle d'origine. */
export function getApiUrl(): string {
  if (apiUrlCache === null) apiUrlCache = kvGet<string | null>('serveur', null) ?? DEFAULT_API_URL;
  return apiUrlCache;
}
export const COLOR = extra.color ?? '#163a28';
export const EAS_PROJECT_ID = extra.eas?.projectId;
export const uuid = () => Crypto.randomUUID();

// ------------------------------------------------------------------ Session
let token: string | null = null;
let currentUser: any = null;
export async function loadSession() {
  token = await SecureStore.getItemAsync('token');
  const u = await SecureStore.getItemAsync('user');
  currentUser = u ? JSON.parse(u) : null;
  return currentUser;
}
export async function saveSession(t: string | null, user: any) {
  token = t; currentUser = user;
  if (t) { await SecureStore.setItemAsync('token', t); await SecureStore.setItemAsync('user', JSON.stringify(user)); }
  else { await SecureStore.deleteItemAsync('token'); await SecureStore.deleteItemAsync('user'); }
}
export const getUser = () => currentUser;
/** En-tête d'authentification pour les images protégées (photos de mission). */
export const authHeaders = (): Record<string, string> => (token ? { Authorization: `Bearer ${token}` } : {});

export class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; form?: FormData; timeoutMs?: number } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 20000);
  try {
    const res = await fetch(`${getApiUrl()}/api${path}`, {
      method: opts.method ?? (opts.body !== undefined || opts.form ? 'POST' : 'GET'), headers, signal: ctrl.signal,
      body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
      if (res.status === 401 && token) await saveSession(null, null);
      throw new ApiError(res.status, data?.error ?? `Erreur ${res.status}`);
    }
    return data as T;
  } finally { clearTimeout(timer); }
}

// ------------------------------------------------------------------ Langue (FR / AR, droite-à-gauche)
export type Lang = 'fr' | 'ar';
const T = {
  fr: {
    report: 'Signaler', myReports: 'Mes signalements', map: 'Carte', notices: 'Consignes', settings: 'Réglages', alerts: 'Alertes', missions: 'Missions',
    observe: 'Observation', lookout: 'Vigie', summary: 'Synthèse', drones: 'Drones',
    pendingDecision: 'Constat du télépilote – à décider', pilotSaw: 'Constat', confirmFire: 'Confirmer l\'incendie', reject: 'Infirmer', recheck: 'Nouvelle vérification',
    decisionComment: 'Commentaire (obligatoire pour infirmer ou re-vérifier)', photos: 'Photos', noPhotos: 'Aucune photo reçue pour l\'instant.',
    decided: 'Décision enregistrée.', needOnline: 'Décision impossible hors connexion.', liveHint: 'Flux vidéo en direct : sur la plateforme web (dossier de l\'alerte).',
    pilotProposal: 'Votre constat sera soumis à la décision du responsable de wilaya ou du centre, avec vos photos.',
    reportTitle: 'Signaler un feu', smoke: 'Fumée', flames: 'Flammes', useGps: 'Utiliser ma position', positionOk: 'Position enregistrée', addPhoto: 'Prendre une photo',
    description: 'Description (facultatif)', phone: 'Téléphone (facultatif, réservé aux services habilités)', send: 'Envoyer', queued: 'Enregistré : sera transmis dès le retour du réseau',
    sent: 'Transmis', pending: 'En attente de transmission', failed: 'Échec', reference: 'Référence', status: 'Statut', emergency: 'Danger immédiat : Protection civile 14',
    privacy: 'Votre position n\'est utilisée que pour ce signalement, jamais en continu.', login: 'Connexion', email: 'Courriel', password: 'Mot de passe',
    logout: 'Déconnexion', language: 'Langue', online: 'En ligne', offline: 'Hors connexion', syncNow: 'Synchroniser', queue: 'File d\'attente',
    none: 'Aucun', refresh: 'Actualiser', start: 'Démarrer', result: 'Résultat', fireConfirmed: 'Feu confirmé', noFire: 'Pas de feu', undetermined: 'Indéterminé',
    azimuth: 'Direction (°)', distance: 'Distance (km)', aim: 'Viser avec le téléphone', visibility: 'Visibilité',
    safety: 'Sécurité', danger: 'Danger', mineShort: 'Suivi',
    dangerTitle: 'Danger d\'incendie du jour', dangerNone: 'Aucun bulletin validé par les autorités pour le moment.', dangerAdvice: 'Conseils',
    dangerMethod: 'Calculé à partir de la météo observée (indice FWI), validé par les autorités. Ce n\'est pas une prévision.',
    followHint: 'Choisissez les wilayas à suivre dans Réglages pour recevoir les alertes qui vous concernent.',
    safetyTitle: 'Consignes de sécurité', noOrders: 'Aucune consigne de mise en sécurité en vigueur pour les wilayas suivies.',
    amIConcerned: 'Suis-je concerné ?', inside: 'VOUS ÊTES DANS LA ZONE', outside: 'Vous êtes hors de la zone', fromZone: 'de la zone',
    route: 'Itinéraire à suivre', routeStart: 'Début de l\'itinéraire', assembly: 'Point de rassemblement', openNav: 'Ouvrir l\'itinéraire (Google Maps)',
    navWarning: 'Suivez l\'itinéraire désigné et les forces de l\'ordre. Ne traversez jamais la fumée ou les flammes.',
    whatToDo: 'Que faire ?', lifted: 'Levée', issued: 'Diffusée', sector: 'Secteur', lastUpdate: 'Mise à jour', offlineData: 'hors connexion : dernières informations reçues',
    positionLocal: 'Votre position est comparée à la zone sur votre téléphone ; elle n\'est ni envoyée ni conservée.',
    followed: 'Wilayas suivies', followAll: 'Aucune sélection : vous recevez les alertes de tout le pays.', suggest: 'Proposer ma wilaya (position lue une fois)',
    autoCheck: 'À la réception d\'un ordre, vérifier ma position (sur le téléphone) pour savoir si je suis dans la zone',
    search: 'Rechercher', always: 'En toutes circonstances', toward: 'vers le', at: 'à',
    kindReconnaissance: 'Reconnaissance de zone', kindVerification: 'Vérification d\'alerte', kindSuivi: 'Suivi d\'incendie',
    stDemandee: 'À affecter (plateforme web)', stValidee: 'Affectée – décollage à votre décision', stEnCours: 'En vol',
    urgent: 'URGENT', requestedBy: 'Demandé par', window: 'Créneau', instructions: 'Consignes', drone: 'Drone', pilot: 'Télépilote', zone: 'Zone',
    takeoff: 'Décollage (ma décision)', takeoffConfirm: 'Déclarer le décollage ? Vérifiez autorisations, météo et espace aérien avant de voler.',
    nothing: 'Rien à signaler', fireSpotted: 'Départ de feu repéré', closeMission: 'Clore la mission', report2: 'Compte rendu',
    whereFire: 'Position du départ de feu', dronePos: 'Position du drone', myPos: 'Ma position (GPS)', cancel: 'Annuler',
    noDronePos: 'Pas de position récente du drone : utilisez votre position ou ajoutez l\'emplacement dans le compte rendu.',
    alertCreated: 'Transmis : une alerte à vérifier sera créée (pas un incendie confirmé).', assignWeb: 'Affectation (drone et télépilote) sur la plateforme web.',
    noFlightCmd: 'Aucune commande n\'est envoyée au drone : le pilotage relève du télépilote et des procédures réglementaires.',
  },
  ar: {
    report: 'إبلاغ', myReports: 'بلاغاتي', map: 'الخريطة', notices: 'التعليمات', settings: 'الإعدادات', alerts: 'الإنذارات', missions: 'المهام',
    observe: 'ملاحظة', lookout: 'المراقبة', summary: 'ملخص', drones: 'الطائرات المسيّرة',
    pendingDecision: 'معاينة الطيار عن بُعد – بانتظار القرار', pilotSaw: 'المعاينة', confirmFire: 'تأكيد الحريق', reject: 'نفي', recheck: 'تحقق جديد',
    decisionComment: 'تعليق (إلزامي للنفي أو لإعادة التحقق)', photos: 'الصور', noPhotos: 'لم تُستلم أي صورة بعد.',
    decided: 'سُجّل القرار.', needOnline: 'لا يمكن اتخاذ القرار دون اتصال.', liveHint: 'البث المباشر للفيديو: على المنصة (ملف الإنذار).',
    pilotProposal: 'ستُعرض معاينتك مع صورك على قرار مسؤول الولاية أو المركز.',
    reportTitle: 'الإبلاغ عن حريق', smoke: 'دخان', flames: 'لهب', useGps: 'استخدام موقعي', positionOk: 'تم تسجيل الموقع', addPhoto: 'التقاط صورة',
    description: 'وصف (اختياري)', phone: 'الهاتف (اختياري، للمصالح المؤهلة فقط)', send: 'إرسال', queued: 'تم الحفظ: سيُرسل عند عودة الشبكة',
    sent: 'أُرسل', pending: 'في انتظار الإرسال', failed: 'فشل', reference: 'المرجع', status: 'الحالة', emergency: 'خطر فوري: الحماية المدنية 14',
    privacy: 'يُستخدم موقعك لهذا البلاغ فقط، وليس بشكل مستمر.', login: 'تسجيل الدخول', email: 'البريد الإلكتروني', password: 'كلمة المرور',
    logout: 'تسجيل الخروج', language: 'اللغة', online: 'متصل', offline: 'غير متصل', syncNow: 'مزامنة', queue: 'قائمة الانتظار',
    none: 'لا يوجد', refresh: 'تحديث', start: 'بدء', result: 'النتيجة', fireConfirmed: 'حريق مؤكد', noFire: 'لا يوجد حريق', undetermined: 'غير محدد',
    azimuth: 'الاتجاه (°)', distance: 'المسافة (كم)', aim: 'التصويب بالهاتف', visibility: 'الرؤية',
    safety: 'السلامة', danger: 'الخطر', mineShort: 'المتابعة',
    dangerTitle: 'خطر الحرائق اليوم', dangerNone: 'لا توجد نشرة مصادق عليها من طرف السلطات حاليا.', dangerAdvice: 'نصائح',
    dangerMethod: 'محسوب انطلاقا من الأرصاد الجوية المسجلة (مؤشر FWI) ومصادق عليه من طرف السلطات. ليس توقعا.',
    followHint: 'اختاروا الولايات التي تتابعونها في الإعدادات لتلقي الإنذارات التي تخصكم.',
    safetyTitle: 'تعليمات السلامة', noOrders: 'لا توجد تعليمات سلامة سارية في الولايات المتابعة.',
    amIConcerned: 'هل أنا معني؟', inside: 'أنتم داخل المنطقة', outside: 'أنتم خارج المنطقة', fromZone: 'من المنطقة',
    route: 'المسار الواجب اتباعه', routeStart: 'بداية المسار', assembly: 'نقطة التجمع', openNav: 'فتح المسار (خرائط غوغل)',
    navWarning: 'اتبعوا المسار المحدد وتعليمات قوات الأمن. لا تعبروا أبدا الدخان أو اللهب.',
    whatToDo: 'ماذا أفعل؟', lifted: 'رُفعت', issued: 'صدرت', sector: 'القطاع', lastUpdate: 'آخر تحديث', offlineData: 'غير متصل: آخر المعلومات المستلمة',
    positionLocal: 'تتم مقارنة موقعكم بالمنطقة على هاتفكم؛ لا يُرسل ولا يُحفظ.',
    followed: 'الولايات المتابعة', followAll: 'بدون اختيار: تتلقون إنذارات كامل التراب الوطني.', suggest: 'اقتراح ولايتي (قراءة الموقع مرة واحدة)',
    autoCheck: 'عند استلام أمر، التحقق من موقعي (على الهاتف) لمعرفة إن كنت داخل المنطقة',
    search: 'بحث', always: 'في كل الظروف', toward: 'نحو', at: 'على بعد',
    kindReconnaissance: 'استطلاع منطقة', kindVerification: 'التحقق من إنذار', kindSuivi: 'متابعة حريق',
    stDemandee: 'في انتظار التكليف (المنصة)', stValidee: 'مُكلَّفة – الإقلاع بقرارك', stEnCours: 'في الجو',
    urgent: 'عاجل', requestedBy: 'طلبها', window: 'الفترة الزمنية', instructions: 'التعليمات', drone: 'الطائرة المسيّرة', pilot: 'الطيار عن بُعد', zone: 'المنطقة',
    takeoff: 'الإقلاع (قراري)', takeoffConfirm: 'التصريح بالإقلاع؟ تحقق من الرخص والطقس والمجال الجوي قبل الطيران.',
    nothing: 'لا شيء يُذكر', fireSpotted: 'رُصد اندلاع حريق', closeMission: 'إغلاق المهمة', report2: 'التقرير',
    whereFire: 'موقع اندلاع الحريق', dronePos: 'موقع الطائرة المسيّرة', myPos: 'موقعي (GPS)', cancel: 'إلغاء',
    noDronePos: 'لا موقع حديث للطائرة المسيّرة: استخدم موقعك أو أضف المكان في التقرير.',
    alertCreated: 'أُرسل: سيُنشأ إنذار للتحقق (وليس حريقًا مؤكدًا).', assignWeb: 'التكليف (الطائرة والطيار) على المنصة.',
    noFlightCmd: 'لا يُرسل أي أمر إلى الطائرة المسيّرة: القيادة من صلاحيات الطيار عن بُعد وفق الإجراءات التنظيمية.',
  },
} as const;
export type TKey = keyof typeof T.fr;
export const translate = (lang: Lang, k: TKey) => T[lang][k] ?? T.fr[k];

// ------------------------------------------------------------------ File d'attente hors connexion (SQLite)
const db = SQLite.openDatabaseSync('feux.db');
db.execSync(`CREATE TABLE IF NOT EXISTS queue (
  client_uuid TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, photo TEXT, created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'en_attente', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, server_ref TEXT, transmitted_at TEXT);
CREATE TABLE IF NOT EXISTS my_reports (reference TEXT PRIMARY KEY, created_at TEXT NOT NULL, client_uuid TEXT);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);

/** Petit stockage clé → valeur local (préférences, dernières données reçues pour consultation hors réseau). */
export function kvGet<T>(k: string, def: T): T {
  const r = db.getFirstSync<{ v: string }>(`SELECT v FROM kv WHERE k = ?`, [k]);
  try { return r ? (JSON.parse(r.v) as T) : def; } catch { return def; }
}
export function kvSet(k: string, v: unknown) {
  db.runSync(`INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, [k, JSON.stringify(v)]);
}

export interface QueueRow { client_uuid: string; kind: 'public_report' | 'sync_item' | 'media'; payload: string; photo: string | null; created_at: string; status: string; attempts: number; last_error: string | null; server_ref: string | null; transmitted_at: string | null }

/** Copie la photo dans le stockage permanent de l'application (le cache peut être vidé hors connexion). */
function persistPhoto(uri: string | null | undefined, id: string) {
  if (!uri) return null;
  const dir = new Directory(Paths.document, 'queue');
  if (!dir.exists) dir.create();
  const dest = new File(dir, `${id}.jpg`);
  new File(uri).copy(dest);
  return dest.uri;
}

/**
 * Pièce jointe photo pour un envoi multipart. Le fetch d'Expo (SDK 52+) n'accepte plus l'objet
 * { uri, name, type } de React Native (« Unsupported FormDataPart implementation ») : il faut un File
 * d'expo-file-system (type MIME déduit de l'extension .jpg). Photo absente (stockage nettoyé) → null.
 */
function photoPart(uri: string | null) {
  if (!uri) return null;
  try { const f = new File(uri); return f.exists ? f : null; } catch { return null; }
}

export function enqueue(kind: QueueRow['kind'], payload: object, photoUri?: string | null, id = uuid()) {
  const photo = persistPhoto(photoUri, id);
  db.runSync(`INSERT INTO queue (client_uuid, kind, payload, photo, created_at) VALUES (?,?,?,?,?)`, [id, kind, JSON.stringify(payload), photo, new Date().toISOString()]);
  flushQueue().catch(() => {});
  return id;
}

export const listQueue = () => db.getAllSync<QueueRow>(`SELECT * FROM queue ORDER BY created_at DESC LIMIT 200`);
export const myReports = () => db.getAllSync<{ reference: string; created_at: string }>(`SELECT * FROM my_reports ORDER BY created_at DESC`);
const listeners = new Set<() => void>();
export const onQueueChange = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const notify = () => listeners.forEach((l) => l());

let flushing = false;
export async function flushQueue() {
  if (flushing) return;
  const net = await NetInfo.fetch();
  if (!net.isConnected) return;
  flushing = true;
  try {
    const rows = db.getAllSync<QueueRow>(`SELECT * FROM queue WHERE status IN ('en_attente','echec') AND attempts < 20 ORDER BY created_at`);
    // 1. Signalements citoyens (multipart, idempotents via client_uuid)
    for (const r of rows.filter((x) => x.kind === 'public_report')) {
      try {
        const p = JSON.parse(r.payload);
        const fd = new FormData();
        for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== null && v !== '') fd.append(k, String(v));
        fd.append('client_uuid', r.client_uuid);
        const ph = photoPart(r.photo);
        if (ph) fd.append('photo', ph as any);
        const res = await api('/public/reports', { form: fd, timeoutMs: 60000 });
        db.runSync(`UPDATE queue SET status='transmis', server_ref=?, transmitted_at=? WHERE client_uuid=?`, [res.reference, new Date().toISOString(), r.client_uuid]);
        db.runSync(`INSERT OR IGNORE INTO my_reports (reference, created_at, client_uuid) VALUES (?,?,?)`, [res.reference, r.created_at, r.client_uuid]);
      } catch (e: any) {
        db.runSync(`UPDATE queue SET status=?, attempts=attempts+1, last_error=? WHERE client_uuid=?`, [e.status && e.status < 500 && e.status !== 429 ? 'rejete' : 'echec', e.message, r.client_uuid]);
      }
    }
    // 2. Éléments professionnels : un seul envoi groupé, résultat individuel
    const items = rows.filter((x) => x.kind === 'sync_item');
    if (items.length && token) {
      try {
        const payload: SyncItem[] = items.map((r) => ({ client_uuid: r.client_uuid, created_at: r.created_at, ...JSON.parse(r.payload) }));
        const res = await api<{ results: SyncResult[] }>('/mobile/sync', { body: { device_id: Constants.sessionId ?? 'mobile', profile: PROFILE, items: payload }, timeoutMs: 60000 });
        for (const x of res.results) {
          const status = x.status === 'accepte' || x.status === 'doublon' ? 'transmis' : x.status;
          db.runSync(`UPDATE queue SET status=?, server_ref=?, last_error=?, transmitted_at=? WHERE client_uuid=?`, [status, x.server_id ?? null, x.message ?? null, new Date().toISOString(), x.client_uuid]);
        }
      } catch (e: any) {
        for (const r of items) db.runSync(`UPDATE queue SET status='echec', attempts=attempts+1, last_error=? WHERE client_uuid=?`, [e.message, r.client_uuid]);
      }
    }
    // 3. Médias (après les éléments auxquels ils se rattachent)
    for (const r of rows.filter((x) => x.kind === 'media')) {
      try {
        const p = JSON.parse(r.payload);
        const fd = new FormData();
        for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== null) fd.append(k, String(v));
        fd.append('client_uuid', r.client_uuid);
        const part = photoPart(r.photo);
        if (!part) { db.runSync(`UPDATE queue SET status='rejete', last_error=? WHERE client_uuid=?`, ['Photo introuvable sur le téléphone', r.client_uuid]); continue; }
        fd.append('file', part as any);
        await api('/mobile/media', { form: fd, timeoutMs: 120000 });
        db.runSync(`UPDATE queue SET status='transmis', transmitted_at=? WHERE client_uuid=?`, [new Date().toISOString(), r.client_uuid]);
      } catch (e: any) {
        db.runSync(`UPDATE queue SET status='echec', attempts=attempts+1, last_error=? WHERE client_uuid=?`, [e.message, r.client_uuid]);
      }
    }
  } finally {
    flushing = false;
    notify();
  }
}

// Transmission automatique dès que le réseau revient
NetInfo.addEventListener((s) => { if (s.isConnected) flushQueue().catch(() => {}); });


// ------------------------------------------------------------------ Adresse du serveur (modifiable)
export function normalizeServerUrl(raw: string): string | { error: string } {
  const u = raw.trim().replace(/\/+$/, '').replace(/\/api$/, '');
  if (!/^https?:\/\/[^\s/]+(:\d+)?(\/[^\s]*)?$/i.test(u)) return { error: 'Adresse invalide : elle doit commencer par https:// (ex. https://feux.mondomaine.dz)' };
  if (u.toLowerCase().startsWith('http://') && !ALLOW_HTTP) return { error: 'Cette application n\'accepte que des adresses https:// (connexion chiffrée).' };
  return u;
}

/** Vérifie qu'un serveur répond ET qu'il s'agit bien de la plateforme (réponse de /api/health caractéristique). */
export async function testServer(url: string): Promise<{ ok: boolean; message: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(`${url}/api/health`, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    const j = await r.json().catch(() => null);
    if (!r.ok || j?.status !== 'ok' || !Array.isArray(j?.layers)) return { ok: false, message: `Le serveur répond (${r.status}) mais ce n'est pas la plateforme de surveillance des feux.` };
    return { ok: true, message: `Plateforme joignable${j.demoMode ? ' (mode DÉMONSTRATION)' : ''}.` };
  } catch (e: any) {
    return { ok: false, message: e?.name === 'AbortError' ? 'Pas de réponse en 10 s (adresse, réseau ou pare-feu).' : `Serveur injoignable : ${e?.message ?? e}` };
  } finally { clearTimeout(timer); }
}

/**
 * Change l'adresse du serveur (null = revenir à l'adresse d'origine). La session est fermée (le jeton appartient à
 * l'ancien serveur) et les données mises en cache sont effacées ; les signalements en attente sont conservés et
 * seront transmis au nouveau serveur.
 */
export async function setApiUrl(url: string | null) {
  const v = url && url !== DEFAULT_API_URL ? url : null;
  if (v) kvSet('serveur', v); else db.runSync(`DELETE FROM kv WHERE k = 'serveur'`);
  apiUrlCache = v ?? DEFAULT_API_URL;
  for (const k of ['wilayas', 'conseils', 'danger', 'securite', 'incendies', 'ordres_vus', 'ordres_init']) db.runSync(`DELETE FROM kv WHERE k = ?`, [k]);
  await saveSession(null, null);
}
