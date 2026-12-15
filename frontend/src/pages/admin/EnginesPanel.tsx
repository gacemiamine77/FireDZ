import { api } from '../../services/api';
import { Button, Card, cx, DemoTag, ErrorMsg, fmtDate, useData } from '../../components/ui';

const Ok = ({ ok }: { ok: boolean | null | undefined }) => (
  <span className={cx('inline-flex h-5 w-5 items-center justify-center rounded-full text-xs font-bold', ok ? 'bg-green-100 text-green-800' : ok === false ? 'bg-red-100 text-red-800' : 'bg-gray-100 text-gray-500')}>
    {ok ? '✓' : ok === false ? '✗' : '–'}
  </span>
);

const KIND: Record<string, string> = { danger: 'Danger météorologique (FWI)', susceptibilite: 'Susceptibilité (IA)', risque: 'Risque' };

/** État réel des moteurs scientifiques : chaque moteur est exécuté sur un cas test à chaque vérification. */
export default function EnginesPanel() {
  const d = useData(() => api('/admin/moteurs'), []);
  const x = d.data;
  const diag = x?.diagnostic;
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-gray-600">Chaque vérification exécute réellement les moteurs de propagation sur un cas test et recharge les modèles de risque exportés.</p>
        <Button size="sm" onClick={d.reload} disabled={d.loading}>{d.loading ? 'Vérification… (jusqu\'à 1 min si le moteur hébergé est en veille)' : 'Vérifier maintenant'}</Button>
      </div>
      <ErrorMsg error={d.error ?? x?.service_scientifique?.erreur} />
      {x && (
        <Card title="Service scientifique (Python)">
          <div className="flex items-center gap-2 text-sm"><Ok ok={x.service_scientifique.disponible} />
            {x.service_scientifique.disponible ? <>Démarré ({x.service_scientifique.url}){diag && <> · Python {diag.python}</>}</> : <span className="text-red-700">Arrêté ou injoignable ({x.service_scientifique.url}){x.service_scientifique.erreur && <> – {x.service_scientifique.erreur}</>}{x.service_scientifique.duree_ms ? <span className="text-gray-500"> après {Math.round(x.service_scientifique.duree_ms / 1000)} s</span> : null}</span>}
          </div>
          {x.service_scientifique.aide && <p className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">{x.service_scientifique.aide}</p>}
          {diag && (
            <div className="mt-3 grid gap-1 text-xs sm:grid-cols-2 lg:grid-cols-3">
              {diag.bibliotheques.map((l: any) => (
                <div key={l.module} className="flex items-center gap-1.5"><Ok ok={l.ok} /><span className="font-mono">{l.module}</span>
                  <span className="text-gray-500">{l.ok ? l.version : l.erreur} · {l.role}</span></div>
              ))}
            </div>
          )}
        </Card>
      )}
      {diag && (
        <Card title="Moteurs de propagation (exécutés sur un cas test)">
          <table className="w-full text-sm">
            <thead><tr className="border-b text-left text-xs text-gray-500"><th className="py-1">État</th><th>Moteur</th><th>Résultat du test</th><th>Durée</th></tr></thead>
            <tbody>
              {diag.moteurs_propagation.map((e: any) => (
                <tr key={e.id} className="border-b last:border-0">
                  <td className="py-1.5"><Ok ok={e.ok} /></td>
                  <td>{e.nom ?? e.id} <span className="font-mono text-xs text-gray-500">{e.id}</span></td>
                  <td className="text-xs">{e.ok ? `surface simulée ${e.surface_test_ha} ha` : <span className="text-red-700">{e.erreur ?? e.message}</span>}</td>
                  <td className="text-xs">{e.duree_s} s</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-gray-500">Non intégrés (affichés comme indisponibles dans l'interface) : {diag.non_integres.join(', ')}.
            Émulateur IA : {diag.emulateur_ia ? 'modèle présent' : 'absent (entraîné au démarrage du service)'}.</p>
        </Card>
      )}
      {x && (
        <Card title="Génération du risque d'incendie">
          <div className="grid gap-4 md:grid-cols-3 text-sm">
            <div>
              <div className="mb-1 text-xs font-semibold uppercase text-gray-500">Indices FWI</div>
              <div className="flex items-center gap-2"><Ok ok={!!x.risque.fwi?.derniere_date} />{x.risque.fwi?.derniere_date ? <>dernier jour calculé : {String(x.risque.fwi.derniere_date).slice(0, 10)} ({x.risque.fwi.jours} jours)</> : 'aucun calcul'}</div>
            </div>
            <div>
              <div className="mb-1 text-xs font-semibold uppercase text-gray-500">Dernières cartes</div>
              {['danger', 'susceptibilite', 'risque'].map((k) => {
                const m = x.risque.cartes.find((c: any) => c.kind === k);
                return <div key={k} className="flex items-center gap-2"><Ok ok={!!m} />{KIND[k]} : {m ? <>{String(m.valid_date).slice(0, 10)} <DemoTag show={m.is_demo} /></> : 'jamais produite'}</div>;
              })}
            </div>
            <div>
              <div className="mb-1 text-xs font-semibold uppercase text-gray-500">Modèles de susceptibilité</div>
              {!x.risque.modeles.length && <div className="text-gray-500">Aucun modèle entraîné (page Risque &amp; IA)</div>}
              {x.risque.modeles.filter((m: any) => m.active).map((m: any) => {
                const chk = diag?.modeles_risque?.find((r: any) => r.artifact === m.artifact);
                return <div key={m.id} className="flex items-center gap-2"><Ok ok={chk ? chk.ok : null} />{m.algorithm} actif (entraîné {fmtDate(m.trained_at)}){chk && !chk.ok && <span className="text-red-700"> – {chk.erreur}</span>}</div>;
              })}
              <div className="text-xs text-gray-500">{x.risque.modeles.length} modèle(s) récents enregistrés</div>
            </div>
          </div>
          <div className="mt-3 text-sm"><span className="text-xs font-semibold uppercase text-gray-500">Simulations : </span>
            {x.simulations.terminees} terminée(s), {x.simulations.echecs} en échec{x.simulations.derniere && <>, dernière le {fmtDate(x.simulations.derniere)}</>}</div>
          <p className="mt-2 text-xs text-gray-500">Vérifié le {fmtDate(x.verifie_le, true)}. En ligne de commande : <code>npm run science:check</code>.</p>
        </Card>
      )}
    </div>
  );
}
