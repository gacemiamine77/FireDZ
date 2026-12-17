import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../services/auth';
import { useI18n } from '../i18n';
import { Button, ErrorMsg, Field, inputCls } from '../components/ui';

const DEMO_ACCOUNTS = [
  ['admin@demo.dz', 'Administrateur national'], ['operateur@demo.dz', 'Opérateur du centre'], ['wilaya15@demo.dz', 'Responsable wilaya (Tizi Ouzou)'],
  ['drones@demo.dz', 'Responsable drones'], ['telepilote@demo.dz', 'Télépilote'], ['vigie@demo.dz', 'Observateur de vigie'], ['agent@demo.dz', 'Agent forestier'], ['sig@demo.dz', 'Analyste SIG'], ['expert@demo.dz', 'Expert scientifique'],
];

export default function LoginPage() {
  const { login } = useAuth();
  const { t } = useI18n();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { await login(email, password); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-forest-950 via-forest-900 to-forest-800 p-4">
      <div className="grid w-full max-w-4xl overflow-hidden rounded-xl bg-white shadow-2xl md:grid-cols-2">
        <div className="hidden flex-col justify-between bg-forest-900 p-8 text-forest-50 md:flex">
          <div>
            <img src="/favicon.svg" className="h-12 w-12" alt="" />
            <h1 className="mt-4 text-2xl font-semibold">{t('appTitle')}</h1>
            <p className="text-forest-300">{t('appSubtitle')}</p>
          </div>
          <ul className="space-y-2 text-sm text-forest-200">
            <li>• Détection multi-sources et corrélation des alertes</li>
            <li>• Vérification par drones, vigies et caméras (validation humaine)</li>
            <li>• Suivi des incendies et de leurs périmètres</li>
            <li>• Traçabilité complète des décisions</li>
          </ul>
          <Link to="/signaler" className="text-sm text-orange-300 hover:underline">→ {t('reportFire')} (accès public)</Link>
        </div>
        <form onSubmit={submit} className="space-y-4 p-8">
          <h2 className="text-lg font-semibold">{t('login')}</h2>
          <Field label={t('email')}><input className={inputCls} type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
          <Field label={t('password')}><input className={inputCls} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
          <ErrorMsg error={err} />
          <Button type="submit" disabled={busy} className="w-full">{t('signIn')}</Button>
          <div className="rounded-md border border-dashed border-purple-300 bg-purple-50 p-3 text-xs text-purple-900">
            <div className="mb-1 font-semibold">Comptes de démonstration (mot de passe : Demo!2026)</div>
            <div className="grid grid-cols-1 gap-0.5">
              {DEMO_ACCOUNTS.map(([e, l]) => <button type="button" key={e} className="text-start hover:underline" onClick={() => { setEmail(e); setPassword('Demo!2026'); }}>{e} – {l}</button>)}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
