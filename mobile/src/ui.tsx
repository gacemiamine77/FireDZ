import { createContext, useContext, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native';
import { COLOR, translate, type Lang, type TKey } from './core';

export const AppCtx = createContext<{ lang: Lang; setLang: (l: Lang) => void; online: boolean; user: any; setUser: (u: any) => void;
  goTab?: (k: string) => void; onFollowChange?: (w: number[]) => void }>(null as any);
export const useApp = () => useContext(AppCtx);
export function useT() {
  const { lang } = useApp();
  return { t: (k: TKey) => translate(lang, k), rtl: lang === 'ar', lang };
}

export function Screen({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  const { rtl } = useT();
  const { online } = useApp();
  return (
    <View style={{ flex: 1, backgroundColor: '#f3f4f6' }}>
      <View style={[s.header, { backgroundColor: COLOR, flexDirection: rtl ? 'row-reverse' : 'row' }]}>
        <Text style={s.headerTitle}>{title}</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          {right}
          <View style={[s.dot, { backgroundColor: online ? '#22c55e' : '#f59e0b' }]} />
        </View>
      </View>
      <ScrollView contentContainerStyle={{ padding: 14, gap: 12 }} keyboardShouldPersistTaps="handled">{children}</ScrollView>
    </View>
  );
}

export function Card({ children, accent }: { children: ReactNode; accent?: string }) {
  return <View style={[s.card, accent ? { borderLeftWidth: 5, borderLeftColor: accent } : null]}>{children}</View>;
}

export function Btn({ title, onPress, variant = 'primary', disabled, big, busy }: { title: string; onPress: () => void; variant?: 'primary' | 'secondary' | 'danger'; disabled?: boolean; big?: boolean; busy?: boolean }) {
  const bg = variant === 'primary' ? COLOR : variant === 'danger' ? '#b91c1c' : '#ffffff';
  return (
    <Pressable onPress={onPress} disabled={disabled || busy} accessibilityRole="button"
      style={({ pressed }) => [s.btn, { backgroundColor: bg, opacity: disabled ? 0.4 : pressed ? 0.8 : 1, paddingVertical: big ? 18 : 11 }, variant === 'secondary' && s.btnSecondary]}>
      {busy ? <ActivityIndicator color={variant === 'secondary' ? COLOR : '#fff'} /> : <Text style={[s.btnText, { color: variant === 'secondary' ? '#111827' : '#fff', fontSize: big ? 20 : 15 }]}>{title}</Text>}
    </Pressable>
  );
}

export function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <Pressable onPress={() => onChange(!value)} style={[s.toggle, value && { borderColor: '#c2410c', backgroundColor: '#fff7ed' }]} accessibilityRole="checkbox" accessibilityState={{ checked: value }}>
      <Text style={{ fontSize: 22, fontWeight: '700', color: value ? '#9a3412' : '#6b7280' }}>{label}</Text>
    </Pressable>
  );
}

export function Input(props: TextInputProps & { label: string }) {
  const { rtl } = useT();
  return (
    <View style={{ gap: 4 }}>
      <Text style={[s.label, { textAlign: rtl ? 'right' : 'left' }]}>{props.label}</Text>
      <TextInput {...props} style={[s.input, { textAlign: rtl ? 'right' : 'left' }, props.style]} placeholderTextColor="#9ca3af" />
    </View>
  );
}

export function P({ children, muted, bold, small, color }: { children: ReactNode; muted?: boolean; bold?: boolean; small?: boolean; color?: string }) {
  const { rtl } = useT();
  return <Text style={{ textAlign: rtl ? 'right' : 'left', writingDirection: rtl ? 'rtl' : 'ltr', color: color ?? (muted ? '#6b7280' : '#111827'), fontWeight: bold ? '700' : '400', fontSize: small ? 12 : 15 }}>{children}</Text>;
}

export function TabBar({ tabs, current, onChange }: { tabs: { key: string; label: string }[]; current: string; onChange: (k: string) => void }) {
  const { rtl } = useT();
  return (
    <View style={[s.tabbar, { flexDirection: rtl ? 'row-reverse' : 'row' }]}>
      {tabs.map((t) => (
        <Pressable key={t.key} onPress={() => onChange(t.key)} style={[s.tab, current === t.key && { borderTopColor: COLOR }]} accessibilityRole="tab">
          <Text numberOfLines={1} style={{ fontSize: tabs.length > 5 ? 11 : 12, fontWeight: current === t.key ? '700' : '400', color: current === t.key ? COLOR : '#4b5563' }}>{t.label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

export const s = StyleSheet.create({
  header: { paddingTop: 44, paddingBottom: 12, paddingHorizontal: 16, justifyContent: 'space-between', alignItems: 'center' },
  headerTitle: { color: '#fff', fontSize: 18, fontWeight: '700' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  card: { backgroundColor: '#fff', borderRadius: 10, padding: 14, gap: 8, shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 4, elevation: 1 },
  btn: { borderRadius: 10, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14 },
  btnSecondary: { borderWidth: 1, borderColor: '#d1d5db' },
  btnText: { fontWeight: '700' },
  toggle: { flex: 1, borderWidth: 2, borderColor: '#e5e7eb', borderRadius: 14, paddingVertical: 26, alignItems: 'center', backgroundColor: '#fff' },
  label: { fontSize: 12, color: '#4b5563', fontWeight: '600' },
  input: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 9, backgroundColor: '#fff', fontSize: 15 },
  tabbar: { borderTopWidth: 1, borderTopColor: '#e5e7eb', backgroundColor: '#fff', paddingBottom: 18 },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 12, borderTopWidth: 3, borderTopColor: 'transparent' },
});
