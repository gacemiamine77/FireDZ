/**
 * Boussole de visée pour le signalement citoyen : l'utilisateur pointe le HAUT du téléphone vers la fumée ou
 * les flammes, puis fixe la direction. Puis il estime la distance (classes avec repères visuels, ou valeur saisie).
 * Le cap vient des capteurs du téléphone (Location.watchHeadingAsync) : il n'est écouté que tant que l'écran de visée est ouvert.
 */
import { useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import * as Location from 'expo-location';
import { DISTANCE_CLASSES, type CompassAccuracy, type DistanceClass } from '@fdz/shared';
import { Btn, Card, Input, P, useT } from './ui';

export interface Sighting {
  bearing_deg?: number; bearing_method?: 'boussole' | 'manuel'; compass_accuracy?: CompassAccuracy;
  distance_class?: DistanceClass; distance_m?: number;
}

const CARD_FR = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
const CARD_AR = ['شمال', 'شمال شرق', 'شرق', 'جنوب شرق', 'جنوب', 'جنوب غرب', 'غرب', 'شمال غرب'];
export const cardinal = (deg: number, lang: 'fr' | 'ar') => (lang === 'ar' ? CARD_AR : CARD_FR)[Math.round(deg / 45) % 8];

/** Android renvoie 0..3 (3 = bonne) ; iOS renvoie une erreur en degrés. */
export function accuracyClass(acc: number | null | undefined): CompassAccuracy {
  if (acc === null || acc === undefined || acc < 0) return 'inconnue';
  if (acc <= 3 && Number.isInteger(acc)) return acc >= 3 ? 'bonne' : acc === 2 ? 'moyenne' : 'faible';
  return acc <= 15 ? 'bonne' : acc <= 30 ? 'moyenne' : 'faible';
}

/** Moyenne circulaire glissante (évite le saut 359° → 0°). */
function smooth(prev: number | null, next: number, k = 0.25) {
  if (prev === null) return next;
  const d = ((next - prev + 540) % 360) - 180;
  return (prev + k * d + 360) % 360;
}

const TXT = {
  title: { fr: '🧭 Direction du feu', ar: '🧭 اتجاه الحريق' },
  open: { fr: '🧭 Viser le feu avec la boussole', ar: '🧭 توجيه الهاتف نحو الحريق' },
  how: { fr: 'Tenez le téléphone à plat devant vous, le HAUT de l\'écran pointé vers la fumée ou les flammes.', ar: 'أمسك الهاتف أفقيا أمامك ووجّه أعلى الشاشة نحو الدخان أو اللهب.' },
  fix: { fr: '🎯 Fixer cette direction', ar: '🎯 تثبيت هذا الاتجاه' },
  redo: { fr: 'Refaire la visée', ar: 'إعادة التوجيه' },
  remove: { fr: 'Retirer la direction', ar: 'حذف الاتجاه' },
  calib: { fr: 'Boussole peu précise : éloignez-vous des voitures et objets métalliques, puis faites un « 8 » avec le téléphone.', ar: 'البوصلة غير دقيقة: ابتعد عن السيارات والمعادن وحرّك الهاتف على شكل 8.' },
  noSensor: { fr: 'Boussole indisponible sur ce téléphone : saisissez la direction à la main (0 = nord, 90 = est, 180 = sud, 270 = ouest).', ar: 'البوصلة غير متوفرة: أدخل الاتجاه يدويا (0 شمال، 90 شرق، 180 جنوب، 270 غرب).' },
  manual: { fr: 'Direction en degrés (saisie manuelle)', ar: 'الاتجاه بالدرجات (إدخال يدوي)' },
  fixed: { fr: 'Direction fixée', ar: 'تم تثبيت الاتجاه' },
  acc: { fr: 'précision', ar: 'الدقة' },
  dist: { fr: 'À quelle distance environ ?', ar: 'على أي مسافة تقريبا؟' },
  distHint: { fr: 'Une estimation suffit : les secours en tiennent compte comme d\'une indication.', ar: 'تقدير تقريبي يكفي.' },
  unknown: { fr: 'Je ne sais pas', ar: 'لا أعرف' },
  precise: { fr: 'Distance précise (mètres)', ar: 'مسافة دقيقة (متر)' },
  accLabel: { bonne: { fr: 'bonne', ar: 'جيدة' }, moyenne: { fr: 'moyenne', ar: 'متوسطة' }, faible: { fr: 'faible', ar: 'ضعيفة' }, inconnue: { fr: 'inconnue', ar: 'غير معروفة' } },
} as const;

export function SightingCard({ value, onChange }: { value: Sighting; onChange: (s: Sighting) => void }) {
  const { lang } = useT();
  const L = (k: keyof typeof TXT) => (TXT[k] as { fr: string; ar: string })[lang];
  const [aiming, setAiming] = useState(false);
  const [heading, setHeading] = useState<number | null>(null);
  const [acc, setAcc] = useState<CompassAccuracy>('inconnue');
  const [noSensor, setNoSensor] = useState(false);
  const [manual, setManual] = useState('');
  const [precise, setPrecise] = useState(value.distance_m ? String(value.distance_m) : '');
  const sub = useRef<Location.LocationSubscription | null>(null);
  const last = useRef<number | null>(null);

  const stop = () => { sub.current?.remove(); sub.current = null; };
  useEffect(() => stop, []);

  const start = async () => {
    setAiming(true); setNoSensor(false); last.current = null; setHeading(null);
    try {
      const perm = await Location.requestForegroundPermissionsAsync(); // le cap « vrai » a besoin de la position (déclinaison)
      if (!perm.granted) { setNoSensor(true); return; }
      stop();
      sub.current = await Location.watchHeadingAsync((h) => {
        const raw = h.trueHeading >= 0 ? h.trueHeading : h.magHeading;
        if (raw === null || raw === undefined || raw < 0) return;
        last.current = smooth(last.current, raw);
        setHeading(Math.round(last.current) % 360);
        setAcc(accuracyClass(h.accuracy));
      });
      setTimeout(() => { if (last.current === null) setNoSensor(true); }, 2500);
    } catch { setNoSensor(true); }
  };

  const fix = () => {
    if (heading === null) return;
    stop(); setAiming(false);
    onChange({ ...value, bearing_deg: heading, bearing_method: 'boussole', compass_accuracy: acc });
  };
  const fixManual = () => {
    const v = Number(manual.replace(',', '.'));
    if (!(v >= 0 && v < 360)) return;
    stop(); setAiming(false);
    onChange({ ...value, bearing_deg: Math.round(v), bearing_method: 'manuel', compass_accuracy: undefined });
  };
  const clear = () => { stop(); setAiming(false); onChange({}); };

  const shown = aiming ? heading : value.bearing_deg ?? null;
  return (
    <Card accent="#be185d">
      <P bold>{L('title')}</P>
      {!aiming && value.bearing_deg === undefined && <Btn title={L('open')} variant="secondary" onPress={start} />}

      {(aiming || value.bearing_deg !== undefined) && (
        <View style={{ alignItems: 'center', gap: 6 }}>
          {aiming && <P small muted>{L('how')}</P>}
          <Rose heading={shown ?? 0} active={shown !== null} />
          <Text style={{ fontSize: 34, fontWeight: '800', color: '#111827' }}>
            {shown === null ? '—' : `${shown}° ${cardinal(shown, lang)}`}
          </Text>
          {aiming && heading !== null && <P small muted>{L('acc')} : {TXT.accLabel[acc][lang]}</P>}
          {!aiming && value.bearing_deg !== undefined && (
            <P small muted>{L('fixed')}{value.bearing_method === 'manuel' ? ' (manuel)' : value.compass_accuracy ? ` – ${L('acc')} ${TXT.accLabel[value.compass_accuracy][lang]}` : ''}</P>
          )}
        </View>
      )}

      {aiming && (acc === 'faible') && <Card accent="#f59e0b"><P small>{L('calib')}</P></Card>}
      {aiming && heading !== null && <Btn title={L('fix')} big onPress={fix} />}
      {aiming && noSensor && (
        <>
          <P small>{L('noSensor')}</P>
          <Input label={L('manual')} value={manual} onChangeText={setManual} keyboardType="numeric" maxLength={5} />
          <Btn title={L('fix')} onPress={fixManual} disabled={!(Number(manual.replace(',', '.')) >= 0 && Number(manual.replace(',', '.')) < 360) || manual === ''} />
        </>
      )}
      {!aiming && value.bearing_deg !== undefined && (
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <View style={{ flex: 1 }}><Btn title={L('redo')} variant="secondary" onPress={start} /></View>
          <View style={{ flex: 1 }}><Btn title={L('remove')} variant="secondary" onPress={clear} /></View>
        </View>
      )}

      {value.bearing_deg !== undefined && !aiming && (
        <View style={{ gap: 6, marginTop: 6 }}>
          <P bold>{L('dist')}</P>
          <P small muted>{L('distHint')}</P>
          {(Object.keys(DISTANCE_CLASSES) as (keyof typeof DISTANCE_CLASSES)[]).map((k) => {
            const c = DISTANCE_CLASSES[k];
            const sel = value.distance_class === k;
            return (
              <Pressable key={k} onPress={() => onChange({ ...value, distance_class: k, distance_m: undefined })} accessibilityRole="radio" accessibilityState={{ selected: sel }}
                style={{ borderWidth: 2, borderColor: sel ? '#be185d' : '#e5e7eb', backgroundColor: sel ? '#fdf2f8' : '#fff', borderRadius: 10, padding: 10 }}>
                <Text style={{ fontSize: 17, fontWeight: '700', color: sel ? '#9d174d' : '#111827', textAlign: lang === 'ar' ? 'right' : 'left' }}>{lang === 'ar' ? c.ar : c.fr}</Text>
                <Text style={{ fontSize: 12, color: '#6b7280', textAlign: lang === 'ar' ? 'right' : 'left' }}>{lang === 'ar' ? c.repere_ar : c.repere_fr}</Text>
              </Pressable>
            );
          })}
          <Input label={L('precise')} value={precise} keyboardType="numeric" maxLength={5}
            onChangeText={(v) => { setPrecise(v); const n = Number(v); onChange(n >= 20 && n <= 40000 ? { ...value, distance_class: 'precise', distance_m: Math.round(n) } : { ...value, distance_class: value.distance_class === 'precise' ? 'inconnue' : value.distance_class, distance_m: undefined }); }} />
          <Btn title={L('unknown')} variant="secondary" onPress={() => { setPrecise(''); onChange({ ...value, distance_class: 'inconnue', distance_m: undefined }); }} />
        </View>
      )}
    </Card>
  );
}

/** Rose des vents dessinée avec des vues (pas de dépendance SVG) : elle tourne à l'inverse du cap, le repère rouge reste en haut. */
function Rose({ heading, active }: { heading: number; active: boolean }) {
  const size = 200, r = size / 2;
  const labels: [string, number, string][] = [['N', 0, '#dc2626'], ['E', 90, '#374151'], ['S', 180, '#374151'], ['O', 270, '#374151']];
  return (
    <View style={{ width: size, height: size + 16, alignItems: 'center' }}>
      {/* repère fixe = direction du haut du téléphone */}
      <View style={{ width: 0, height: 0, borderLeftWidth: 10, borderRightWidth: 10, borderTopWidth: 16, borderLeftColor: 'transparent', borderRightColor: 'transparent', borderTopColor: active ? '#be185d' : '#9ca3af' }} />
      <View style={{ width: size, height: size, borderRadius: r, borderWidth: 3, borderColor: '#d1d5db', backgroundColor: '#f9fafb', transform: [{ rotate: `${-heading}deg` }] }}>
        {Array.from({ length: 36 }, (_, i) => i * 10).map((a) => (
          <View key={a} style={{ position: 'absolute', left: r - 1, top: 0, width: 2, height: r, transform: [{ rotate: `${a}deg` }], transformOrigin: 'bottom' as any }}>
            <View style={{ width: 2, height: a % 90 === 0 ? 14 : a % 30 === 0 ? 9 : 5, backgroundColor: a === 0 ? '#dc2626' : '#9ca3af' }} />
          </View>
        ))}
        {labels.map(([t, a, c]) => {
          const rad = (a * Math.PI) / 180, d = r - 32;
          return <Text key={t} style={{ position: 'absolute', left: r + d * Math.sin(rad) - 10, top: r - d * Math.cos(rad) - 12, width: 20, textAlign: 'center', fontSize: 18, fontWeight: '800', color: c }}>{t}</Text>;
        })}
      </View>
    </View>
  );
}
