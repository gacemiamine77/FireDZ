import { useState } from 'react';
import { api } from '../../services/api';
import { Button, Card, cx, ErrorMsg, Field, fmtDate, inputCls, useData } from '../../components/ui';

/** Clés d'API « machine » : stations automatiques et passerelles de drones (lecture des positions uniquement). */
export default function ApiKeysPanel() {
  const d = useData(() => api('/admin/api-keys'), []);
  const [nom, setNom] = useState('');
  const [scopes, setScopes] = useState<string[]>(['drone_telemetry']);
  const [res, setRes] = useState('');
  const [wils, setWils] = useState<number[]>([]);
  const wl = useData(() => api<any[]>('/public/wilayas'), []);
  const [days, setDays] = useState<number | ''>(365);
  const [created, setCreated] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const create = async () => {
    setErr(null); setCreated(null);
    try {
      const r = await api('/admin/api-keys', { body: { nom, scopes, resources: res.split(/[\s,;]+/).filter(Boolean), wilaya_codes: wils.length ? wils : undefined, expires_days: days || undefined } });
      setCreated(r); setNom(''); d.reload();
    } catch (e) { setErr(e); }
  };
  const base = `${location.protocol}//${location.hostname}:4000`;
  return (
    <div className="space-y-3">
      <Card title="Créer une clé d'API">
        <ErrorMsg error={err ?? d.error} />
        <div className="grid gap-2 md:grid-cols-5">
          <Field label="Nom (équipement, lieu)"><input className={inputCls} value={nom} onChange={(e) => setNom(e.target.value)} placeholder="Passerelle QGC – Tizi Ouzou" /></Field>
          <Field label="Portée">
            <div className="space-y-1 text-sm">
              {Object.entries(d.data?.portees ?? {}).map(([k, l]) => (
                <label key={k} className="flex items-center gap-1.5"><input type="checkbox" checked={scopes.includes(k)} onChange={(e) => setScopes((s) => (e.target.checked ? [...s, k] : s.filter((x) => x !== k)))} />{l as string}</label>
              ))}
            </div>
          </Field>
          <Field label="Codes autorisés" hint="drones ou stations ; vide = tous"><input className={inputCls} value={res} onChange={(e) => setRes(e.target.value)} placeholder="DR-TO-01, ST-TO-03" /></Field>
          <Field label="Territoire (wilayas)" hint="Ex. simulateur ou passerelle d'une wilaya : seuls ses drones et ses ordres de mission ; vide = tout le pays">
            <select multiple className={inputCls + ' h-24'} value={wils.map(String)} onChange={(e) => setWils([...e.target.selectedOptions].map((o) => Number(o.value)))}>
              {wl.data?.map((w) => <option key={w.code} value={w.code}>{String(w.code).padStart(2, '0')} – {w.nom_fr}</option>)}
            </select></Field>
          <Field label="Validité (jours)" hint="vide = sans expiration"><input type="number" className={inputCls} value={days} onChange={(e) => setDays(e.target.value ? Number(e.target.value) : '')} /></Field>
        </div>
        <Button className="mt-2" disabled={nom.length < 3 || !scopes.length} onClick={create}>Créer la clé</Button>
        {created && (
          <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
            <div className="font-semibold text-amber-900">{created.avertissement}</div>
            <div className="mt-1 flex items-center gap-2"><code className="break-all rounded bg-white px-2 py-1">{created.cle}</code>
              <Button size="sm" variant="secondary" onClick={() => navigator.clipboard?.writeText(created.cle)}>Copier</Button></div>
          </div>
        )}
      </Card>
      <Card title="Clés existantes">
        <table className="w-full text-sm">
          <thead><tr className="border-b text-left text-xs text-gray-500"><th className="py-1">Nom</th><th>Préfixe</th><th>Portée</th><th>Codes</th><th>Territoire</th><th>Dernière utilisation</th><th>Expiration</th><th /></tr></thead>
          <tbody>
            {(d.data?.cles ?? []).map((k: any) => (
              <tr key={k.id} className={cx('border-b last:border-0', k.revoked_at && 'text-gray-400 line-through')}>
                <td className="py-1.5">{k.nom}<div className="text-xs text-gray-500 no-underline">{k.created_by_name} · {fmtDate(k.created_at)}</div></td>
                <td className="font-mono text-xs">{k.prefix}…</td>
                <td className="text-xs">{k.scopes.join(', ')}</td>
                <td className="text-xs">{k.resources?.join(', ') ?? 'tous'}</td>
                <td className="text-xs">{k.wilaya_codes?.length ? k.wilaya_codes.map((c: number) => wl.data?.find((w) => w.code === c)?.nom_fr ?? c).join(', ') : 'national'}</td>
                <td className="text-xs">{k.last_used_at ? `${fmtDate(k.last_used_at)} (${k.use_count} appels, ${k.last_ip ?? ''})` : 'jamais'}</td>
                <td className="text-xs">{k.expires_at ? fmtDate(k.expires_at) : '—'}</td>
                <td className="text-right">{!k.revoked_at && <Button size="sm" variant="ghost" onClick={async () => { if (window.confirm(`Révoquer « ${k.nom} » ? L'équipement ne pourra plus envoyer de données.`)) { await api(`/admin/api-keys/${k.id}`, { method: 'DELETE' }); d.reload(); } }}>Révoquer</Button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card title="Utilisation">
        <div className="space-y-2 text-xs">
          <p><b>Drone (position en temps réel)</b> – passerelle MAVLink fournie : <code>python scripts/passerelles/drone_mavlink.py --api {base} --code DR-TO-01 --key fdz_… --source udpin:0.0.0.0:14550</code></p>
          <pre className="overflow-x-auto rounded bg-gray-50 p-2">{`POST ${base}/api/telemetry/drones/{CODE}/positions
X-API-Key: fdz_…
{ "points": [ { "ts": "2026-12-10T09:30:05Z", "lat": 36.7012, "lon": 4.4023, "alt": 812, "battery": 76, "speed": 11.5, "heading": 245 } ] }`}</pre>
          <p><b>Station météo automatique</b> – exemple : <code>scripts/passerelles/station_push.py</code></p>
          <pre className="overflow-x-auto rounded bg-gray-50 p-2">{`POST ${base}/api/telemetry/stations/{CODE}/observations
X-API-Key: fdz_…
{ "observed_at": "2026-12-10T09:30:00Z", "temperature_c": 31.5, "humidity_pct": 24, "wind_speed_kmh": 18, "wind_dir_deg": 290, "gust_kmh": 35 }`}</pre>
          <p><b>Poste de pilotage / simulateur</b> – flotte du territoire : <code>GET {base}/api/telemetry/fleet</code> ; ordres de mission VALIDÉS : <code>GET {base}/api/telemetry/commands</code> ; avancement : <code>POST {base}/api/telemetry/missions/&#123;id&#125;/execution</code> <code>{'{ "statut": "en_route" | "sur_zone" | "retour" | "terminee_drone" }'}</code></p>
          <p className="text-gray-500">Heures en UTC. Les points d'un drone sont rattachés à sa mission en cours, sinon à sa trace libre. Les ordres de mission ne sont transmis qu'après validation explicite ; pour un drone réel, le décollage reste décidé par le télépilote.</p>
        </div>
      </Card>
    </div>
  );
}
