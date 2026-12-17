import { useMemo, useState } from 'react';
import { CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Link } from 'react-router-dom';
import { api } from '../services/api';
import { useAuth } from '../services/auth';
import { useRealtime } from '../services/realtime';
import { Button, Card, cx, DemoTag, Empty, ErrorMsg, dateLocale, fmtDate, inputCls, useData, ago } from '../components/ui';
import { SAT_COLORS, satFamily } from '../maps/catalog';

const ETAT: Record<string, [string, string]> = {
  operationnelle: ['Opérationnelle', 'bg-green-100 text-green-800'],
  retard: ['Retard (aucun produit récent)', 'bg-amber-100 text-amber-800'],
  erreur: ['En erreur', 'bg-red-100 text-red-800'],
  non_configuree: ['Identifiants manquants', 'bg-gray-100 text-gray-700'],
  desactivee: ['Désactivée', 'bg-gray-100 text-gray-500'],
  en_attente: ['En attente du 1er appel', 'bg-blue-50 text-blue-700'],
  aucune_donnee: ['Aucun produit reçu', 'bg-blue-50 text-blue-700'],
};
const DECISION: Record<string, string> = {
  alerte: 'Alerte', hors_foret: 'Hors zone forestière', confiance_faible: 'Confiance faible', hors_algerie: 'Hors Algérie',
};
const STATUT_PRODUIT: Record<string, string> = { decouvert: 'Découvert', telecharge: 'Téléchargé', traite: 'Traité', echec: 'Échec', ignore: 'Ignoré' };

/** Durée lisible à partir de secondes. */
export function dur(s?: number | null) {
  if (s === null || s === undefined) return '—';
  const neg = s < 0; const a = Math.abs(s);
  const t = a < 90 ? `${a} s` : a < 5400 ? `${Math.round(a / 60)} min` : `${(a / 3600).toFixed(1)} h`;
  return neg ? `−${t}` : t;
}

const Th = ({ children, className }: any) => <th className={cx('px-2 py-1.5 text-left text-xs font-medium text-gray-500', className)}>{children}</th>;
const Td = ({ children, className }: any) => <td className={cx('px-2 py-1.5 align-top', className)}>{children}</td>;

function Swatch({ source, sensor }: { source: string; sensor?: string }) {
  return <span className="mr-1.5 inline-block h-2.5 w-2.5 rounded-sm align-middle" style={{ background: SAT_COLORS[satFamily(source, sensor)] }} />;
}

export default function SatellitePage() {
  const { can } = useAuth();
  const sources = useData(() => api('/satellite-nrt/sources'), []);
  const [hours, setHours] = useState(24);
  const latency = useData(() => api('/satellite-nrt/latency', { params: { hours } }), [hours]);
  const [srcFilter, setSrcFilter] = useState('');
  const [outside, setOutside] = useState(false);
  const detsR = useData(() => api('/satellite-nrt/detections', { params: { hours, source: srcFilter, hors_algerie: outside ? '1' : '' } }), [hours, srcFilter, outside]);
  const dets = { ...detsR, data: detsR.data?.detections as any[] | undefined };
  const ha = detsR.data?.hors_algerie;
  const products = useData(() => api('/satellite-nrt/products', { params: { limit: 60, source: srcFilter } }), [srcFilter]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState('');
  useRealtime(['satellite:poll', 'satellite:detections'], () => { sources.reload(); detsR.reload(); products.reload(); latency.reload(); });

  const run = async (key: string, fn: () => Promise<any>, ok: (r: any) => string) => {
    setBusy(key); setErr(null); setMsg('');
    try { setMsg(ok(await fn())); sources.reload(); dets.reload(); products.reload(); latency.reload(); } catch (e) { setErr(e); } finally { setBusy(null); }
  };

  // Série horaire : délai médian acquisition → réception (minutes) par source
  const chart = useMemo(() => {
    const rows = new Map<string, any>();
    const names = new Set<string>();
    for (const r of latency.data?.serie ?? []) {
      if (r.rec_med == null) continue;
      const k = r.heure;
      if (!rows.has(k)) rows.set(k, { heure: k });
      rows.get(k)[r.source] = Math.round(r.rec_med / 6) / 10;
      names.add(r.source);
    }
    return { data: [...rows.values()].sort((a, b) => a.heure.localeCompare(b.heure)), names: [...names] };
  }, [latency.data]);

  const list = sources.data?.sources ?? [];

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold">Surveillance satellitaire quasi temps réel</h1>
        <div className="flex items-center gap-2 text-sm">
          <label className="text-gray-600">Période</label>
          <select className={cx(inputCls, 'w-32')} value={hours} onChange={(e) => setHours(Number(e.target.value))}>
            {[6, 24, 72, 168].map((h) => <option key={h} value={h}>{h < 48 ? `${h} h` : `${h / 24} jours`}</option>)}
          </select>
          <Link to="/carte" className="text-forest-700 hover:underline">Voir sur la carte →</Link>
        </div>
      </div>

      <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
        <strong>Fréquence d'acquisition ≠ délai de détection.</strong> MTG-FCI observe l'Algérie toutes les 10 minutes, mais une anomalie
        n'est connue de la plateforme qu'après le traitement et la publication du produit par le fournisseur, puis l'interrogation,
        le téléchargement et le décodage. Les délais ci-dessous sont <em>mesurés</em> à partir des horodatages réels
        (fin de balayage de la scène → publication → réception → alerte). Une détection satellitaire isolée n'est jamais confirmée automatiquement.
      </div>

      <ErrorMsg error={err ?? sources.error} />
      {msg && <div className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">{msg}</div>}

      <Card title="Sources et disponibilité des produits">
        {!list.length ? <Empty>{sources.loading ? 'Chargement…' : 'Aucune source'}</Empty> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b">
                <Th>Source / produit</Th><Th>État</Th><Th>Acquisition nominale</Th><Th>Interrogation</Th><Th>Dernier produit</Th>
                <Th>Acquisition → publication*</Th><Th>Acquisition → réception*</Th><Th>Acquisition → alerte*</Th><Th>24 h</Th><Th />
              </tr></thead>
              <tbody>
                {list.map((s: any) => {
                  const [lbl, cls] = ETAT[s.etat] ?? [s.etat, 'bg-gray-100'];
                  const l = s.latence_24h;
                  return (
                    <tr key={s.name} className="border-b last:border-0">
                      <Td><div className="font-medium"><Swatch source={s.name} />{s.product}</div>
                        <div className="text-xs text-gray-500">{s.provider} · {s.collection} · {s.resolution_m ? `${Number(s.resolution_m)} m` : ''} · {s.status_label}</div></Td>
                      <Td><span className={cx('rounded px-1.5 py-0.5 text-xs', cls)}>{lbl}</span>
                        {s.last_error && <div className="mt-1 max-w-xs text-xs text-red-700" title={s.last_error}>{s.last_error.slice(0, 90)}</div>}</Td>
                      <Td className="text-xs">{s.nominal_repeat_min ? `toutes les ${Number(s.nominal_repeat_min)} min` : 'orbite polaire (≈ 2 passages/j/satellite)'}
                        {s.announced_timeliness_min && <div className="text-gray-500">délai annoncé ≤ {Number(s.announced_timeliness_min)} min</div>}</Td>
                      <Td className="text-xs">toutes les {dur(s.poll_interval_s)}<div className="text-gray-500">{s.last_poll_at ? ago(s.last_poll_at) : 'jamais'}</div></Td>
                      <Td className="text-xs">{s.last_product_at ? <>{fmtDate(s.last_product_at)}<div className="text-gray-500">âge {s.age_dernier_produit_min} min (toléré {s.retard_tolere_min})</div></> : '—'}
                        {s.availability && <div className="text-gray-500" title={JSON.stringify(s.availability)}>fournisseur : {s.availability.disponible === true ? 'disponible' : s.availability.disponible === false ? 'indisponible' : 'non vérifié'}</div>}</Td>
                      <Td className="text-xs">{l?.acquisition_publication_s?.n ? <>méd. {dur(l.acquisition_publication_s.mediane)}<div className="text-gray-500">p90 {dur(l.acquisition_publication_s.p90)}</div></> : <span className="text-gray-400">non fourni</span>}</Td>
                      <Td className="text-xs">{l?.acquisition_reception_s?.mediane != null ? <>méd. {dur(l.acquisition_reception_s.mediane)}<div className="text-gray-500">p90 {dur(l.acquisition_reception_s.p90)}</div></> : '—'}</Td>
                      <Td className="text-xs">{l?.acquisition_alerte_s ? <>méd. {dur(l.acquisition_alerte_s.mediane)}<div className="text-gray-500">{l.acquisition_alerte_s.alertes} alerte(s)</div></> : '—'}</Td>
                      <Td className="text-xs">{s.produits_24h} produits<div>{s.detections_24h} détections</div>{s.echecs_24h > 0 && <div className="text-red-700">{s.echecs_24h} échec(s)</div>}</Td>
                      <Td className="whitespace-nowrap text-xs">
                        <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => run(`av:${s.name}`, () => api(`/satellite-nrt/sources/${s.name}/availability`, { method: 'POST' }),
                          (r) => r.disponible ? `${s.name} : dernier produit ${r.dernier_produit ?? r.derniere_date ?? r.dernier_fichier ?? ''}${r.delai_publication_min != null ? `, publié ${r.delai_publication_min} min après l'acquisition` : ''}` : `${s.name} : ${r.erreur ?? r.message ?? 'aucun produit disponible'}`)}>Disponibilité</Button>
                        {can('connectors.manage') && <>
                          <Button size="sm" variant="ghost" disabled={!!busy || !s.enabled} onClick={() => run(`poll:${s.name}`, () => api(`/satellite-nrt/sources/${s.name}/poll`, { method: 'POST' }),
                            (r) => r.status === 'ok' ? `${s.name} : ${r.produits ?? r.granules ?? 0} produit(s), ${r.nouvelles} nouvelle(s) détection(s), ${r.alertes} transmise(s) au moteur d'alertes` : `${s.name} : ${r.message ?? r.status}`)}>Interroger</Button>
                          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => run(`en:${s.name}`, () => api(`/satellite-nrt/sources/${s.name}`, { method: 'PATCH', body: { enabled: !s.enabled } }),
                            (r) => `${s.name} ${r.enabled ? 'activée' : 'désactivée'}`)}>{s.enabled ? 'Désactiver' : 'Activer'}</Button>
                        </>}
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="mt-2 text-xs text-gray-500">* Médianes et 90ᵉ centiles mesurés sur 24 h. « Non fourni » : le fournisseur ne publie pas d'heure de mise à disposition (FIRMS) — la valeur n'est pas estimée.
              L'heure d'acquisition MTG retenue est la fin du balayage de la scène (le pixel a été observé jusqu'à 10 min plus tôt).</p>
          </div>
        )}
      </Card>

      <Card title={`Délai médian acquisition → réception, par heure (${hours} h)`}>
        {!chart.data.length ? <Empty>Aucune donnée reçue sur la période.</Empty> : (
          <>
            <div className="h-64">
              <ResponsiveContainer>
                <LineChart data={chart.data} margin={{ top: 8, right: 24, bottom: 4, left: 0 }}>
                  <CartesianGrid stroke="#eef0f2" vertical={false} />
                  <XAxis dataKey="heure" tickFormatter={(v) => new Date(v).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' })} tick={{ fontSize: 11, fill: '#666' }} stroke="#d1d5db" />
                  <YAxis unit=" min" tick={{ fontSize: 11, fill: '#666' }} stroke="#d1d5db" width={60} />
                  <Tooltip labelFormatter={(v) => fmtDate(v as string)} formatter={(v: any, n: any) => [`${v} min`, n]} />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <ReferenceLine y={10} stroke="#9ca3af" strokeDasharray="4 3" label={{ value: 'cadence MTG 10 min (pas un délai)', position: 'insideTopRight', fontSize: 10, fill: '#666' }} />
                  {chart.names.map((n) => <Line key={n} dataKey={n} name={n} stroke={SAT_COLORS[satFamily(n)]} strokeWidth={2} dot={{ r: 4 }} activeDot={{ r: 5 }} connectNulls />)}
                </LineChart>
              </ResponsiveContainer>
            </div>
            <p className="text-xs text-gray-500">Tableau détaillé : liste des détections ci-dessous (colonnes de délais).</p>
          </>
        )}
      </Card>

      <Card title="Détections récentes" actions={
        <select className={cx(inputCls, 'w-56')} value={srcFilter} onChange={(e) => setSrcFilter(e.target.value)}>
          <option value="">Toutes les sources</option>
          {list.map((s: any) => <option key={s.name} value={s.name}>{s.name}</option>)}
        </select>}>
        {ha && ha.nombre > 0 && <div className="mb-2 rounded bg-gray-50 p-2 text-xs text-gray-700">
          <b>{ha.nombre} détection(s) hors d'Algérie</b> sur la période{ha.par_source?.length ? ` (${ha.par_source.map((x: any) => `${x.source} : ${x.n}`).join(', ')})` : ''},
          {' '}de {ha.distance_min_km ?? '?'} km à la frontière au plus près (médiane {ha.distance_mediane_km ?? '?'} km).
          {' '}Les services satellitaires sont interrogés sur un rectangle qui englobe l'Algérie mais déborde sur les pays voisins et la mer : ces détections y sont réellement
          (feux agricoles, torchères, feux de brousse…) et ne déclenchent aucune alerte.
          {ha.a_moins_de_10_km > 0 && <span className="text-amber-800"> {ha.a_moins_de_10_km} sont à moins de 10 km de la frontière : à regarder sur la carte (feu frontalier possible).</span>}
          {' '}<button className="text-forest-700 underline" onClick={() => setOutside(!outside)}>{outside ? 'Les masquer' : 'Les afficher'}</button>
        </div>}
        {!dets.data?.length ? <Empty>Aucune détection sur la période.</Empty> : (
          <div className="max-h-96 overflow-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-white"><tr className="border-b">
                <Th>Source</Th><Th>Acquisition (UTC)</Th><Th>Position</Th><Th>Mesure</Th><Th>Forêt</Th><Th>Décision</Th>
                <Th>→ publication</Th><Th>→ réception</Th><Th>→ traitement</Th>
              </tr></thead>
              <tbody>
                {dets.data.slice(0, 400).map((d: any) => (
                  <tr key={d.id} className="border-b last:border-0">
                    <Td className="text-xs"><Swatch source={d.source_name ?? d.source} sensor={d.sensor} />{d.source_name ?? d.source}<DemoTag show={d.is_demo} /></Td>
                    <Td className="font-mono text-xs">{new Date(d.observed_at).toISOString().slice(0, 16).replace('T', ' ')}</Td>
                    <Td className="font-mono text-xs">{Number(d.lat).toFixed(4)}, {Number(d.lon).toFixed(4)}{d.pixel_count > 1 && <div className="text-gray-500">{d.pixel_count} pixels</div>}</Td>
                    <Td className="text-xs">{d.fire_probability != null && <div>proba. {Math.round(d.fire_probability)} %</div>}
                      {d.frp_mw != null && <div>FRP {Number(d.frp_mw).toFixed(1)} MW{d.frp_uncertainty_mw != null ? ` ± ${Number(d.frp_uncertainty_mw).toFixed(1)}` : ''}</div>}
                      {d.fire_probability == null && d.confidence && <div>confiance {d.confidence}</div>}</Td>
                    <Td className="text-xs">{d.forest_distance_m == null ? '—' : d.in_forest ? 'oui' : `à ${(Number(d.forest_distance_m) / 1000).toFixed(1)} km`}</Td>
                    <Td className="text-xs">{d.alert_id ? <Link className="text-forest-700 hover:underline" to={`/alertes/${d.alert_id}`}>{DECISION.alerte} →</Link> : DECISION[d.alert_decision] ?? d.alert_decision ?? '—'}
                      {d.alert_decision === 'hors_algerie' && d.border_distance_m != null && <div className="text-gray-500">à {(Number(d.border_distance_m) / 1000).toFixed(1)} km de la frontière</div>}</Td>
                    <Td className="text-xs">{dur(d.delay_publication_s)}</Td>
                    <Td className="text-xs">{dur(d.delay_reception_s)}</Td>
                    <Td className="text-xs">{dur(d.delay_processing_s)}</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Produits reçus (fichiers, granules)">
        {!products.data?.length ? <Empty>Aucun produit.</Empty> : (
          <div className="max-h-80 overflow-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-white"><tr className="border-b"><Th>Source</Th><Th>Produit</Th><Th>Acquisition</Th><Th>Statut</Th><Th>Pixels / détections</Th><Th>→ publication</Th><Th>→ réception</Th><Th>→ traitement</Th></tr></thead>
              <tbody>
                {products.data.map((p: any) => (
                  <tr key={p.id} className="border-b last:border-0">
                    <Td className="text-xs"><Swatch source={p.source} />{p.source}<DemoTag show={p.is_demo} /></Td>
                    <Td className="max-w-xs truncate font-mono text-xs" title={p.file_name ?? p.product_id}>{p.file_name ?? p.product_id}</Td>
                    <Td className="text-xs">{fmtDate(p.sensing_end ?? p.sensing_start)}</Td>
                    <Td className="text-xs"><span className={p.status === 'echec' ? 'text-red-700' : ''}>{STATUT_PRODUIT[p.status] ?? p.status}</span>
                      {p.error && <div className="text-red-700" title={p.error}>{p.error.slice(0, 60)} ({p.attempts} essai{p.attempts > 1 ? 's' : ''})</div>}
                      {p.quality?.avertissements?.length > 0 && <div className="text-amber-700" title={p.quality.avertissements.join('\n')}>{p.quality.avertissements.length} avertissement(s)</div>}</Td>
                    <Td className="text-xs">{p.detections_total ?? '—'} / {p.detections_algeria ?? '—'}{p.detections_forest != null && ` (${p.detections_forest} en forêt)`}</Td>
                    <Td className="text-xs">{dur(p.delai_publication_s)}</Td><Td className="text-xs">{dur(p.delai_reception_s)}</Td><Td className="text-xs">{dur(p.delai_traitement_s)}</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {can('connectors.manage') && <Credentials onChange={() => sources.reload()} />}
      {can('imports.run') && <ManualImport onDone={() => { sources.reload(); dets.reload(); products.reload(); }} />}

      <Card title="Licences et attributions (à reproduire lors de toute rediffusion)">
        <ul className="space-y-2 text-sm">
          {list.filter((s: any, i: number, a: any[]) => a.findIndex((x) => x.attribution === s.attribution) === i).map((s: any) => (
            <li key={s.name}><span className="font-medium">{s.provider}</span> — {s.attribution}<div className="text-xs text-gray-500">{s.licence}</div></li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-gray-500">Le produit MTG FRP-Pixel de la LSA SAF a un statut de démonstration : disponibilité et qualité non garanties par le fournisseur.
          Les données FIRMS sont fournies « en l'état » (avertissement NASA ESDIS).</p>
      </Card>
    </div>
  );
}

function Credentials({ onChange }: { onChange: () => void }) {
  const c = useData(() => api('/satellite-nrt/credentials'), []);
  const [edit, setEdit] = useState<string | null>(null);
  const [vals, setVals] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<Record<string, string>>({});
  const [err, setErr] = useState<unknown>(null);
  const save = async (p: string) => {
    setErr(null);
    try { await api(`/satellite-nrt/credentials/${p}`, { method: 'PUT', body: vals }); setEdit(null); setVals({}); c.reload(); onChange(); } catch (e) { setErr(e); }
  };
  const test = async (p: string) => {
    setMsg((m) => ({ ...m, [p]: 'Test en cours…' }));
    const r = await api(`/satellite-nrt/credentials/${p}/test`, { method: 'POST' }).catch((e) => ({ ok: false, message: e.message }));
    setMsg((m) => ({ ...m, [p]: `${r.ok ? '✓' : '✗'} ${r.message}` }));
    c.reload();
  };
  return (
    <Card title="Clés d'accès aux fournisseurs (administration)">
      <ErrorMsg error={err ?? c.error} />
      <p className="mb-2 text-xs text-gray-600">Les secrets ne sont jamais réaffichés. Recommandé : variables d'environnement (EUMETSAT_CONSUMER_KEY/SECRET, LSASAF_USERNAME/PASSWORD, FIRMS_MAP_KEY) ;
        sinon saisie ici, chiffrée en base (AES-256-GCM, nécessite CREDENTIALS_KEY côté serveur).</p>
      <div className="grid gap-3 md:grid-cols-3">
        {(c.data ?? []).map((p: any) => (
          <div key={p.provider} className="rounded-md border p-3 text-sm">
            <div className="flex items-center justify-between"><span className="font-medium">{p.provider}</span>
              <span className={cx('rounded px-1.5 py-0.5 text-xs', p.configure ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600')}>{p.configure ? `configuré (${p.origine === 'environnement' ? 'env.' : 'chiffré'}) ${p.indice ?? ''}` : 'absent'}</span></div>
            <div className="mt-1 text-xs text-gray-500">{p.inscription}</div>
            {p.dernier_test && <div className={cx('mt-1 text-xs', p.dernier_test.ok ? 'text-green-700' : 'text-red-700')}>Dernier test {fmtDate(p.dernier_test.le)} : {p.dernier_test.message}</div>}
            {msg[p.provider] && <div className="mt-1 text-xs">{msg[p.provider]}</div>}
            {edit === p.provider ? (
              <div className="mt-2 space-y-1.5">
                {p.champs.map((f: any) => <input key={f.cle} className={inputCls} type="password" autoComplete="off" placeholder={f.libelle} value={vals[f.cle] ?? ''} onChange={(e) => setVals((v) => ({ ...v, [f.cle]: e.target.value }))} />)}
                <div className="flex gap-2"><Button size="sm" onClick={() => save(p.provider)}>Enregistrer</Button><Button size="sm" variant="ghost" onClick={() => { setEdit(null); setVals({}); }}>Annuler</Button></div>
              </div>
            ) : (
              <div className="mt-2 flex gap-2">
                {p.origine !== 'environnement' && <Button size="sm" variant="secondary" disabled={!p.stockage_interface_possible} title={p.stockage_interface_possible ? '' : 'CREDENTIALS_KEY non définie sur le serveur'} onClick={() => { setEdit(p.provider); setVals({}); }}>{p.configure ? 'Remplacer' : 'Saisir'}</Button>}
                {p.configure && <Button size="sm" variant="ghost" onClick={() => test(p.provider)}>Tester</Button>}
                {p.origine === 'base_chiffree' && <Button size="sm" variant="ghost" onClick={async () => { await api(`/satellite-nrt/credentials/${p.provider}`, { method: 'DELETE' }); c.reload(); onChange(); }}>Supprimer</Button>}
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

function ManualImport({ onDone }: { onDone: () => void }) {
  const { can } = useAuth();
  const [source, setSource] = useState('EUMETSAT_MTG_FIR');
  const [file, setFile] = useState<File | null>(null);
  const [rep, setRep] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const go = async (fn: () => Promise<any>) => {
    setBusy(true); setErr(null); setRep(null);
    try { setRep(await fn()); onDone(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <Card title="Import manuel d'un fichier MTG / démonstration">
      <ErrorMsg error={err} />
      <div className="flex flex-wrap items-end gap-2 text-sm">
        <select className={cx(inputCls, 'w-64')} value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="EUMETSAT_MTG_FIR">MTG FCI L2 FIR (.zip / .nc)</option>
          <option value="LSASAF_MTG_FRP">MTG FRP-Pixel LSA SAF (.nc / .h5 / .bz2)</option>
        </select>
        <input type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="text-sm" />
        <Button size="sm" disabled={!file || busy} onClick={() => go(() => { const fd = new FormData(); fd.append('file', file!); fd.append('source', source); return api('/satellite-nrt/upload', { form: fd }); })}>Importer</Button>
        {can('demo.run') && <Button size="sm" variant="secondary" disabled={busy} onClick={() => go(() => api('/satellite-nrt/demo', { method: 'POST', body: {} }))}>Générer une scène FIR synthétique (démo)</Button>}
      </div>
      {rep && <div className="mt-2 text-sm">{rep.synthetique && <DemoTag />} {rep.nouvelles} détection(s) enregistrée(s), {rep.alertes} transmise(s) au moteur d'alertes —
        {' '}{Object.entries(rep.decisions ?? {}).map(([k, v]) => `${DECISION[k] ?? k} : ${v}`).join(', ')}{rep.remarque && <div className="text-xs text-gray-500">{rep.remarque}</div>}</div>}
    </Card>
  );
}
