/**
 * Carte des combustibles : occupation du sol (ESA WorldCover par défaut) traduite en modèles de combustible.
 * La correspondance est une hypothèse documentée et modifiable ; les massifs de l'inventaire restent prioritaires.
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../services/auth';
import { Button, Card, cx, ErrorMsg, Field, inputCls, useData } from '../../components/ui';

const FUEL_COLORS: Record<string, string> = {
  A1: '#f4e285', A2: '#e9c46a', A3: '#f4a261', A4: '#9b2226', A5: '#bc6c25', A6: '#dda15e', A7: '#2d6a4f', A8: '#52b788',
  A9: '#74c69d', A10: '#1b4332', A11: '#a68a64', A12: '#7f5539', A13: '#582f0e', NB: '#d9d9d9', GR2: '#ffe066', SH5: '#c1121f', TU5: '#40916c',
};
const color = (c: string) => FUEL_COLORS[c] ?? '#888';

export default function FuelsPanel() {
  const { can } = useAuth();
  const d = useData(() => api('/combustibles'), []);
  const wl = useData(() => api<any[]>('/public/wilayas'), []);
  const [v, setV] = useState<any | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [ok, setOk] = useState(false);
  useEffect(() => { if (d.data && !v) setV(structuredClone(d.data.reglages)); }, [d.data]);
  if (!d.data || !v) return <ErrorMsg error={d.error} />;
  const os = v.occupation_sol;
  const editable = can('referentiels.manage');
  const fuels: any[] = d.data.modeles ?? Object.keys(FUEL_COLORS).map((c) => ({ code: c, nom: c }));
  const setOs = (k: string, val: any) => setV({ ...v, occupation_sol: { ...os, [k]: val } });
  const save = async () => {
    setErr(null); setOk(false);
    try { await api('/combustibles', { method: 'PUT', body: v }); setOk(true); d.reload(); } catch (e) { setErr(e); }
  };
  return (
    <div className="space-y-4">
      <Card title="Carte des combustibles à partir de l'occupation du sol">
        <div className="space-y-3 text-sm">
          <p className="text-xs text-gray-600">
            Pour chaque simulation, le moteur lit l'occupation du sol sur la zone de calcul (lecture partielle des tuiles, au pas de la grille) et la traduit en modèles de combustible
            avec la table ci-dessous. <b>Les massifs de l'inventaire forestier restent prioritaires</b> là où ils existent ; une opératrice peut toujours imposer un modèle unique.
            Si la source est illisible, la simulation le signale et utilise le modèle par défaut.
          </p>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={!editable} checked={os.actif} onChange={(e) => setOs('actif', e.target.checked)} />Utiliser la carte d'occupation du sol</label>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Nom de la source"><input disabled={!editable} className={inputCls} value={os.nom} onChange={(e) => setOs('nom', e.target.value)} /></Field>
            <Field label="Modèle par défaut (pas de donnée, classe non traduite)">
              <select disabled={!editable} className={inputCls} value={v.defaut_hors_donnees} onChange={(e) => setV({ ...v, defaut_hors_donnees: e.target.value })}>
                {fuels.map((f) => <option key={f.code} value={f.code}>{f.code} – {f.nom}</option>)}</select></Field>
            <div className="md:col-span-2"><Field label="Adresse des tuiles ({tuile} = N36E006…)" hint="URL des tuiles COG, ou chemin sur le serveur scientifique (tuiles déposées localement, fonctionnement hors ligne)">
              <input disabled={!editable} className={inputCls} value={os.source} onChange={(e) => setOs('source', e.target.value)} /></Field></div>
            <div className="md:col-span-2"><Field label="Mention obligatoire (licence)"><input disabled={!editable} className={inputCls} value={os.attribution} onChange={(e) => setOs('attribution', e.target.value)} /></Field></div>
          </div>
          <table className="w-full text-xs">
            <thead><tr className="border-b text-left text-gray-500"><th className="py-1">Classe d'occupation du sol</th><th>Modèle de combustible</th><th>Justification (hypothèse)</th></tr></thead>
            <tbody>{Object.entries(d.data.nomenclature).map(([k, label]: any) => (
              <tr key={k} className="border-b border-gray-100">
                <td className="py-1">{k} – {label}</td>
                <td><span className="me-1 inline-block h-3 w-3 rounded-sm align-middle" style={{ background: color(os.correspondance[k]) }} />
                  <select disabled={!editable} className="rounded border px-1 py-0.5" value={os.correspondance[k] ?? ''} onChange={(e) => setOs('correspondance', { ...os.correspondance, [k]: e.target.value })}>
                    <option value="">— non traduit (défaut) —</option>{fuels.map((f) => <option key={f.code} value={f.code}>{f.code} – {f.nom}</option>)}</select></td>
                <td><input disabled={!editable} className="w-full rounded border px-1 py-0.5" value={os.justification?.[k] ?? ''} onChange={(e) => setOs('justification', { ...os.justification, [k]: e.target.value })} /></td>
              </tr>))}</tbody>
          </table>
          {!d.data.modeles && <p className="text-xs text-amber-700">Moteur scientifique arrêté : la liste des modèles ne peut pas être vérifiée.</p>}
          <ErrorMsg error={err} />{ok && <p className="text-xs text-green-700">Réglages enregistrés : ils s'appliquent aux prochaines simulations.</p>}
          {editable && <Button onClick={save}>Enregistrer</Button>}
        </div>
      </Card>
      <Preview wilayas={wl.data ?? []} />
    </div>
  );
}

function Preview({ wilayas }: { wilayas: any[] }) {
  const [pt, setPt] = useState({ lon: 7.75, lat: 36.9, demi_cote_km: 5, pas_m: 100 });
  const [r, setR] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const cv = useRef<HTMLCanvasElement>(null);
  const run = async () => {
    setBusy(true); setErr(null);
    try { setR(await api('/combustibles/apercu', { body: pt })); } catch (e) { setErr(e); setR(null); } finally { setBusy(false); }
  };
  useEffect(() => {
    if (!r || !cv.current) return;
    const n = r.taille, c = cv.current, ctx = c.getContext('2d')!;
    c.width = n; c.height = n;
    const img = ctx.createImageData(n, n);
    const cols = [[255, 255, 255], ...r.legende.map((l: any) => { const h = color(l.code); return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)); })];
    r.grille.forEach((row: number[], y: number) => row.forEach((k, x) => { img.data.set([...cols[k], 255], (y * n + x) * 4); }));
    ctx.putImageData(img, 0, 0);
  }, [r]);
  return (
    <Card title="Aperçu autour d'un point (lecture réelle de la source)">
      <div className="flex flex-wrap items-end gap-2 text-sm">
        <Field label="Chef-lieu"><select className={inputCls} onChange={(e) => { const w = wilayas.find((x) => String(x.code) === e.target.value); if (w?.lon) setPt({ ...pt, lon: w.lon, lat: w.lat }); }}>
          <option value="">—</option>{wilayas.filter((w) => w.lon).map((w) => <option key={w.code} value={w.code}>{String(w.code).padStart(2, '0')} – {w.nom_fr}</option>)}</select></Field>
        <Field label="Longitude"><input type="number" step="0.01" className={cx(inputCls, 'w-28')} value={pt.lon} onChange={(e) => setPt({ ...pt, lon: Number(e.target.value) })} /></Field>
        <Field label="Latitude"><input type="number" step="0.01" className={cx(inputCls, 'w-28')} value={pt.lat} onChange={(e) => setPt({ ...pt, lat: Number(e.target.value) })} /></Field>
        <Field label="Demi-côté (km)"><input type="number" className={cx(inputCls, 'w-20')} value={pt.demi_cote_km} onChange={(e) => setPt({ ...pt, demi_cote_km: Number(e.target.value) })} /></Field>
        <Field label="Pas (m)"><input type="number" className={cx(inputCls, 'w-20')} value={pt.pas_m} onChange={(e) => setPt({ ...pt, pas_m: Number(e.target.value) })} /></Field>
        <Button disabled={busy} onClick={run}>{busy ? 'Lecture…' : 'Afficher'}</Button>
      </div>
      <p className="mt-1 text-xs text-gray-500">Utilise les réglages ENREGISTRÉS. La première lecture d'une zone peut prendre plusieurs secondes (téléchargement partiel des tuiles).</p>
      <ErrorMsg error={err} />
      {r && <div className="mt-3 flex flex-wrap gap-4">
        <canvas ref={cv} className="h-80 w-80 border" style={{ imageRendering: 'pixelated' }} />
        <div className="space-y-2 text-xs">
          <div className="font-semibold">Modèles de combustible</div>
          {r.legende.map((l: any) => <div key={l.code} className="flex items-center gap-2"><span className="inline-block h-3 w-3 rounded-sm" style={{ background: color(l.code) }} />{l.code} – {l.nom}</div>)}
          <div className="flex items-center gap-2"><span className="inline-block h-3 w-3 rounded-sm border" style={{ background: '#fff' }} />non traduit / pas de donnée (modèle par défaut)</div>
          <div className="pt-2 font-semibold">Occupation du sol</div>
          {Object.values(r.classes).sort((a: any, b: any) => b.part - a.part).map((c: any) => <div key={c.classe}>{c.classe} : {Math.round(c.part * 1000) / 10} % → {c.combustible ?? 'défaut'}</div>)}
        </div>
      </div>}
    </Card>
  );
}
