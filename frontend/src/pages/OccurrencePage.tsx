/**
 * Probabilité journalière d'éclosion : cartes du jour et à venir, catalogue OUVERT de facteurs,
 * calendrier agricole / jours fériés, apprentissage et diagnostics du modèle.
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '../services/api';
import { useAuth, useTerritoryFilter } from '../services/auth';
import { useRealtime } from '../services/realtime';
import { Button, Card, cx, Empty, ErrorMsg, Field, fmtDate, inputCls, Modal, useData } from '../components/ui';

type Tab = 'cartes' | 'facteurs' | 'calendrier' | 'modele';
const FAMILLES: Record<string, string> = { humain: 'Activités humaines', agriculture: 'Agriculture', calendrier: 'Calendrier', vegetation: 'Végétation',
  relief: 'Relief', meteo: 'Météo du jour', historique: 'Historique', autre: 'Autre' };
const STATUT: Record<string, [string, string]> = { calcule: ['calculé', 'bg-green-100 text-green-800'], a_calculer: ['à calculer', 'bg-amber-100 text-amber-800'],
  en_cours: ['calcul en cours…', 'bg-blue-100 text-blue-800'], erreur: ['erreur', 'bg-red-100 text-red-700'], dynamique: ['calculé chaque jour', 'bg-violet-100 text-violet-800'] };
const CALCUL: Record<string, string> = { distance: 'distance (km)', densite: 'densité / km² dans un rayon', part_surface: 'part de surface dans un rayon', attribut: 'valeur d\'un champ', valeur: 'valeur', jour: 'valeur du jour' };
const pct = (v: number) => `${(v * 100).toFixed(v < 0.001 ? 4 : 2)} %`;

export default function OccurrencePage() {
  const [tab, setTab] = useState<Tab>('cartes');
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">Probabilité d'éclosion des feux</h1>
        <span className="rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-800">Probabilité calibrée sur les départs CONNUS – à valider sur données réelles</span>
      </div>
      <div className="flex gap-1 border-b">
        {([['cartes', 'Cartes et départs attendus'], ['facteurs', 'Facteurs (liste ouverte)'], ['calendrier', 'Calendrier agricole et jours fériés'], ['modele', 'Apprentissage et diagnostics']] as const).map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-forest-700 font-semibold text-forest-800' : 'border-transparent text-gray-600')}>{l}</button>))}
      </div>
      {tab === 'cartes' && <Maps />}
      {tab === 'facteurs' && <Factors />}
      {tab === 'calendrier' && <Calendar />}
      {tab === 'modele' && <Training />}
    </div>
  );
}

// --------------------------------------------------------------- cartes
function Maps() {
  const { can } = useAuth();
  const maps = useData(() => api('/eclosion/cartes'), []);
  const models = useData(() => api('/eclosion/modeles'), []);
  const [day, setDay] = useState('');
  const [err, setErr] = useState<unknown>(null);
  useRealtime('layers:refresh', () => maps.reload());
  const active = models.data?.find((m: any) => m.active);
  return (
    <div className="space-y-4">
      {!active && <Card><Empty>Aucun modèle actif : entraînez-en un (onglet « Apprentissage ») puis activez-le.</Empty></Card>}
      {active && <p className="text-xs text-gray-600">Modèle actif n° {active.id} ({active.algorithm}, {fmtDate(active.trained_at)}). Cartes recalculées automatiquement pour aujourd'hui et les 3 jours suivants
        (FWI observé, sinon PRÉVU), visibles sur la <a className="text-forest-700 underline" href="/carte">carte nationale</a> (couches « Probabilité d'éclosion »). Hors de la saison d'apprentissage, aucune carte n'est produite.</p>}
      {!maps.data?.length ? (active && <Card><Empty>Aucune carte pour l'instant (voir la raison dans le journal du cycle ; hors saison, c'est normal).</Empty></Card>) : (
        <div className="grid gap-3 md:grid-cols-2">{maps.data.map((m: any) => (
          <Card key={m.id} title={m.metadata.titre}>
            <p className="mb-1 text-xs text-gray-600">{m.metadata.meteo} · <b>{m.metadata.attendus_total}</b> départ(s) de feu attendu(s) sur le territoire couvert {m.is_demo && <span className="text-purple-700">[démo]</span>}</p>
            <table className="w-full text-xs"><thead><tr className="text-left text-gray-500"><th>Wilaya</th><th className="text-right">Départs attendus</th></tr></thead>
              <tbody>{m.metadata.attendus_wilaya.slice(0, 8).map((w: any) => <tr key={w.code} className="border-t"><td>{String(w.code).padStart(2, '0')} – {w.nom}</td><td className="text-right">{w.attendus.toFixed(3)}</td></tr>)}</tbody></table>
            {m.metadata.limites?.length > 0 && <ul className="mt-2 list-disc ps-4 text-[11px] text-amber-800">{m.metadata.limites.map((l: string, i: number) => <li key={i}>{l}</li>)}</ul>}
          </Card>))}</div>)}
      {can('risk.manage') && active && <Card title="Rejouer un jour passé (vérification)">
        <div className="flex items-end gap-2 text-sm">
          <Field label="Jour"><input type="date" className={inputCls} value={day} onChange={(e) => setDay(e.target.value)} /></Field>
          <Button disabled={!day} onClick={async () => { setErr(null); try { await api('/eclosion/cartes/generer', { body: { jour: day } }); maps.reload(); } catch (e) { setErr(e); } }}>Calculer</Button>
        </div>
        <p className="mt-1 text-xs text-gray-500">Compare ce que le modèle aurait annoncé avec les départs réellement survenus ce jour-là (registre des incendies).</p>
        <ErrorMsg error={err} />
      </Card>}
    </div>
  );
}

// --------------------------------------------------------------- facteurs
function Factors() {
  const { can, user } = useAuth();
  const d = useData(() => api('/eclosion/facteurs'), []);
  const [edit, setEdit] = useState<any | null>(null);
  const [view, setView] = useState<any | null>(null);
  const [imp, setImp] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useRealtime('layers:refresh', () => d.reload());
  if (!d.data) return <ErrorMsg error={d.error} />;
  const manage = can('risk.manage');
  const wilayaData = !manage && can('referentiels.wilaya');
  const byFam = Object.entries(FAMILLES).map(([k, l]) => [k, l, d.data.facteurs.filter((f: any) => f.famille === k)] as const).filter(([, , l]) => l.length);
  const run = async (p: Promise<any>) => { setErr(null); try { await p; d.reload(); } catch (e) { setErr(e); } };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-xs text-gray-600">Grille de modélisation : {d.data.grille.step}° (≈ {Math.round(d.data.grille.step * 100)} km), {d.data.grille.ncols} × {d.data.grille.nrows} cellules.</span>
        {manage && <><Button size="sm" onClick={() => setEdit({ code: '', nom: '', famille: 'humain', source: { type: 'couche' }, calcul: 'distance', params: {}, actif: true })}>Ajouter un facteur</Button>
          <Button size="sm" variant="secondary" onClick={() => setImp(true)}>Importer une couche (routes, lignes électriques, décharges…)</Button>
          <Button size="sm" variant="secondary" onClick={() => run(api('/eclosion/facteurs/calculer-tout', { body: {} }))}>Calculer les facteurs en attente</Button></>}
        {wilayaData && <Button size="sm" onClick={() => setImp(true)}>Fournir une couche de ma wilaya (routes, lignes électriques, décharges…)</Button>}
      </div>
      <ErrorMsg error={err} />
      {byFam.map(([k, l, list]) => (
        <Card key={k} title={l}>
          <table className="w-full text-xs"><thead><tr className="border-b text-left text-gray-500"><th className="py-1">Facteur</th><th>Source</th><th>Calcul</th><th>État</th><th>Valeurs</th><th /></tr></thead>
            <tbody>{list.map((f: any) => (
              <tr key={f.id} className={cx('border-b border-gray-100 align-top', !f.actif && 'opacity-50')}>
                <td className="py-1"><b>{f.nom}</b> <code className="text-gray-400">{f.code}</code>{f.derive_des_feux && <span className="ms-1 rounded bg-red-50 px-1 text-[10px] text-red-700">dérivé des feux</span>}
                  {f.description && <div className="text-gray-500">{f.description}</div>}</td>
                <td>{srcLabel(f, d.data)}{(f.source_donnees || f.licence || f.date_donnees) && <div className="text-[10px] text-gray-500">{[f.source_donnees, f.date_donnees, f.licence].filter(Boolean).join(' · ')}</div>}</td>
                <td>{CALCUL[f.calcul]}{f.params?.rayon_m ? ` (${f.params.rayon_m / 1000} km)` : ''}{f.params?.champ ? ` « ${f.params.champ} »` : ''}</td>
                <td><span className={cx('rounded px-1', STATUT[f.statut]?.[1])}>{STATUT[f.statut]?.[0]}</span>
                  {f.wilayas_a_recalculer?.length > 0 && <div className="text-[10px] text-amber-700" title="Données de ces wilayas modifiées : leurs cellules seront mises à jour par « Recalculer ma wilaya » ou par un calcul national">à mettre à jour : wilaya(s) {f.wilayas_a_recalculer.join(', ')}</div>}{f.erreur && <div className="max-w-xs text-[10px] text-red-700">{f.erreur}</div>}</td>
                <td>{f.stats ? <button className="text-forest-700 underline" onClick={() => setView(f)}>{fmtN(f.stats.min)} – {fmtN(f.stats.max)}</button> : '—'}</td>
                <td className="whitespace-nowrap text-right">{manage && <>
                  {!f.dynamique && <Button size="sm" variant="ghost" onClick={() => run(api(`/eclosion/facteurs/${f.id}/calculer`, { body: {} }))}>Calculer</Button>}
                  <Button size="sm" variant="ghost" onClick={() => setEdit(f)}>Modifier</Button></>}</td>
              </tr>))}</tbody></table>
        </Card>))}
      {d.data.couches.length > 0 && <Card title="Couches importées">
        <table className="w-full text-xs"><tbody>{d.data.couches.map((c: any) => (
          <tr key={c.id} className="border-b border-gray-100"><td className="py-1"><b>{c.nom}</b>{c.theme && <span className="ms-1 rounded bg-gray-100 px-1 text-[10px]">thème {c.theme}</span>}</td>
            <td>{c.wilaya_code ? `wilaya ${c.wilaya_code} – ${c.wilaya}` : 'nationale'}</td><td>{c.type_geom}, {c.nb_objets} objet(s)</td><td>{[c.source, c.date_donnees, c.licence].filter(Boolean).join(' · ')}</td>
            <td className="text-right">{(manage || (wilayaData && c.wilaya_code === user?.wilayaCode)) && <Button size="sm" variant="ghost" onClick={() => run(api(`/eclosion/couches/${c.id}`, { method: 'DELETE' }))}>Supprimer</Button>}</td></tr>))}</tbody></table>
      </Card>}
      {edit && <FactorModal f={edit} data={d.data} onClose={() => setEdit(null)} onDone={() => { setEdit(null); d.reload(); }} />}
      {imp && <ImportModal themes={d.data.themes ?? []} national={manage} onClose={() => setImp(false)} onDone={() => { setImp(false); d.reload(); }} />}
      {view && <GridModal f={view} onClose={() => setView(null)} />}
    </div>
  );
}
const fmtN = (v: number) => (Math.abs(v) >= 100 ? Math.round(v).toString() : Math.abs(v) >= 1 ? v.toFixed(1) : v.toPrecision(2));
function srcLabel(f: any, data: any) {
  const s = f.source;
  if (s.type === 'couche') return `couche « ${f.couche ?? s.layer_id} »`;
  if (s.type === 'theme') return `thème « ${s.theme} » (couches des wilayas : ${data.couches.filter((c: any) => c.theme === s.theme).length})`;
  if (s.type === 'table') return data.tables[s.table]?.label ?? s.table;
  if (s.type === 'occupation_sol') return `occupation du sol, classes ${s.classes.join(', ')}`;
  return ({ cote: 'trait de côte', relief: `relief des wilayas (${s.variable})`, meteo: `stations (${s.variable})`, calendrier: `calendrier (${s.variable})`, historique: 'départs antérieurs' } as any)[s.type] ?? s.type;
}

function FactorModal({ f, data, onClose, onDone }: { f: any; data: any; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState<any>(structuredClone(f));
  const [err, setErr] = useState<unknown>(null);
  const t = v.source.type;
  const dyn = ['meteo', 'calendrier', 'historique'].includes(t);
  const setSrc = (s: any) => {
    const calcul = ['meteo', 'calendrier', 'historique'].includes(s.type) ? 'jour' : s.type === 'occupation_sol' ? 'part_surface' : s.type === 'relief' ? 'valeur' : s.type === 'cote' ? 'distance' : v.calcul === 'jour' ? 'distance' : v.calcul;
    setV({ ...v, source: s, calcul });
  };
  const save = async () => {
    setErr(null);
    const body = { ...v, params: { ...(v.params ?? {}), rayon_m: v.params?.rayon_m === '' || v.params?.rayon_m == null ? undefined : Number(v.params.rayon_m) } };
    for (const k of ['id', 'statut', 'erreur', 'stats', 'computed_at', 'couche', 'created_at', 'updated_at', 'created_by', 'dynamique', 'is_demo']) delete body[k];
    for (const k of ['description', 'source_donnees', 'licence', 'date_donnees']) if (!body[k]) delete body[k];
    try { await api(f.id ? `/eclosion/facteurs/${f.id}` : '/eclosion/facteurs', { method: f.id ? 'PUT' : 'POST', body }); onDone(); } catch (e) { setErr(e); }
  };
  const del = async () => { try { await api(`/eclosion/facteurs/${f.id}`, { method: 'DELETE' }); onDone(); } catch (e) { setErr(e); } };
  return (
    <Modal open wide title={f.id ? `Facteur – ${f.nom}` : 'Nouveau facteur'} onClose={onClose}>
      <div className="grid gap-3 text-sm md:grid-cols-3">
        <Field label="Code (identifiant)"><input className={inputCls} value={v.code} onChange={(e) => setV({ ...v, code: e.target.value })} placeholder="distance_routes_km" /></Field>
        <Field label="Nom"><input className={inputCls} value={v.nom} onChange={(e) => setV({ ...v, nom: e.target.value })} /></Field>
        <Field label="Famille"><select className={inputCls} value={v.famille} onChange={(e) => setV({ ...v, famille: e.target.value })}>{Object.entries(FAMILLES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Source">
          <select className={inputCls} value={t === 'couche' ? `couche:${v.source.layer_id ?? ''}` : t === 'theme' ? `theme:${v.source.theme}` : t === 'table' ? `table:${v.source.table}` : t} onChange={(e) => {
            const x = e.target.value;
            if (x.startsWith('theme:')) setSrc({ type: 'theme', theme: x.slice(6) });
            else if (x.startsWith('couche:')) setSrc({ type: 'couche', layer_id: Number(x.slice(7)) });
            else if (x.startsWith('table:')) setSrc({ type: 'table', table: x.slice(6) });
            else if (x === 'occupation_sol') setSrc({ type: 'occupation_sol', classes: [40] });
            else if (x === 'relief') setSrc({ type: 'relief', variable: 'altitude' });
            else if (x === 'meteo') setSrc({ type: 'meteo', variable: 'fwi' });
            else if (x === 'calendrier') setSrc({ type: 'calendrier', variable: 'mois' });
            else setSrc({ type: x });
          }}>
            <optgroup label="Thèmes (couches fournies par les wilayas, réunies)">{(data.themes ?? []).map((th: string) => <option key={th} value={`theme:${th}`}>{th}</option>)}</optgroup>
            <optgroup label="Couches importées">{data.couches.map((c: any) => <option key={c.id} value={`couche:${c.id}`}>{c.nom} ({c.type_geom})</option>)}</optgroup>
            <optgroup label="Référentiels">{Object.entries(data.tables).map(([k, x]: any) => <option key={k} value={`table:${k}`}>{x.label}</option>)}<option value="cote">Trait de côte</option></optgroup>
            <optgroup label="Rasters"><option value="occupation_sol">Occupation du sol (ESA WorldCover)</option><option value="relief">Relief (MNT, pente, exposition des wilayas)</option></optgroup>
            <optgroup label="Du jour"><option value="meteo">Météo des stations</option><option value="calendrier">Calendrier</option><option value="historique">Départs antérieurs</option></optgroup>
          </select></Field>
        {t === 'occupation_sol' && <Field label="Classes WorldCover (virgules)" hint="10 arbres, 20 arbustes, 30 herbacées, 40 cultures, 50 bâti, 60 sol nu"><input className={inputCls} value={v.source.classes.join(',')} onChange={(e) => setV({ ...v, source: { ...v.source, classes: e.target.value.split(',').map((x) => Number(x.trim())).filter(Boolean) } })} /></Field>}
        {t === 'relief' && <Field label="Variable"><select className={inputCls} value={v.source.variable} onChange={(e) => setV({ ...v, source: { ...v.source, variable: e.target.value } })}><option value="altitude">Altitude</option><option value="pente">Pente</option>
          <option value="exposition_nord">Exposition nord (cos : +1 nord, −1 sud)</option><option value="exposition_est">Exposition est (sin : +1 est, −1 ouest)</option></select></Field>}
        {t === 'meteo' && <Field label="Variable"><select className={inputCls} value={v.source.variable} onChange={(e) => setV({ ...v, source: { ...v.source, variable: e.target.value } })}>{['fwi', 'isi', 'dc', 'jours_sans_pluie'].map((x) => <option key={x}>{x}</option>)}</select></Field>}
        {t === 'calendrier' && <Field label="Variable"><select className={inputCls} value={v.source.variable} onChange={(e) => setV({ ...v, source: { ...v.source, variable: e.target.value } })}>{[['mois', 'Mois'], ['fin_de_semaine', 'Vendredi ou samedi'], ['jour_ferie', 'Jour férié'], ['moisson', 'Période de moisson'], ['ecobuage', 'Période d\'écobuage']].map(([a, b]) => <option key={a} value={a}>{b}</option>)}</select></Field>}
        {!dyn && <Field label="Calcul"><select className={inputCls} value={v.calcul} onChange={(e) => setV({ ...v, calcul: e.target.value })} disabled={['occupation_sol', 'relief', 'cote'].includes(t)}>
          {(['couche', 'theme', 'table'].includes(t) ? ['distance', 'densite', 'part_surface', 'attribut'] : [v.calcul]).map((c) => <option key={c} value={c}>{CALCUL[c]}</option>)}</select></Field>}
        {['densite', 'part_surface'].includes(v.calcul) && <Field label="Rayon (m)" hint="0 = la cellule seule"><input type="number" className={inputCls} value={v.params?.rayon_m ?? ''} onChange={(e) => setV({ ...v, params: { ...v.params, rayon_m: e.target.value } })} /></Field>}
        {v.calcul === 'attribut' && <Field label="Champ numérique"><input className={inputCls} value={v.params?.champ ?? ''} onChange={(e) => setV({ ...v, params: { ...v.params, champ: e.target.value } })} /></Field>}
        <Field label="Source des données"><input className={inputCls} value={v.source_donnees ?? ''} onChange={(e) => setV({ ...v, source_donnees: e.target.value })} /></Field>
        <Field label="Date des données"><input className={inputCls} value={v.date_donnees ?? ''} onChange={(e) => setV({ ...v, date_donnees: e.target.value })} /></Field>
        <Field label="Licence"><input className={inputCls} value={v.licence ?? ''} onChange={(e) => setV({ ...v, licence: e.target.value })} /></Field>
        <div className="md:col-span-3"><Field label="Description"><input className={inputCls} value={v.description ?? ''} onChange={(e) => setV({ ...v, description: e.target.value })} /></Field></div>
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={v.actif} onChange={(e) => setV({ ...v, actif: e.target.checked })} />Actif</label>
        <label className="flex items-center gap-2 text-xs md:col-span-2"><input type="checkbox" checked={v.derive_des_feux} onChange={(e) => setV({ ...v, derive_des_feux: e.target.checked })} />Construit à partir des incendies (zones brûlées…) : risque de fuite</label>
      </div>
      <ErrorMsg error={err} />
      <div className="mt-3 flex justify-between">{f.id ? <Button variant="ghost" onClick={del}>Supprimer</Button> : <span />}<div className="flex gap-2"><Button variant="secondary" onClick={onClose}>Annuler</Button><Button onClick={save}>Enregistrer</Button></div></div>
    </Modal>
  );
}

function ImportModal({ themes, national, onClose, onDone }: { themes: string[]; national: boolean; onClose: () => void; onDone: () => void }) {
  const { user } = useAuth();
  const [v, setV] = useState({ nom: '', source: '', licence: '', date_donnees: '', theme: '', wilaya_code: user?.wilayaCode ? String(user.wilayaCode) : '', remplacer: 'true' });
  const [file, setFile] = useState<File | null>(null);
  const [r, setR] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const go = async () => {
    setErr(null);
    const fd = new FormData();
    fd.append('file', file!); Object.entries(v).forEach(([k, x]) => x && fd.append(k, x));
    try { setR(await api('/eclosion/couches', { form: fd })); } catch (e) { setErr(e); }
  };
  return (
    <Modal open title="Importer une couche source" onClose={r ? onDone : onClose}>
      <div className="space-y-2 text-sm">
        <p className="text-xs text-gray-600">GeoJSON, KML, Shapefile zippé (.shp + .dbf + .prj) ou CSV avec latitude / longitude, en WGS84. Exemples : routes et pistes, lignes électriques, décharges, campings, voies ferrées.
          Données OpenStreetMap : licence ODbL, mention « © contributeurs OpenStreetMap » obligatoire.</p>
        <Field label="Nom de la couche"><input className={inputCls} value={v.nom} onChange={(e) => setV({ ...v, nom: e.target.value })} /></Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="Thème" hint="ex. routes, lignes_electriques, decharges"><input className={inputCls} list="themes-facteurs" value={v.theme} onChange={(e) => setV({ ...v, theme: e.target.value.toLowerCase() })} />
            <datalist id="themes-facteurs">{[...new Set(['routes', 'lignes_electriques', 'decharges', ...themes])].map((t) => <option key={t} value={t} />)}</datalist></Field>
          <Field label="Wilaya" hint={national ? 'vide = couche nationale' : 'votre wilaya'}><input type="number" min={1} max={58} className={inputCls} disabled={!national} value={v.wilaya_code} onChange={(e) => setV({ ...v, wilaya_code: e.target.value })} /></Field>
          <label className="flex items-end gap-2 pb-2 text-xs"><input type="checkbox" checked={v.remplacer === 'true'} onChange={(e) => setV({ ...v, remplacer: String(e.target.checked) })} />Remplacer la couche précédente de ce thème pour cette wilaya</label>
        </div>
        {!national && <p className="rounded bg-sky-50 p-2 text-xs text-sky-900">Seuls les objets qui touchent votre wilaya sont conservés. Les facteurs « par thème » réunissent les couches de toutes les wilayas.</p>}
        <div className="grid grid-cols-3 gap-2">
          <Field label="Source"><input className={inputCls} value={v.source} onChange={(e) => setV({ ...v, source: e.target.value })} /></Field>
          <Field label="Licence"><input className={inputCls} value={v.licence} onChange={(e) => setV({ ...v, licence: e.target.value })} /></Field>
          <Field label="Date des données"><input className={inputCls} value={v.date_donnees} onChange={(e) => setV({ ...v, date_donnees: e.target.value })} /></Field>
        </div>
        <input type="file" accept=".geojson,.json,.kml,.zip,.csv" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        <ErrorMsg error={err} />
        {r ? <div className="rounded bg-green-50 p-2 text-xs text-green-800">{r.objets} objet(s) importé(s) ({r.type_geom}){r.rejetes ? `, ${r.rejetes} rejeté(s)` : ''}{r.hors_wilaya ? `, ${r.hors_wilaya} hors de la wilaya (écartés)` : ''}{r.remplacees ? `, ${r.remplacees} couche(s) précédente(s) remplacée(s)` : ''}. Les facteurs de ce thème sont à recalculer.</div>
          : <div className="flex justify-end"><Button disabled={!file || v.nom.length < 2} onClick={go}>Importer</Button></div>}
      </div>
    </Modal>
  );
}

function GridModal({ f, onClose }: { f: any; onClose: () => void }) {
  const d = useData(() => api(`/eclosion/facteurs/${f.id}/grille`), [f.id]);
  const cv = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!d.data || !cv.current) return;
    const { grid: g, values, stats } = d.data;
    const c = cv.current, ctx = c.getContext('2d')!;
    c.width = g.ncols; c.height = g.nrows;
    const img = ctx.createImageData(g.ncols, g.nrows);
    const lo = stats.min, hi = stats.max === stats.min ? stats.min + 1 : stats.max;
    values.forEach((v: number | null, i: number) => {
      if (v === null) return;
      const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
      img.data.set([Math.round(255 * t), Math.round(80 + 100 * (1 - Math.abs(t - 0.5) * 2)), Math.round(255 * (1 - t)), 255], i * 4);
    });
    ctx.putImageData(img, 0, 0);
  }, [d.data]);
  return (
    <Modal open wide title={`${f.nom} – grille`} onClose={onClose}>
      <ErrorMsg error={d.error} />
      {d.data && <div className="space-y-2 text-xs">
        <canvas ref={cv} className="w-full border" style={{ imageRendering: 'pixelated' }} />
        <div className="flex items-center gap-2"><span>{fmtN(d.data.stats.min)}</span><div className="h-2 flex-1 rounded" style={{ background: 'linear-gradient(90deg, rgb(0,80,255), rgb(128,180,128), rgb(255,80,0))' }} /><span>{fmtN(d.data.stats.max)}</span></div>
        <p className="text-gray-500">Moyenne {fmtN(d.data.stats.moyenne)} · {d.data.stats.valeurs} cellule(s) sur {d.data.stats.cellules} · calculé le {fmtDate(d.data.computed_at)}{d.data.stats.note ? ` · ${d.data.stats.note}` : ''}</p>
      </div>}
    </Modal>
  );
}

// --------------------------------------------------------------- calendrier
function Calendar() {
  const { can, user, territory } = useAuth();
  const terr = useTerritoryFilter();
  const d = useData(() => api('/eclosion/calendrier'), []);
  const [rows, setRows] = useState<Record<number, any>>({});
  const [fer, setFer] = useState({ jour: '', nom: '' });
  const [err, setErr] = useState<unknown>(null);
  const [ok, setOk] = useState<string | null>(null);
  if (!d.data) return <ErrorMsg error={d.error} />;
  const canEdit = (w: number) => can('forecasts.manage') && (!territory || territory.mode === 'national' || user?.wilayaCode === w);
  const val = (w: any, k: string) => rows[w.wilaya_code]?.[k] ?? w[k] ?? '';
  const set = (w: any, k: string, x: string) => setRows({ ...rows, [w.wilaya_code]: { ...(rows[w.wilaya_code] ?? {}), [k]: x } });
  const save = async (w: any) => {
    setErr(null); setOk(null);
    const body: any = {};
    for (const k of ['moisson_debut', 'moisson_fin', 'ecobuage_debut', 'ecobuage_fin']) body[k] = val(w, k) || null;
    try { await api(`/eclosion/calendrier/agricole/${w.wilaya_code}`, { method: 'PUT', body }); setOk(`${w.nom_fr} enregistrée`); d.reload(); } catch (e) { setErr(e); }
  };
  const list = terr(d.data.agricole.map((w: any) => ({ ...w, code: w.wilaya_code })));
  return (
    <div className="space-y-4">
      <Card title="Calendrier agricole par wilaya (jour-mois, ex. 06-01)">
        <p className="mb-2 text-xs text-gray-600">Sert aux facteurs « période de moisson » et « période d'écobuage ». Tant qu'il n'est pas saisi, ces facteurs sont écartés de l'apprentissage (valeur inconnue). Chaque wilaya saisit le sien.</p>
        <ErrorMsg error={err} />{ok && <p className="text-xs text-green-700">{ok}</p>}
        <div className="max-h-[28rem] overflow-y-auto"><table className="w-full text-xs"><thead className="sticky top-0 bg-white"><tr className="border-b text-left text-gray-500"><th className="py-1">Wilaya</th><th>Moisson : début</th><th>fin</th><th>Écobuage : début</th><th>fin</th><th /></tr></thead>
          <tbody>{list.map((w: any) => (
            <tr key={w.wilaya_code} className="border-b border-gray-100">
              <td className="py-1">{String(w.wilaya_code).padStart(2, '0')} – {w.nom_fr}</td>
              {['moisson_debut', 'moisson_fin', 'ecobuage_debut', 'ecobuage_fin'].map((k) => <td key={k}><input disabled={!canEdit(w.wilaya_code)} className="w-16 rounded border px-1 py-0.5" placeholder="MM-JJ" value={val(w, k)} onChange={(e) => set(w, k, e.target.value)} /></td>)}
              <td className="text-right">{canEdit(w.wilaya_code) && rows[w.wilaya_code] && <Button size="sm" variant="ghost" onClick={() => save(w)}>Enregistrer</Button>}</td>
            </tr>))}</tbody></table></div>
      </Card>
      <Card title="Jours fériés">
        <p className="mb-2 text-xs text-gray-600">Les fêtes civiles sont récurrentes (MM-JJ). Les fêtes religieuses suivent le calendrier lunaire : saisissez leur date exacte pour chaque année, y compris les années passées utilisées pour l'apprentissage (AAAA-MM-JJ).</p>
        <div className="flex flex-wrap gap-1 text-xs">{d.data.feries.map((f: any) => (
          <span key={f.id} className="rounded border px-1.5 py-0.5">{f.jour} – {f.nom}{can('risk.manage') && <button className="ms-1 text-red-600" onClick={async () => { await api(`/eclosion/calendrier/feries/${f.id}`, { method: 'DELETE' }); d.reload(); }}>×</button>}</span>))}</div>
        {can('risk.manage') && <div className="mt-2 flex items-end gap-2 text-sm">
          <Field label="Date (AAAA-MM-JJ ou MM-JJ)"><input className={inputCls} value={fer.jour} onChange={(e) => setFer({ ...fer, jour: e.target.value })} /></Field>
          <Field label="Nom"><input className={inputCls} value={fer.nom} onChange={(e) => setFer({ ...fer, nom: e.target.value })} /></Field>
          <Button onClick={async () => { setErr(null); try { await api('/eclosion/calendrier/feries', { body: fer }); setFer({ jour: '', nom: '' }); d.reload(); } catch (e) { setErr(e); } }}>Ajouter</Button>
        </div>}
      </Card>
    </div>
  );
}

// --------------------------------------------------------------- apprentissage
function Training() {
  const { can } = useAuth();
  const fac = useData(() => api('/eclosion/facteurs'), []);
  const models = useData(() => api('/eclosion/modeles'), []);
  const [sel, setSel] = useState<string[] | null>(null);
  const [cmp, setCmp] = useState<string[]>([]);
  const [algos, setAlgos] = useState(['logreg', 'random_forest', 'xgboost', 'lightgbm']);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [view, setView] = useState<any | null>(null);
  const [reg, setReg] = useState<any | null>(null);
  useEffect(() => { if (fac.data && !sel) setSel(fac.data.facteurs.filter((f: any) => f.actif && (f.dynamique || f.statut === 'calcule')).map((f: any) => f.code)); if (fac.data && !reg) setReg(fac.data.reglages); }, [fac.data]);
  if (!fac.data || !sel) return <ErrorMsg error={fac.error} />;
  const train = async () => {
    setBusy(true); setErr(null);
    try { const r = await api('/eclosion/modele/entrainer', { body: { facteurs: sel, comparer: cmp, algorithms: algos } }); models.reload(); setView({ ...r, id: r.modelId, fresh: true }); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <div className="space-y-4">
      {can('risk.manage') && <Card title="Entraîner un modèle">
        <div className="space-y-3 text-sm">
          <p className="text-xs text-gray-600">Chaque couple (cellule, jour) de la saison est un cas possible ; les départs connus sont les « cas », des couples tirés au hasard sans départ sont les « témoins » ({fac.data.reglages.temoins_par_feu} par départ).
            La probabilité est ensuite ramenée à l'échelle réelle et contrôlée sur l'année la plus récente (départs attendus / observés). Cochez « comparer » pour mesurer ce qu'un facteur apporte vraiment.</p>
          <table className="w-full text-xs"><thead><tr className="border-b text-left text-gray-500"><th>Utiliser</th><th>Comparer avec / sans</th><th>Facteur</th><th>État</th></tr></thead>
            <tbody>{fac.data.facteurs.filter((f: any) => f.actif).map((f: any) => {
              const ready = f.dynamique || f.statut === 'calcule';
              return (<tr key={f.code} className="border-b border-gray-100">
                <td><input type="checkbox" disabled={!ready} checked={sel.includes(f.code)} onChange={(e) => setSel(e.target.checked ? [...sel, f.code] : sel.filter((x) => x !== f.code))} /></td>
                <td><input type="checkbox" disabled={!sel.includes(f.code)} checked={cmp.includes(f.code)} onChange={(e) => setCmp(e.target.checked ? [...cmp, f.code] : cmp.filter((x) => x !== f.code))} /></td>
                <td>{f.nom}</td><td>{ready ? <span className="text-green-700">prêt</span> : <span className="text-amber-700">{STATUT[f.statut]?.[0]}</span>}</td></tr>);
            })}</tbody></table>
          <div className="flex flex-wrap gap-3 text-xs">{['logreg', 'random_forest', 'xgboost', 'lightgbm'].map((a) => <label key={a} className="flex items-center gap-1"><input type="checkbox" checked={algos.includes(a)} onChange={(e) => setAlgos(e.target.checked ? [...algos, a] : algos.filter((x) => x !== a))} />{a}</label>)}</div>
          <ErrorMsg error={err} />
          <Button disabled={busy || !sel.length || !algos.length} onClick={train}>{busy ? 'Apprentissage en cours (plusieurs minutes possibles)…' : 'Lancer l\'apprentissage'}</Button>
        </div>
      </Card>}
      {can('settings.manage') && reg && <Card title="Réglages">
        <div className="grid gap-2 text-sm md:grid-cols-4">
          <Field label="Pas de la grille" hint="Changer le pas impose de recalculer les facteurs"><select className={inputCls} value={reg.grille_pas} onChange={(e) => setReg({ ...reg, grille_pas: Number(e.target.value) })}><option value={0.05}>0,05° (≈ 5 km)</option><option value={0.02}>0,02° (≈ 2 km)</option><option value={0.01}>0,01° (≈ 1 km)</option></select></Field>
          <Field label="Mois de la saison (virgules)"><input className={inputCls} value={reg.mois_saison.join(',')} onChange={(e) => setReg({ ...reg, mois_saison: e.target.value.split(',').map((x) => Number(x.trim())).filter((x) => x >= 1 && x <= 12) })} /></Field>
          <Field label="Témoins par départ"><input type="number" className={inputCls} value={reg.temoins_par_feu} onChange={(e) => setReg({ ...reg, temoins_par_feu: Number(e.target.value) })} /></Field>
          <Field label="Rayon de l'historique (m)"><input type="number" className={inputCls} value={reg.rayon_historique_m} onChange={(e) => setReg({ ...reg, rayon_historique_m: Number(e.target.value) })} /></Field>
        </div>
        <Button size="sm" className="mt-2" onClick={async () => { setErr(null); try { await api('/eclosion/reglages', { method: 'PUT', body: reg }); fac.reload(); } catch (e) { setErr(e); } }}>Enregistrer</Button>
      </Card>}
      <Card title="Modèles entraînés">
        {!models.data?.length ? <Empty>Aucun modèle.</Empty> : (
          <table className="w-full text-xs"><thead><tr className="border-b text-left text-gray-500"><th className="py-1">N°</th><th>Date</th><th>Algorithme</th><th>AUC temporelle</th><th>AUC spatiale</th><th>Attendus / observés</th><th /></tr></thead>
            <tbody>{models.data.map((m: any) => (
              <tr key={m.id} className="border-b border-gray-100">
                <td className="py-1">{m.id}{m.active && <span className="ms-1 rounded bg-green-100 px-1 text-green-800">actif</span>}{m.is_demo && <span className="ms-1 text-purple-700">[démo]</span>}</td>
                <td>{fmtDate(m.trained_at)}</td><td>{m.algorithm}</td><td>{m.metrics?.temporelle?.auc_roc ?? '—'}</td><td>{m.metrics?.spatiale?.auc_roc ?? '—'}</td>
                <td>{m.metrics?.temporelle?.rapport ?? '—'}</td>
                <td className="whitespace-nowrap text-right"><Button size="sm" variant="ghost" onClick={() => setView(m)}>Détails</Button>
                  {can('risk.manage') && !m.active && <Button size="sm" variant="ghost" onClick={async () => { setErr(null); try { await api(`/eclosion/modeles/${m.id}/activer`, { body: {} }); models.reload(); } catch (e) { setErr(e); } }}>Activer</Button>}</td>
              </tr>))}</tbody></table>)}
      </Card>
      {view && <ModelModal m={view} onClose={() => setView(null)} />}
    </div>
  );
}

function ModelModal({ m, onClose }: { m: any; onClose: () => void }) {
  // résultat frais (apprentissage) ou modèle enregistré : mêmes informations, formes différentes
  const met = m.fresh ? m.models.find((x: any) => x.algorithm === m.best_algorithm).metrics : m.metrics;
  const all = m.fresh ? m.models : m.metrics.tous_les_modeles ?? [];
  const perm = m.fresh ? m.permutation : m.metrics.permutation;
  const comp = m.fresh ? m.comparaison : m.metrics.comparaison;
  const colin = m.fresh ? m.colinearite : m.metrics.colinearite;
  const summary = m.fresh ? m.summary : m.training_summary;
  const warn = m.fresh ? m.avertissements : summary?.avertissements;
  const ecartes = m.fresh ? m.ecartes : summary?.ecartes;
  const algo = m.fresh ? m.best_algorithm : m.algorithm;
  const t = met.temporelle ?? {};
  return (
    <Modal open wide title={`Modèle d'éclosion – ${algo}`} onClose={onClose}>
      <div className="space-y-3 text-xs">
        {warn?.length > 0 && <div className="rounded border border-amber-300 bg-amber-50 p-2 text-amber-900">{warn.map((w: string, i: number) => <p key={i}>{w}</p>)}</div>}
        {m.is_demo && <p className="font-semibold text-purple-700">Entraîné sur des incendies FICTIFS de démonstration : diagnostics sans valeur scientifique.</p>}
        <div className="grid gap-2 md:grid-cols-3">
          <div className="rounded border p-2"><div className="font-semibold">Validation temporelle (année {t.annee_test})</div>AUC {t.auc_roc ?? '—'} · AUC-PR {t.auc_pr ?? '—'}<br />Départs attendus {t.attendus ?? '—'} / observés {t.observes ?? '—'} (rapport {t.rapport ?? '—'})</div>
          <div className="rounded border p-2"><div className="font-semibold">Validation spatiale (blocs de 1°)</div>AUC {met.spatiale?.auc_roc ?? '—'} · AUC-PR {met.spatiale?.auc_pr ?? '—'}</div>
          <div className="rounded border p-2"><div className="font-semibold">Échantillon</div>{summary?.positifs} départs, {summary?.temoins} témoins, {summary?.annees?.join(', ')}<br />Probabilité moyenne (cellule, jour) : {summary?.probabilite_moyenne_cellule_jour ? Number(summary.probabilite_moyenne_cellule_jour).toExponential(2) : '—'}</div>
        </div>
        {t.fiabilite && <div><div className="font-semibold">Fiabilité (année de test, échelle de l'échantillon)</div>
          <table className="w-full"><thead><tr className="text-left text-gray-500"><th>Prévu</th><th>Observé</th><th>n</th></tr></thead><tbody>{t.fiabilite.map((b: any, i: number) => <tr key={i} className="border-t"><td>{pct(b.prevu)}</td><td>{pct(b.observe)}</td><td>{b.n}</td></tr>)}</tbody></table></div>}
        <div><div className="font-semibold">Algorithmes comparés</div>
          <table className="w-full"><thead><tr className="text-left text-gray-500"><th>Algorithme</th><th>AUC temporelle</th><th>AUC spatiale</th><th>Attendus / observés</th></tr></thead>
            <tbody>{all.map((x: any) => <tr key={x.algorithm} className={cx('border-t', x.algorithm === algo && 'font-semibold')}><td>{x.algorithm}</td><td>{x.metrics.temporelle?.auc_roc ?? '—'}</td><td>{x.metrics.spatiale?.auc_roc ?? '—'}</td><td>{x.metrics.temporelle?.rapport ?? '—'}</td></tr>)}</tbody></table></div>
        {perm && <div><div className="font-semibold">Importance par permutation (baisse d'AUC si le facteur est brouillé)</div>
          {Object.entries(perm).sort((a: any, b: any) => b[1].baisse_auc - a[1].baisse_auc).map(([k, v]: any) => (
            <div key={k} className="flex items-center gap-2"><span className="w-48 truncate">{k}</span><div className="h-2 rounded bg-forest-600" style={{ width: `${Math.max(1, v.baisse_auc * 800)}px` }} /><span>{v.baisse_auc}</span></div>))}</div>}
        {comp?.length > 0 && <div><div className="font-semibold">Avec / sans (gain d'AUC apporté par le facteur)</div>
          <table className="w-full"><tbody>{comp.map((c: any) => <tr key={c.facteur} className="border-t"><td>{c.facteur}</td><td>temporel {c.gain_auc_temporel ?? '—'}</td><td>spatial {c.gain_auc_spatial ?? '—'}</td><td className="font-semibold">{c.verdict ?? c.remarque}</td></tr>)}</tbody></table></div>}
        {colin?.length > 0 && <div><div className="font-semibold">Facteurs redondants</div>{colin.map((c: any, i: number) => <p key={i}>{c.a} ↔ {c.b} (ρ = {c.rho})</p>)}</div>}
        {ecartes && Object.keys(ecartes).length > 0 && <div><div className="font-semibold">Facteurs écartés</div>{Object.entries(ecartes).map(([k, v]: any) => <p key={k}>{k} : {v}</p>)}</div>}
      </div>
    </Modal>
  );
}
