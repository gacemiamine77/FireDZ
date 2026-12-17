import { useEffect, useState } from 'react';
import { api, uploadForm } from '../../services/api';
import { useAuth } from '../../services/auth';
import { Button, Card, cx, ErrorMsg, Field, dateLocale, fmtDate, inputCls, useData } from '../../components/ui';

const LAYERS = [
  ['forests', 'Massifs forestiers (polygones)'],
  ['sensitive', 'Infrastructures et enjeux exposés'],
  ['water', 'Points d\'eau (points)'],
  ['communes', 'Limites communales officielles (polygones)'],
  ['wilayas', 'Limites des wilayas officielles (polygones, champ code 1–58)'],
  ['airspace', 'Espace aérien réglementé (polygones : nom, motif, plafond, plancher, référence)'],
  ['stations', 'Stations météo – catalogue (points : code, nom, organisme, type, altitude)'],
] as const;
const MODES = [['ajout', 'Ajouter'], ['mettre_a_jour', 'Mettre à jour par code (IFN, stations…)'], ['remplacer_demo', 'Remplacer les données de démonstration'], ['remplacer_tout', 'Remplacer toute la couche']] as const;
const HINTS: Record<string, string> = {
  forests: 'Inventaire forestier (IFN) : champs reconnus automatiquement – code (CODE_IFN, à indiquer dans « Champ du code »), nom, essence, formation, recouvrement (%), hauteur (m), modèle de combustible (A1 à A13, utilisé tel quel par les simulations ; sinon déduit de l\'essence), année. Les autres champs sont conservés. Mise à jour d\'un inventaire : mode « Mettre à jour par code ».',
  sensitive: 'Champs : nom, catégorie (type, nature…). Points, lignes ou polygones.',
  water: 'Champs : nom, type, capacité (m³). CSV accepté avec colonnes latitude et longitude.',
  airspace: 'Source : AIP / Aviation civile, ministère de la Défense. Champs : nom, motif, plafond (m), plancher (m), référence. Utilisé pour avertir lors des missions drones.',
  stations: 'Catalogue des stations (pas les mesures) : code, nom, organisme, type (synop/ONM, locale, mobile), altitude, latitude/longitude. Les mesures arrivent par import CSV (Ressources → Stations météo) ou automatiquement par clé d\'API.',
  communes: 'Limites officielles (INCT) : nom et code de commune.',
  wilayas: 'Limites officielles : champ code de wilaya (1 à 58).',
};

export default function ReferentielsPanel() {
  const { can } = useAuth();
  const s = useData(() => api('/referentiels'), []);
  const x = s.data;
  return (
    <div className="space-y-3">
      <ErrorMsg error={s.error} />
      {can('referentiels.wilaya') && !can('referentiels.manage') && <RecalcCard />}
      {x && (
        <Card title="Contenu actuel des référentiels">
          <div className="grid gap-2 text-sm md:grid-cols-2">
            <Line label="Massifs forestiers" v={`${x.forests.total} (dont ${x.forests.demo} de démonstration)`} warn={x.forests.total === x.forests.demo} />
            <Line label="Infrastructures et enjeux" v={`${x.sensitive.total} (dont ${x.sensitive.demo} de démonstration)`} warn={x.sensitive.total === x.sensitive.demo} />
            <Line label="Points d'eau" v={`${x.water.total} (dont ${x.water.demo} de démonstration)`} warn={x.water.total === x.water.demo} />
            <Line label="Inventaire forestier (IFN)" v={x.forests.ifn ? `${x.forests.ifn} peuplement(s) codé(s), ${x.forests.combustible_fourni} avec modèle de combustible, dernier inventaire ${x.forests.derniere_annee ?? '?'}` : 'non importé'} warn={!x.forests.ifn} />
            <Line label="Espace aérien réglementé" v={`${x.airspace.total} zone(s) (dont ${x.airspace.demo} de démonstration)`} warn={x.airspace.total === x.airspace.demo} />
            <Line label="Stations météo" v={`${x.stations.total} (dont ${x.stations.demo} de démonstration)`} warn={x.stations.total === x.stations.demo} />
            <Line label="Communes" v={`${x.communes.avec_limites} avec limites (${x.communes.osm} OpenStreetMap, non officielles ; ${x.communes.rattachement_approx} rattachées approximativement à une wilaya)`} warn={x.communes.avec_limites === 0} />
            <Line label="Wilayas" v={`${x.wilayas.avec_limites}/58 avec limites (${x.wilayas.osm} OpenStreetMap)`} warn={x.wilayas.avec_limites < 58} />
            <Line label="Frontière nationale" v={x.frontiere.chargee ? x.frontiere.licence : 'non chargée'} warn={!x.frontiere.chargee} />
            <Line label="Postes de vigie" v={`${x.vigies.champ_calcule}/${x.vigies.total} avec champ de vision calculé sur MNT`} warn={x.vigies.champ_calcule === 0} />
          </div>
          <p className="mt-2 text-xs text-gray-500">Les limites OpenStreetMap (via geoBoundaries) sont fournies pour que la carte soit utilisable ; elles ne remplacent pas les limites officielles de l'INCT.
            Les 18 wilayas concernées par le découpage de 2019/2021 n'ont pas de limites tant que les limites officielles ne sont pas importées.</p>
        </Card>
      )}
      {(can('referentiels.manage') || can('referentiels.wilaya')) && <ImportForm onDone={s.reload} />}
      {(can('referentiels.manage') || can('referentiels.wilaya')) && x && <DemForm dems={x.mnt} usage={x.stockage_rasters} onDone={s.reload} />}
      {x?.imports?.length > 0 && (
        <Card title="Imports récents">
          <table className="w-full text-sm"><tbody>
            {x.imports.map((i: any) => (
              <tr key={i.id} className="border-b last:border-0"><td className="py-1 text-xs">{fmtDate(i.created_at)}</td><td>{i.layer}</td><td className="text-xs">{i.filename}</td>
                <td className="text-xs">{i.mode}</td><td className="text-xs">{i.resume ? `${i.resume.inserees} insérée(s), ${i.resume.supprimees} supprimée(s)` : ''}</td><td className="text-xs">{i.full_name}</td></tr>
            ))}
          </tbody></table>
        </Card>
      )}
    </div>
  );
}

const ETAPES: Record<string, string> = {
  facteurs: 'Facteurs d\'éclosion (cellules de la wilaya)', fwi_observe: 'FWI observé', carte_danger: 'Carte de danger du jour',
  fwi_prevu: 'FWI prévu', cartes_danger_prevues: 'Cartes de danger prévues', cartes_eclosion: 'Cartes de probabilité d\'éclosion J0–J+3',
};
const ETAT: Record<string, [string, string]> = {
  ok: ['fait', 'text-green-700'], ignore: ['sans objet', 'text-gray-500'], erreur: ['erreur', 'text-red-700'],
  termine: ['terminé', 'text-green-700'], partiel: ['terminé avec des erreurs', 'text-amber-700'], en_cours: ['en cours…', 'text-sky-700'],
};

/** « Recalculer ma wilaya » : rafraîchir les calculs après avoir fourni des données, sans attendre le cycle automatique. */
function RecalcCard() {
  const d = useData(() => api('/eclosion/recalcul-wilaya'), []);
  const [err, setErr] = useState<unknown>(null);
  const x = d.data;
  const busy = x?.en_cours || x?.dernier?.statut === 'en_cours';
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => d.reload(), 3000);
    return () => clearInterval(t);
  }, [busy]);
  const pending = (x?.facteurs ?? []).filter((f: any) => f.en_attente);
  const go = async () => { setErr(null); try { await api('/eclosion/recalcul-wilaya', { body: {} }); d.reload(); } catch (e) { setErr(e); } };
  return (
    <Card title={`Recalculer ma wilaya${x ? ` (${x.wilaya})` : ''}`}>
      <p className="mb-2 text-xs text-gray-600">Après avoir importé ou corrigé des données (relief, massifs, enjeux, routes…, mesures et prévisions des stations),
        relancez les calculs sans attendre le cycle automatique : facteurs d'éclosion sur les cellules de votre wilaya, FWI, cartes de danger du jour et prévues,
        cartes de probabilité d'éclosion. Les cartes restent nationales (même méthode et même modèle partout) ; le modèle et ses pondérations relèvent des profils nationaux.</p>
      <ErrorMsg error={err ?? d.error} />
      {x && <div className="space-y-2 text-sm">
        {pending.length > 0
          ? <p className="text-amber-800">Données modifiées depuis le dernier calcul : {pending.map((f: any) => f.nom).join(', ')}.</p>
          : <p className="text-gray-600">Aucun facteur en attente de mise à jour pour votre wilaya.</p>}
        {x.facteurs.some((f: any) => !f.calcule_national) && <p className="text-xs text-gray-500">Non encore calculés au niveau national (premier calcul par un profil national) :
          {' '}{x.facteurs.filter((f: any) => !f.calcule_national).map((f: any) => f.nom).join(', ')}.</p>}
        <div className="flex items-center gap-3">
          <Button size="sm" disabled={busy || !!x.prochain_possible} onClick={go}>{busy ? 'Recalcul en cours…' : 'Recalculer ma wilaya'}</Button>
          {x.prochain_possible && !busy && <span className="text-xs text-gray-500">Possible à partir de {new Date(x.prochain_possible).toLocaleTimeString(dateLocale())}</span>}
        </div>
        {x.dernier && <div className="rounded border p-2 text-xs">
          <div className="mb-1">Dernier recalcul : {fmtDate(x.dernier.started_at)}{x.dernier.demande_par_nom ? ` par ${x.dernier.demande_par_nom}` : ''} —
            {' '}<span className={ETAT[x.dernier.statut]?.[1]}>{ETAT[x.dernier.statut]?.[0]}</span></div>
          <table className="w-full"><tbody>{(x.dernier.etapes ?? []).map((e: any) => (
            <tr key={e.nom} className="border-t align-top"><td className="py-0.5 pe-2">{ETAPES[e.nom] ?? e.nom}</td>
              <td className={cx('pe-2', ETAT[e.statut]?.[1])}>{ETAT[e.statut]?.[0]}</td>
              <td className="text-gray-600">{stepDetail(e)}</td></tr>))}</tbody></table>
        </div>}
      </div>}
    </Card>
  );
}
function stepDetail(e: any): string {
  const d = e.detail;
  if (d == null) return '';
  if (typeof d === 'string') return d;
  if (e.nom === 'facteurs' && Array.isArray(d)) {
    const groups = new Map<string, string[]>();
    for (const f of d) {
      const k = f.statut === 'mis_a_jour' ? 'mis à jour' : f.erreur ? `erreur (${f.erreur})` : f.raison ?? f.statut;
      groups.set(k, [...(groups.get(k) ?? []), f.facteur]);
    }
    return [...groups].map(([k, l]) => `${k} : ${l.join(', ')}`).join(' — ');
  }
  if (e.nom === 'carte_danger') return `carte n° ${d.carte} du ${d.jour}`;
  if (e.nom === 'cartes_eclosion' && Array.isArray(d)) return d.map((x: any) => `${x.jour} ${x.ok ? '✓' : `: ${x.raison}`}`).join(' ; ');
  if (e.nom === 'cartes_danger_prevues' && Array.isArray(d)) return d.map((x: any) => `${x.echeance} ${x.carte ? (x.inchangee ? 'inchangée' : '✓') : x.manque ?? ''}`).join(' ; ');
  if (e.nom === 'fwi_observe' && Array.isArray(d)) return d.map((x: any) => `${x.jour} : ${x.stations} station(s)`).join(' ; ');
  if (e.nom === 'fwi_prevu') return `${d.stations} station(s)`;
  return '';
}

function Line({ label, v, warn }: { label: string; v: string; warn?: boolean }) {
  return <div><span className="font-medium">{label} : </span><span className={cx(warn && 'text-amber-700')}>{v}</span></div>;
}

const WILAYA_LAYERS = ['forests', 'sensitive', 'water', 'stations'];

function ImportForm({ onDone }: { onDone: () => void }) {
  const { can, user } = useAuth();
  const national = can('referentiels.manage');
  const layers = national ? LAYERS : LAYERS.filter(([k]) => WILAYA_LAYERS.includes(k));
  const [layer, setLayer] = useState<string>('forests');
  const [mode, setMode] = useState<string>('remplacer_demo');
  const [file, setFile] = useState<File | null>(null);
  const [source, setSource] = useState('');
  const [licence, setLicence] = useState('');
  const [champNom, setChampNom] = useState('');
  const [champCat, setChampCat] = useState('');
  const [champCode, setChampCode] = useState('');
  const [rep, setRep] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const send = async (dry: boolean) => {
    if (!file) return;
    setBusy(true); setErr(null);
    const fd = new FormData();
    fd.append('file', file); fd.append('layer', layer); fd.append('mode', layer === 'communes' || layer === 'wilayas' ? (mode === 'remplacer_demo' ? 'ajout' : mode) : mode);
    fd.append('dry_run', String(dry)); if (source) fd.append('source', source); if (licence) fd.append('licence', licence);
    if (champNom) fd.append('champ_nom', champNom); if (champCat) fd.append('champ_categorie', champCat);
    if (champCode) fd.append('champ_code', champCode);
    try { setRep(await api('/referentiels/import', { form: fd })); if (!dry) onDone(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <Card title="Importer des données réelles (GeoJSON, KML, Shapefile zippé, CSV latitude/longitude)">
      {!national && <p className="mb-2 rounded bg-sky-50 p-2 text-xs text-sky-900">Vous êtes responsable des données de la wilaya {user?.wilayaCode} : seuls les objets situés dans votre wilaya sont retenus,
        et les modes « remplacer » ne suppriment que les objets de votre wilaya. Les limites administratives et l'espace aérien sont gérés au niveau national.</p>}
      <ErrorMsg error={err} />
      <div className="grid gap-2 md:grid-cols-3">
        <Field label="Couche"><select className={inputCls} value={layer} onChange={(e) => { setLayer(e.target.value); setRep(null); }}>{layers.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Mode"><select className={inputCls} value={mode} onChange={(e) => setMode(e.target.value)}>{MODES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Fichier"><input type="file" accept=".geojson,.json,.kml,.zip,.csv" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setRep(null); }} className="text-sm" /></Field>
        <Field label="Source (ex. DGF – inventaire 2024)"><input className={inputCls} value={source} onChange={(e) => setSource(e.target.value)} /></Field>
        <Field label="Licence / conditions d'utilisation"><input className={inputCls} value={licence} onChange={(e) => setLicence(e.target.value)} /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Champ du nom" hint="auto si vide"><input className={inputCls} value={champNom} onChange={(e) => setChampNom(e.target.value)} placeholder={rep?.champs_detectes?.[0] ?? ''} /></Field>
          <Field label="Champ catégorie / essence"><input className={inputCls} value={champCat} onChange={(e) => setChampCat(e.target.value)} /></Field>
        </div>
        <Field label="Champ du code" hint="ex. CODE_IFN ; auto si vide"><input className={inputCls} value={champCode} onChange={(e) => setChampCode(e.target.value)} /></Field>
      </div>
      <p className="mt-1 text-xs text-gray-500">{HINTS[layer]}</p>
      <div className="mt-2 flex gap-2">
        <Button size="sm" variant="secondary" disabled={!file || busy} onClick={() => send(true)}>Contrôle à blanc</Button>
        <Button size="sm" disabled={!file || busy || !rep || rep.resume.valides === 0 || !rep.controle_a_blanc} onClick={() => send(false)}>Importer {rep?.resume?.valides ?? ''} entité(s)</Button>
      </div>
      {rep && (
        <div className="mt-2 text-sm">
          <div>{rep.controle_a_blanc ? 'Contrôle à blanc' : 'Import effectué'} ({rep.format}) : {rep.resume.lues} lue(s), {rep.resume.valides} valide(s), {rep.resume.erreurs} en erreur
            {!rep.controle_a_blanc && <> · {rep.resume.inserees} insérée(s), {rep.resume.mises_a_jour ?? 0} mise(s) à jour, {rep.resume.supprimees} supprimée(s)</>}</div>
          {rep.champs_detectes?.length > 0 && <div className="text-xs text-gray-500">Champs du fichier : {rep.champs_detectes.join(', ')}</div>}
          {rep.lignes.length > 0 && <ul className="mt-1 max-h-40 overflow-auto text-xs text-red-700">{rep.lignes.slice(0, 50).map((l: any) => <li key={l.ligne}>Entité {l.ligne} : {l.erreurs.join(' ; ')}</li>)}</ul>}
        </div>
      )}
    </Card>
  );
}

function DemForm({ dems, usage, onDone }: { dems: any[]; usage?: { rasters_mo: number; base_mo: number; quota_mo: number }; onDone: () => void }) {
  const { can, user } = useAuth();
  const national = can('referentiels.manage');
  const [file, setFile] = useState<File | null>(null);
  const [source, setSource] = useState('');
  const [licence, setLicence] = useState('');
  const [kind, setKind] = useState<'mnt' | 'pente' | 'exposition'>('mnt');
  const [unite, setUnite] = useState<'degres' | 'pourcent'>('degres');
  const [wil, setWil] = useState<string>(user?.wilayaCode ? String(user.wilayaCode) : '');
  const [target, setTarget] = useState(0);
  const [obsH, setObsH] = useState(10);
  const [rep, setRep] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const go = async (fn: () => Promise<any>) => { setBusy(true); setErr(null); try { setRep(await fn()); onDone(); } catch (e) { setErr(e); } finally { setBusy(false); } };
  // Import : état affiché juste sous le bouton (envoi → traitement → résultat)
  const [imp, setImp] = useState<{ phase: 'envoi' | 'traitement' | 'ok' | 'erreur'; pct?: number; t0: number; res?: any; err?: any } | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!imp || imp.phase === 'ok' || imp.phase === 'erreur') return;
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [imp?.phase]);
  const importing = imp?.phase === 'envoi' || imp?.phase === 'traitement';
  const sendRaster = async () => {
    const fd = new FormData(); fd.append('source', source); fd.append('licence', licence); fd.append('kind', kind);
    if (kind === 'pente') fd.append('unite', unite); if (wil) fd.append('wilaya_code', wil);
    fd.append('file', file!);
    const t0 = Date.now();
    setImp({ phase: 'envoi', pct: 0, t0 });
    try {
      const res = await uploadForm('/referentiels/mnt', fd, (r) => setImp((x) => x && x.phase === 'envoi' ? (r >= 1 ? { ...x, phase: 'traitement', pct: 100 } : { ...x, pct: Math.round(r * 100) }) : x));
      setImp({ phase: 'ok', t0, res });
      onDone();
    } catch (e) {
      setImp({ phase: 'erreur', t0, err: e });
    }
  };
  const secs = imp ? Math.round((Date.now() - imp.t0) / 1000) : 0;
  return (
    <Card title="Relief : MNT, pente, exposition – et champ de vision des postes de vigie">
      {usage && <div className="mb-2 rounded bg-gray-50 p-2 text-xs">
        <div className="flex justify-between"><span>Rasters rangés dans la base : <b>{usage.rasters_mo} Mo</b> sur un quota de {usage.quota_mo} Mo</span>
          <span className="text-gray-500">base entière : {usage.base_mo} Mo</span></div>
        <div className="mt-1 h-1.5 rounded bg-gray-200"><div className={cx('h-1.5 rounded', usage.rasters_mo / usage.quota_mo > 0.8 ? 'bg-amber-600' : 'bg-forest-700')}
          style={{ width: `${Math.min(100, (usage.rasters_mo / usage.quota_mo) * 100)}%` }} /></div>
        <div className="mt-1 text-gray-500">Les rasters sont découpés en tuiles et rangés dans la base de données (rien n'est perdu au redémarrage du serveur).
          Un MNT à 30 m d'une wilaya occupe de l'ordre de 5 à 20 Mo. Importer de préférence le MNT seul : pente et exposition en sont recalculées.</div>
      </div>}
      <p className="mb-2 text-xs text-gray-600">Chaque wilaya importe SES rasters GeoTIFF (MNT ; pente et exposition facultatives), aucune donnée n'est téléchargée par la plateforme.
        Ils servent à la propagation (pente et exposition par cellule), aux facteurs d'éclosion (altitude, pente, exposition) et à la priorisation de la prévention.
        Si une wilaya fournit pente et exposition, elles sont utilisées telles quelles ; sinon elles sont calculées à partir du MNT. Exposition attendue en degrés depuis le nord (0–360, valeur négative = plat).
        Les calculs se font wilaya par wilaya, avec les rasters de la wilaya concernée, puis les rasters nationaux éventuels pour les zones non couvertes.</p>
      <p className="mb-2 text-xs text-gray-600">Champ de vision : MNT couvrant les postes (ex. MNT national, Copernicus DEM GLO-30, SRTM 30 m).
        Le champ de vision est calculé par lignes de visée depuis chaque poste (rayon de visibilité du poste), avec courbure terrestre et réfraction.
        La végétation et les bâtiments ne figurent pas dans un MNT : la visibilité réelle peut être plus faible.</p>
      <ErrorMsg error={err} />
      <div className="grid gap-2 md:grid-cols-4">
        <Field label="Type de raster"><select className={inputCls} value={kind} onChange={(e) => setKind(e.target.value as any)}>
          <option value="mnt">MNT (altitude, m)</option><option value="pente">Pente (facultatif)</option><option value="exposition">Exposition, ° depuis le nord (facultatif)</option></select></Field>
        {kind === 'pente' && <Field label="Unité de la pente"><select className={inputCls} value={unite} onChange={(e) => setUnite(e.target.value as any)}>
          <option value="degres">degrés</option><option value="pourcent">pourcentage</option></select></Field>}
        <Field label="Wilaya" hint={national ? 'vide = raster national' : 'votre wilaya'}>
          <input type="number" min={1} max={58} className={inputCls} value={wil} disabled={!national} onChange={(e) => setWil(e.target.value)} /></Field>
        <Field label="Fichier GeoTIFF"><input type="file" accept=".tif,.tiff" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setImp(null); }} className="text-sm" /></Field>
        <Field label="Source"><input className={inputCls} value={source} onChange={(e) => setSource(e.target.value)} placeholder="MNT de la conservation des forêts" /></Field>
        <Field label="Licence"><input className={inputCls} value={licence} onChange={(e) => setLicence(e.target.value)} /></Field>
        <div className="flex items-end"><Button size="sm" disabled={!file || busy || importing} onClick={sendRaster}>{importing ? 'Import en cours…' : 'Importer le raster'}</Button></div>
      </div>
      {imp && <div className={cx('mt-2 rounded-md border px-3 py-2 text-sm',
        imp.phase === 'ok' ? 'border-green-200 bg-green-50 text-green-900' : imp.phase === 'erreur' ? 'border-red-200 bg-red-50 text-red-800' : 'border-sky-200 bg-sky-50 text-sky-900')} role="status">
        {imp.phase === 'envoi' && <>
          <div>Envoi du fichier {file?.name} ({((file?.size ?? 0) / 1e6).toFixed(1)} Mo) : {imp.pct} %</div>
          <div className="mt-1 h-1.5 rounded bg-sky-100"><div className="h-1.5 rounded bg-sky-600" style={{ width: `${imp.pct}%` }} /></div></>}
        {imp.phase === 'traitement' && <div>Fichier reçu. Lecture, reprojection et découpage en tuiles par le moteur scientifique… {secs} s
          {secs > 30 && <div className="mt-1 text-xs">Sur un hébergement gratuit, le moteur peut mettre une à deux minutes à se réveiller. Ne pas fermer la page.</div>}</div>}
        {imp.phase === 'ok' && <div><b>Raster importé</b> en {secs} s : {imp.res.nb_tuiles} tuiles, {imp.res.taille_mo} Mo dans la base, résolution {imp.res.resolution_m} m
          (projection d'origine {imp.res.crs}), altitudes {Math.round(imp.res.valeurs?.min ?? 0)} à {Math.round(imp.res.valeurs?.max ?? 0)}
          {imp.res.couverture_wilaya != null ? ` ; couvre ${imp.res.couverture_wilaya} % de la wilaya ${imp.res.wilaya_code}` : ''}.
          {' '}Les facteurs de relief de la wilaya sont à mettre à jour (« Recalculer ma wilaya »).</div>}
        {imp.phase === 'erreur' && <div><b>Import refusé ou interrompu</b>{(imp.err as any)?.status ? ` (code ${(imp.err as any).status})` : ''} : {String((imp.err as Error)?.message ?? imp.err).replace(/\.+$/, '')}.
          <div className="mt-1 text-xs">Rien n'a été enregistré.</div></div>}
      </div>}
      {dems.length > 0 && (
        <table className="mt-3 w-full text-sm"><tbody>
          {dems.map((d) => (
            <tr key={d.id} className="border-b last:border-0"><td className="py-1">{d.nom}</td>
              <td className="text-xs">{({ mnt: 'MNT', pente: `pente (${d.unite === 'pourcent' ? '%' : '°'})`, exposition: 'exposition' } as any)[d.kind] ?? d.kind}</td>
              <td className="text-xs">{d.wilaya_code ? `${d.wilaya_code} – ${d.wilaya}` : 'national'}</td>
              <td className="text-xs">{d.crs_origine ?? d.crs} · {d.resolution_m ? `${Number(d.resolution_m).toFixed(0)} m` : ''}</td>
              <td className="text-xs">{d.stockage === 'base' ? `en base, ${d.taille_mo} Mo` : <span className="text-amber-700" title="Importé avant la v0.18 : fichier sur le disque du serveur, perdu au redémarrage sur Render. Le réimporter.">fichier (à réimporter)</span>}</td>
              <td className="text-xs">{d.source}</td>
              <td className="text-xs">{fmtDate(d.created_at)}</td><td>{(national || d.wilaya_code === user?.wilayaCode) &&
                <Button size="sm" variant="ghost" onClick={() => go(() => api(`/referentiels/mnt/${d.id}`, { method: 'DELETE' }))}>Supprimer</Button>}</td></tr>
          ))}
        </tbody></table>
      )}
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <Field label="Hauteur d'observation (m)" hint="œil + tour"><input type="number" className={cx(inputCls, 'w-28')} value={obsH} min={0} max={100} onChange={(e) => setObsH(Number(e.target.value))} /></Field>
        <Field label="Hauteur de cible (m)" hint="0 = sol ; 30 = base de fumée"><input type="number" className={cx(inputCls, 'w-28')} value={target} min={0} max={500} onChange={(e) => setTarget(Number(e.target.value))} /></Field>
        <Button size="sm" disabled={busy || !dems.some((d) => d.kind === 'mnt')} onClick={() => go(() => api('/referentiels/vigies/champ-de-vision', { method: 'POST', body: { observer_height_m: obsH, target_height_m: target } }))}>
          {busy ? 'Calcul…' : 'Calculer les champs de vision'}</Button>
      </div>
      {rep?.resultats && (
        <div className="mt-2 text-sm">
          {rep.resultats.map((r: any, i: number) => <div key={i}>{r.ok ? '✓' : '✗'} {r.vigie} : {r.ok ? `${r.surface_visible_km2} km² visibles (${Math.round(r.part_visible * 100)} % du disque)` : r.erreur}</div>)}
          {rep.sans_mnt?.length > 0 && <div className="text-xs text-amber-700">{rep.sans_mnt.length} poste(s) hors MNT (cercle théorique conservé) : {rep.sans_mnt.slice(0, 10).join(', ')}{rep.sans_mnt.length > 10 ? '…' : ''}</div>}
        </div>
      )}
    </Card>
  );
}
