import { createContext, Fragment, useContext, useEffect, useState, type ReactNode } from 'react';
import { setRuntimeLang, tr } from './runtime';

export type Lang = 'fr' | 'ar';
export { tr };

const dict = {
  fr: {
    appTitle: 'Surveillance des feux de forêt',
    appSubtitle: 'Plateforme nationale – Algérie',
    dashboard: 'Tableau de bord', map: 'Carte nationale', alerts: 'Alertes', resources: 'Moyens de surveillance et de lutte',
    fires: 'Incendies', satellites: 'Satellites', admin: 'Administration', logout: 'Déconnexion', notifications: 'Notifications',
    demoBanner: 'MODE DÉMONSTRATION – les données marquées « démo » sont fictives et ne sont pas des observations réelles.',
    login: 'Connexion', email: 'Adresse électronique', password: 'Mot de passe', signIn: 'Se connecter',
    reportFire: 'Signaler un feu', publicTitle: 'Signaler un départ de feu',
    publicIntro: 'Votre signalement est transmis au centre de surveillance. En cas de danger immédiat, appelez la Protection civile : 14.',
    whatDoYouSee: 'Que voyez-vous ?', smoke: 'Fumée', flames: 'Flammes', where: 'Où ?',
    useGps: 'Utiliser ma position GPS', orTapMap: 'ou touchez la carte à l\'endroit du feu',
    gpsNote: 'La position GPS est la vôtre : si possible, touchez plutôt la carte à l\'endroit du feu.',
    when: 'Heure approximative de l\'observation', description: 'Description (facultatif)',
    photo: 'Photo (facultatif)', phone: 'Téléphone (facultatif, visible uniquement par les services habilités)',
    send: 'Envoyer le signalement', sending: 'Envoi…', thanks: 'Merci, votre signalement a été reçu.',
    yourRef: 'Votre numéro de suivi', track: 'Suivre un signalement', reference: 'Référence', check: 'Vérifier',
    activeFires: 'Incendies confirmés en cours', none: 'Aucun', positionSet: 'Position enregistrée',
    privacy: 'Votre position n\'est utilisée que pour ce signalement. Vos coordonnées ne sont jamais publiées.',
    staffAccess: 'Accès personnel', newReport: 'Nouveau signalement',
    prevention: 'Prévention et aide à la décision', followUp: 'Incendies en cours', fireRegistry: 'Registre des incendies', riskModels: 'Risque & modèles', forecasts: 'Prévisions météo et FWI prévu', occurrence: 'Probabilité d\'éclosion',
    secPrevention: 'Prévention', secAlert: 'Alerte', secFollowUp: 'Suivi des incendies', secMeans: 'Moyens', secPopulation: 'Population',
    risk: 'Risque & IA', notices: 'Consignes', officialNotices: 'Consignes et alertes officielles', vigilance: 'Vigilance du jour (danger météo)',
  },
  ar: {
    appTitle: 'مراقبة حرائق الغابات',
    appSubtitle: 'المنصة الوطنية – الجزائر',
    dashboard: 'لوحة القيادة', map: 'الخريطة الوطنية', alerts: 'الإنذارات', resources: 'وسائل المراقبة والمكافحة',
    prevention: 'الوقاية والمساعدة على القرار', followUp: 'الحرائق الجارية', fireRegistry: 'سجل الحرائق', riskModels: 'الخطر والنماذج', forecasts: 'التنبؤات الجوية ومؤشر FWI المتوقع', occurrence: 'احتمال اندلاع الحرائق',
    secPrevention: 'الوقاية', secAlert: 'الإنذار', secFollowUp: 'متابعة الحرائق', secMeans: 'الوسائل', secPopulation: 'السكان',
    fires: 'الحرائق', satellites: 'الأقمار الصناعية', admin: 'الإدارة', logout: 'تسجيل الخروج', notifications: 'الإشعارات',
    demoBanner: 'وضع العرض التجريبي – البيانات الموسومة «تجريبي» وهمية وليست أرصادًا حقيقية.',
    login: 'تسجيل الدخول', email: 'البريد الإلكتروني', password: 'كلمة المرور', signIn: 'دخول',
    reportFire: 'الإبلاغ عن حريق', publicTitle: 'الإبلاغ عن اندلاع حريق',
    publicIntro: 'يُرسل بلاغك إلى مركز المراقبة. في حالة خطر فوري، اتصل بالحماية المدنية: 14.',
    whatDoYouSee: 'ماذا ترى؟', smoke: 'دخان', flames: 'لهب', where: 'أين؟',
    useGps: 'استخدام موقعي (GPS)', orTapMap: 'أو المس الخريطة في مكان الحريق',
    gpsNote: 'موقع GPS هو موقعك أنت: إن أمكن، المس الخريطة في مكان الحريق.',
    when: 'الوقت التقريبي للمشاهدة', description: 'وصف (اختياري)',
    photo: 'صورة (اختياري)', phone: 'الهاتف (اختياري، لا يطلع عليه إلا المصالح المؤهلة)',
    send: 'إرسال البلاغ', sending: 'جارٍ الإرسال…', thanks: 'شكرًا، تم استلام بلاغك.',
    yourRef: 'رقم المتابعة', track: 'متابعة بلاغ', reference: 'المرجع', check: 'تحقق',
    activeFires: 'الحرائق المؤكدة الجارية', none: 'لا يوجد', positionSet: 'تم تسجيل الموقع',
    privacy: 'يُستخدم موقعك لهذا البلاغ فقط. لا تُنشر بياناتك أبدًا.',
    staffAccess: 'دخول الموظفين', newReport: 'بلاغ جديد',
    risk: 'الخطر والذكاء الاصطناعي', notices: 'التعليمات', officialNotices: 'التعليمات والإنذارات الرسمية', vigilance: 'يقظة اليوم (الخطر الجوي)',
  },
} as const;

export type I18nKey = keyof typeof dict.fr;

const Ctx = createContext<{ lang: Lang; setLang: (l: Lang) => void; t: (k: I18nKey) => string }>(null as any);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLang] = useState<Lang>(() => {
    try { return (localStorage.getItem('fdz.lang') as Lang) || 'fr'; } catch { return 'fr'; }
  });
  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    try { localStorage.setItem('fdz.lang', lang); } catch { /* ignore */ }
  }, [lang]);
  setRuntimeLang(lang); // avant le rendu des enfants : la traduction à l'affichage suit la langue choisie
  // clé = langue : toute l'interface est reconstruite au changement de langue
  return <Ctx.Provider value={{ lang, setLang, t: (k) => dict[lang][k] ?? dict.fr[k] }}><Fragment key={lang}>{children}</Fragment></Ctx.Provider>;
}

export const useI18n = () => useContext(Ctx);
