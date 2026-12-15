import { useState } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api } from '../services/api';
import { Button, Card, cx, ErrorMsg, Field, fmtDate, inputCls, Modal, useData } from '../components/ui';

export function HistoryImport({ onDone }: { onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [report, setReport] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const imports = useData(() => api('/history/imports'), []);
  const send = async (dry: boolean) => {
    if (!file) return;
    setBusy(true); setErr(null);
    const fd = new FormData(); fd.append('file', file); fd.append('dry_run', String(dry));
    try { const r = await api('/history/import', { form: fd }); setReport(r); imports.reload(); if (!dry) onDone(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <div className="grid gap-4 xl:grid-cols-3">
      <Card title="Importer des incendies historiques" className="xl:col-span-2">
        <p className="mb-2 text-xs text-gray-600">Formats : CSV (; ou ,), Excel (.xlsx, 1re feuille), GeoJSON, KML, Shapefile zippé (.shp + .dbf + .prj, reprojeté en WGS84).
          Colonnes reconnues (synonymes acceptés) : code_externe, date, heure, annee, wilaya (code ou nom), commune, lon, lat, vegetation / type_foret, cause, superficie_ha, statut,
          temperature, humidite, vent_kmh, precipitations_mm, fwi, ffmc, dmc, dc, isi, bui, superficie_forestiere_ha, vegetation_touchee, infrastructures, zones_habitees, degats.
          Une géométrie polygonale est importée comme périmètre final. Modèle : <code>data/samples/historique_exemple.csv</code>.</p>
        <div className="flex flex-wrap items-center gap-2">
          <input type="file" accept=".csv,.txt,.xlsx,.geojson,.json,.kml,.zip" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setReport(null); }} className="text-sm" />
          <Button size="sm" variant="secondary" disabled={!file || busy} onClick={() => send(true)}>1. Contrôler (à blanc)</Button>
          <Button size="sm" disabled={!file || busy || !report?.dryRun || report.valides === 0} onClick={() => send(false)}>2. Importer les {report?.dryRun ? report.valides : ''} enregistrements valides</Button>
        </div>
        <ErrorMsg error={err} />
        {report && (
          <div className="mt-3 space-y-2">
            <div className={cx('rounded p-2 text-sm', report.dryRun ? 'bg-sky-50' : 'bg-emerald-50')}>
              {report.dryRun ? 'Contrôle à blanc (rien n\'est enregistré)' : 'Import effectué'} – {report.format} : {report.enregistrements} enregistrements · <b>{report.valides} valides</b> ·
              {' '}{report.doublons} doublons · {report.erreurs} erreurs · {report.avec_avertissements} avec avertissements{!report.dryRun && <> · <b>{report.importes} importés</b></>}
            </div>
            {report.lignes.length > 0 && (
              <div className="max-h-72 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-white"><tr className="border-b text-gray-500"><th className="py-1 text-start">Ligne</th><th className="text-start">Statut</th><th className="text-start">Détail</th></tr></thead>
                  <tbody>{report.lignes.map((l: any) => (
                    <tr key={l.ligne} className="border-b align-top last:border-0"><td className="py-1">{l.ligne}</td>
                      <td className={cx(l.statut === 'erreur' ? 'text-red-700' : l.statut === 'doublon' ? 'text-amber-700' : 'text-gray-700')}>{l.statut}{l.doublon_de && ` (${l.doublon_de})`}</td>
                      <td>{[...l.erreurs, ...l.avertissements].join(' ; ')}</td></tr>
                  ))}</tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </Card>
      <Card title="Imports récents">
        {imports.data?.map((i: any) => (
          <div key={i.id} className="border-b py-1 text-xs last:border-0">{fmtDate(i.created_at)} – {i.filename} ({i.format}) {i.dry_run ? 'à blanc' : `: ${i.report.importes} importés`} · {i.report.doublons} doublons · {i.report.erreurs} erreurs <span className="text-gray-500">{i.full_name}</span></div>
        ))}
      </Card>
    </div>
  );
}

export function HistoryStats() {
  const [group, setGroup] = useState('annee');
  const [demo, setDemo] = useState(true);
  const s = useData(() => api('/history/stats', { params: { group, demo: demo ? undefined : 'false' } }), [group, demo]);
  return (
    <Card title="Statistiques de la base historique" actions={<>
      <select className="rounded border px-2 py-1 text-xs" value={group} onChange={(e) => setGroup(e.target.value)}>
        <option value="annee">par année</option><option value="mois">par mois</option><option value="wilaya">par wilaya</option><option value="cause">par cause</option>
        <option value="vegetation">par végétation / essence</option><option value="classe_superficie">par classe de superficie</option></select>
      <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={demo} onChange={(e) => setDemo(e.target.checked)} />données démo</label></>}>
      <ResponsiveContainer width="100%" height={280}>
        <BarChart data={s.data?.rows ?? []}><CartesianGrid strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="cle" fontSize={10} interval={0} angle={group === 'wilaya' || group === 'vegetation' ? -30 : 0} textAnchor={group === 'wilaya' || group === 'vegetation' ? 'end' : 'middle'} height={group === 'wilaya' || group === 'vegetation' ? 80 : 30} />
          <YAxis yAxisId="a" fontSize={11} /><YAxis yAxisId="b" orientation="right" fontSize={11} /><Tooltip /><Legend />
          <Bar yAxisId="a" dataKey="incendies" name="Incendies" fill="#22583b" /><Bar yAxisId="b" dataKey="superficie_ha" name="Superficie (ha)" fill="#c2410c" />
        </BarChart>
      </ResponsiveContainer>
      <p className="text-[11px] text-gray-500">{s.data?.note}</p>
    </Card>
  );
}

export function FireEditModal({ open, fire, onClose, onDone }: { open: boolean; fire: any; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState<any>({});
  const [err, setErr] = useState<unknown>(null);
  const hist = useData(() => (open ? api(`/history/fires/${fire.id}/history`) : Promise.resolve([])), [open, fire.id]);
  const val = (k: string) => (v[k] !== undefined ? v[k] : fire[k] ?? '');
  const save = async () => {
    try {
      const body: any = { ...v };
      if (body.declared_area_ha !== undefined) body.declared_area_ha = body.declared_area_ha === '' ? null : Number(body.declared_area_ha);
      if (body.wilaya_code !== undefined) body.wilaya_code = body.wilaya_code === '' ? null : Number(body.wilaya_code);
      if (body.lon !== undefined || body.lat !== undefined) { body.lon = Number(body.lon ?? fire.lon); body.lat = Number(body.lat ?? fire.lat); }
      await api(`/history/fires/${fire.id}`, { method: 'PATCH', body });
      setV({}); onDone();
    } catch (e) { setErr(e); }
  };
  return (
    <Modal open={open} title={`Modifier la fiche ${fire.code}`} onClose={onClose} wide>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
        <Field label="Végétation / essence"><input className={inputCls} value={val('vegetation_type')} onChange={(e) => setV({ ...v, vegetation_type: e.target.value })} /></Field>
        <Field label="Cause probable"><input className={inputCls} value={val('cause_probable')} onChange={(e) => setV({ ...v, cause_probable: e.target.value })} /></Field>
        <Field label="Commune"><input className={inputCls} value={val('commune')} onChange={(e) => setV({ ...v, commune: e.target.value })} /></Field>
        <Field label="Statut de confirmation"><select className={inputCls} value={val('confirmation_status')} onChange={(e) => setV({ ...v, confirmation_status: e.target.value })}><option value="confirme">Confirmé</option><option value="presume">Présumé</option><option value="non_confirme">Non confirmé</option></select></Field>
        <Field label="Superficie déclarée (ha)"><input type="number" className={inputCls} value={val('declared_area_ha')} onChange={(e) => setV({ ...v, declared_area_ha: e.target.value })} /></Field>
        <Field label="Code wilaya"><input type="number" className={inputCls} value={val('wilaya_code')} onChange={(e) => setV({ ...v, wilaya_code: e.target.value })} /></Field>
        <Field label="Latitude éclosion"><input className={inputCls} value={v.lat ?? fire.lat} onChange={(e) => setV({ ...v, lat: e.target.value })} /></Field>
        <Field label="Longitude éclosion"><input className={inputCls} value={v.lon ?? fire.lon} onChange={(e) => setV({ ...v, lon: e.target.value })} /></Field>
        <Field label="Référence externe (DGF)"><input className={inputCls} value={val('external_ref')} onChange={(e) => setV({ ...v, external_ref: e.target.value })} /></Field>
        <div className="col-span-2 md:col-span-3"><Field label="Motif de la modification"><input className={inputCls} value={v.comment ?? ''} onChange={(e) => setV({ ...v, comment: e.target.value })} /></Field></div>
      </div>
      <ErrorMsg error={err} />
      <div className="mt-2 flex justify-end"><Button onClick={save}>Enregistrer (nouvelle version)</Button></div>
      <div className="mt-3 text-xs font-semibold text-gray-600">Historique des modifications (version actuelle : {fire.version})</div>
      <div className="max-h-48 overflow-y-auto">
        {hist.data?.length === 0 && <div className="text-xs text-gray-500">Aucune modification.</div>}
        {hist.data?.map((h: any) => (
          <div key={h.id} className="border-b py-1 text-xs last:border-0">v{h.version} – {fmtDate(h.created_at)} – {h.full_name}{h.comment && ` : « ${h.comment} »`}
            <div className="text-gray-600">{Object.entries(h.changes).map(([k, c]: any) => `${k} : ${JSON.stringify(c.avant)} → ${JSON.stringify(c.apres)}`).join(' ; ')}</div></div>
        ))}
      </div>
    </Modal>
  );
}
