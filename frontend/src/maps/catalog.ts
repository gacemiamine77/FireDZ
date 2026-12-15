/**
 * Catalogue des couches cartographiques. `available: false` = couche prévue mais dont le module
 * n'est pas encore développé : elle est affichée désactivée, jamais simulée.
 */
import type { FeatureLike } from 'ol/Feature';
import { Circle as CircleStyle, Fill, RegularShape, Stroke, Style, Text } from 'ol/style';
import { LineString, Point, Polygon } from 'ol/geom';
import { circular } from 'ol/geom/Polygon';
import { fromLonLat, toLonLat } from 'ol/proj';
import { destinationPoint, haversineM } from '@fdz/shared';

export interface LayerDef {
  id: string;
  raster?: 'danger' | 'susceptibilite' | 'risque' | 'danger_prevu_1' | 'danger_prevu_2' | 'danger_prevu_3' | 'eclosion_0' | 'eclosion_1' | 'eclosion_3';
  label: string;
  group: string;
  apiLayer?: string;
  available: boolean;
  note?: string;
  defaultVisible?: boolean;
  timeFiltered?: boolean;
  style?: (f: FeatureLike, resolution: number) => Style | Style[];
  legend?: { color: string; label: string; shape?: 'circle' | 'square' | 'line' | 'fill' | 'triangle' | 'diamond' }[];
  zIndex?: number;
}

const fill = (c: string) => new Fill({ color: c });
const stroke = (c: string, w = 1.5, dash?: number[]) => new Stroke({ color: c, width: w, lineDash: dash });
const demoStroke = (f: FeatureLike) => (f.get('is_demo') ? stroke('#7e22ce', 1.5, [3, 2]) : stroke('#ffffff', 1.5));

const cache = new Map<string, Style>();
function cached(key: string, make: () => Style) {
  let s = cache.get(key);
  if (!s) { s = make(); cache.set(key, s); }
  return s;
}

export const UNIT_STATUS_COLORS: Record<string, string> = { disponible: '#15803d', prepositionne: '#1d4ed8', engage: '#dc2626', indisponible: '#9ca3af' };
export const UNIT_LETTER: Record<string, string> = { ccf: 'C', colonne_mobile: 'M', premiere_intervention: 'E', patrouille: 'P', helicoptere: 'H', avion_bombardier: 'A', engin: 'T' };
const statusColor = (s: string) => (['operationnel', 'disponible'].includes(s) ? null : s === 'en_mission' ? '#7c3aed' : '#9ca3af');
const LEVEL: Record<string, string> = { basse: '#6b7280', moyenne: '#d97706', haute: '#ea580c', critique: '#dc2626' };

function wedge(f: FeatureLike) {
  const g = f.getGeometry() as Point;
  const [lon, lat] = toLonLat(g.getCoordinates());
  const az = Number(f.get('azimuth_deg')), fov = Number(f.get('fov_deg')), r = Number(f.get('range_km')) * 1000;
  const pts = [fromLonLat([lon, lat])];
  for (let a = az - fov / 2; a <= az + fov / 2 + 0.01; a += fov / 12) {
    const p = destinationPoint({ lon, lat }, a, r);
    pts.push(fromLonLat([p.lon, p.lat]));
  }
  pts.push(pts[0]);
  return new Polygon([pts]);
}

function uncertaintyCircle(f: FeatureLike) {
  const g = f.getGeometry() as Point;
  const ll = toLonLat(g.getCoordinates());
  return circular(ll, Math.max(50, Number(f.get('uncertainty_m') ?? 0)), 48).transform('EPSG:4326', 'EPSG:3857');
}

/** Signalement citoyen avec direction : ligne de visée observateur → feu, pointe de flèche, position estimée ± incertitude. */
const REP_LINE = '#be185d';
function sightLine(f: FeatureLike) {
  const end = f.get('line_end') as [number, number] | null;
  if (!end) return undefined;
  const a = (f.getGeometry() as Point).getCoordinates();
  const target = (f.get('est') as [number, number] | null) ?? end;
  return new LineString([a, fromLonLat(target)]);
}
function sightBeyond(f: FeatureLike) { // prolongement en pointillés jusqu'à la distance maximale (ou 15 km si inconnue)
  const end = f.get('line_end') as [number, number] | null, est = f.get('est') as [number, number] | null;
  if (!end || !est) return undefined;
  return new LineString([fromLonLat(est), fromLonLat(end)]);
}
function arrowHead(f: FeatureLike) { // pointe de flèche placée sur la ligne de visée (75 % vers la position estimée, sinon à 3 km)
  const end = f.get('line_end') as [number, number] | null;
  if (!end) return undefined;
  const [lon, lat] = toLonLat((f.getGeometry() as Point).getCoordinates());
  const est = f.get('est') as [number, number] | null;
  const d = est ? 0.75 * haversineM({ lon, lat }, { lon: est[0], lat: est[1] }) : Math.min(3000, haversineM({ lon, lat }, { lon: end[0], lat: end[1] }));
  const p = destinationPoint({ lon, lat }, Number(f.get('bearing_deg')), Math.max(100, d));
  return new Point(fromLonLat([p.lon, p.lat]));
}
function estPoint(f: FeatureLike) { const e = f.get('est'); return e ? new Point(fromLonLat(e)) : undefined; }
function estCircle(f: FeatureLike) {
  const e = f.get('est');
  return e ? circular(e, Math.max(50, Number(f.get('est_unc') ?? 0)), 48).transform('EPSG:4326', 'EPSG:3857') : undefined;
}
function reportStyle(f: FeatureLike): Style[] {
  const star = cached('rep', () => new Style({ image: new RegularShape({ points: 5, radius: 7, radius2: 3, fill: fill('#facc15'), stroke: stroke('#713f12', 1) }), zIndex: 3 }));
  if (f.get('bearing_deg') === null || f.get('bearing_deg') === undefined) return [star];
  const rot = (Number(f.get('bearing_deg')) * Math.PI) / 180;
  const known = !!f.get('est');
  const out = [
    new Style({ geometry: sightLine, stroke: stroke(REP_LINE, 2.5, known ? undefined : [8, 6]) }),
    new Style({ geometry: arrowHead, image: new RegularShape({ points: 3, radius: 8, rotation: rot, rotateWithView: true, fill: fill(REP_LINE), stroke: stroke('#fff', 1) }) }),
  ];
  if (known) out.push(
    new Style({ geometry: sightBeyond, stroke: stroke(REP_LINE, 1, [2, 5]) }),
    new Style({ geometry: estCircle, fill: fill('rgba(220,38,38,0.08)'), stroke: stroke('#dc2626', 1, [4, 3]) }),
    new Style({ geometry: estPoint, image: new RegularShape({ points: 4, radius: 7, angle: Math.PI / 4, fill: fill('rgba(255,255,255,0.9)'), stroke: stroke('#dc2626', 2.5) }), zIndex: 2 }),
  );
  out.push(star);
  return out;
}

export const SAT_COLORS = { MTG_FIR: '#ea580c', MTG_FRP: '#7c3aed', VIIRS: '#dc2626', MODIS: '#0891b2', AUTRE: '#6b7280' } as const; // palette validée (séparation daltonisme, contraste)
export function satFamily(source: string, sensor?: string): keyof typeof SAT_COLORS {
  if (source === 'EUMETSAT_MTG_FIR') return 'MTG_FIR';
  if (source === 'LSASAF_MTG_FRP') return 'MTG_FRP';
  const s = `${source} ${sensor ?? ''}`.toUpperCase();
  if (s.includes('VIIRS')) return 'VIIRS';
  if (s.includes('MODIS')) return 'MODIS';
  if (s.includes('FCI') || s.includes('MTG')) return 'MTG_FIR';
  return 'AUTRE';
}

export const LAYERS: LayerDef[] = [
  { id: 'wilayas', apiLayer: 'wilayas', label: 'Wilayas', group: 'Référentiels', available: true, defaultVisible: true, zIndex: 1,
    note: 'Limites OpenStreetMap (non officielles) pour 40 wilayas ; point du chef-lieu pour les 18 wilayas issues du redécoupage ou concernées',
    style: (f, res) => f.getGeometry()?.getType() === 'Point'
      ? new Style({ image: new CircleStyle({ radius: 2.5, fill: fill('#4b5563') }), text: res < 1200 ? new Text({ text: f.get('nom'), offsetY: -10, font: '11px sans-serif', fill: fill('#374151'), stroke: stroke('#fff', 3) }) : undefined })
      : cached('wpoly', () => new Style({ stroke: stroke('#6b7280', 1) })),
    legend: [{ color: '#4b5563', label: 'Chef-lieu (approx.)', shape: 'circle' }] },
  { id: 'communes', apiLayer: 'communes', label: 'Communes (1 540)', group: 'Référentiels', available: true, note: 'Limites OpenStreetMap via geoBoundaries (non officielles) ; remplaçables par les limites INCT', zIndex: 1,
    style: (f, res) => new Style({ stroke: stroke('#6b7280', 0.8), fill: fill('rgba(0,0,0,0)'),
      text: res < 120 ? new Text({ text: f.get('nom'), font: '10px sans-serif', fill: fill('#4b5563'), stroke: stroke('#fff', 3), overflow: false }) : undefined }),
    legend: [{ color: '#6b7280', label: 'Limite communale', shape: 'line' }] },
  { id: 'forests', apiLayer: 'forests', label: 'Massifs forestiers', group: 'Référentiels', available: true, defaultVisible: true, zIndex: 2,
    note: 'Contours de démonstration tant que les données DGF ne sont pas importées (Administration › Référentiels)',
    style: (f, res) => new Style({ fill: fill('rgba(34,120,70,0.28)'), stroke: stroke(f.get('is_demo') ? '#15803d' : '#14532d', 1.2, f.get('is_demo') ? [6, 3] : undefined),
      text: res < 300 ? new Text({ text: f.get('nom'), font: '600 11px sans-serif', fill: fill('#14532d'), stroke: stroke('#fff', 3) }) : undefined }),
    legend: [{ color: 'rgba(34,120,70,0.5)', label: 'Massif (contour démo pointillé)', shape: 'fill' }] },
  { id: 'landcover', label: 'Occupation du sol', group: 'Référentiels', available: false, note: 'Import raster prévu (GeoServer)' },
  { id: 'fuels', label: 'Modèles de combustibles', group: 'Référentiels', available: false, note: 'Étape 6 (Scott & Burgan)' },
  { id: 'sensitive', apiLayer: 'sensitive', label: 'Infrastructures et enjeux exposés', group: 'Référentiels', available: true, zIndex: 5,
    note: 'Points de démonstration tant que les enjeux réels ne sont pas importés (Administration › Référentiels)',
    style: () => cached('sens', () => new Style({ image: new RegularShape({ points: 4, radius: 5, angle: Math.PI / 4, fill: fill('#111827'), stroke: stroke('#fff', 1) }) })),
    legend: [{ color: '#111827', label: 'Enjeu (habitat, école…)', shape: 'square' }] },
  { id: 'safety_zones', apiLayer: 'safety_zones', label: 'Zones de mise en sécurité (évacuation, confinement)', group: 'Population', available: true, defaultVisible: true, zIndex: 18,
    style: (f) => { const c = ({ evacuer: '#dc2626', se_confiner: '#7c2d12', se_preparer: '#d97706', fin_alerte: '#15803d' } as Record<string, string>)[f.get('instruction')] ?? '#d97706';
      const pend = f.get('status') === 'attente_validation';
      return new Style({ fill: fill(`${c}${pend ? '14' : '30'}`), stroke: stroke(c, 2.5, pend ? [6, 4] : undefined), text: new Text({ text: f.get('reference'), font: 'bold 11px sans-serif', fill: fill(c), stroke: stroke('#fff', 3) }) }); },
    legend: [{ color: 'rgba(220,38,38,0.4)', label: 'Évacuation (pointillé : à valider)', shape: 'fill' }, { color: 'rgba(124,45,18,0.4)', label: 'Confinement', shape: 'fill' }, { color: 'rgba(217,119,6,0.4)', label: 'Se préparer', shape: 'fill' }] },
  { id: 'safety_routes', apiLayer: 'safety_routes', label: 'Itinéraires d\'évacuation désignés', group: 'Population', available: true, defaultVisible: true, zIndex: 19,
    style: (f) => new Style({ stroke: stroke('#1d4ed8', 4), text: new Text({ text: f.get('nom'), placement: 'line', font: 'bold 11px sans-serif', fill: fill('#1e3a8a'), stroke: stroke('#fff', 3) }) }),
    legend: [{ color: '#1d4ed8', label: 'Itinéraire désigné par les autorités', shape: 'line' }] },
  { id: 'assembly_points', apiLayer: 'assembly_points', label: 'Points de rassemblement / centres d\'accueil', group: 'Population', available: true, zIndex: 19,
    style: (f) => cached(`ap:${f.get('actif')}`, () => new Style({ image: new RegularShape({ points: 4, radius: 7, angle: Math.PI / 4, fill: fill(f.get('actif') ? '#15803d' : '#9ca3af'), stroke: stroke('#fff', 2) }) })),
    legend: [{ color: '#15803d', label: 'Point de rassemblement', shape: 'square' }] },
  { id: 'water', apiLayer: 'water', label: 'Points d\'eau', group: 'Référentiels', available: true, zIndex: 5,
    style: () => cached('water', () => new Style({ image: new CircleStyle({ radius: 4, fill: fill('#0284c7'), stroke: stroke('#fff', 1) }) })) },
  { id: 'restricted', apiLayer: 'restricted', label: 'Espace aérien réglementé', group: 'Référentiels', available: true, zIndex: 2,
    style: () => cached('restr', () => new Style({ fill: fill('rgba(190,24,93,0.08)'), stroke: stroke('#be185d', 1.5, [8, 4]) })) },

  { id: 'stations', apiLayer: 'stations', label: 'Stations météo (fixes, locales, mobiles)', group: 'Surveillance', available: true, defaultVisible: true, zIndex: 10,
    style: (f) => { const c = statusColor(f.get('status')) ?? (f.get('type') === 'mobile' ? '#0891b2' : '#1d4ed8');
      return new Style({ image: new RegularShape({ points: 4, radius: 6, angle: Math.PI / 4, fill: fill(c), stroke: demoStroke(f) }) }); },
    legend: [{ color: '#1d4ed8', label: 'Station fixe/locale', shape: 'square' }, { color: '#0891b2', label: 'Station mobile', shape: 'square' }, { color: '#9ca3af', label: 'Hors ligne / maintenance', shape: 'square' }] },
  { id: 'lookout_coverage', apiLayer: 'lookout_coverage', label: 'Visibilité théorique des vigies', group: 'Surveillance', available: true, zIndex: 3,
    note: 'Champ de vision calculé sur MNT lorsqu\'un MNT est importé (Administration) ; sinon cercle théorique',
    style: (f) => cached(`cov:${!!f.get('calcule')}`, () => f.get('calcule')
      ? new Style({ fill: fill('rgba(180,83,9,0.18)'), stroke: stroke('rgba(146,64,14,0.9)', 1) })
      : new Style({ fill: fill('rgba(180,83,9,0.05)'), stroke: stroke('rgba(180,83,9,0.6)', 1, [4, 4]) })),
    legend: [{ color: 'rgba(180,83,9,0.45)', label: 'Zone visible calculée (relief)', shape: 'fill' }, { color: 'rgba(180,83,9,0.15)', label: 'Cercle théorique (pas de MNT)', shape: 'fill' }] },
  { id: 'lookouts', apiLayer: 'lookouts', label: 'Postes de vigie', group: 'Surveillance', available: true, defaultVisible: true, zIndex: 11,
    style: (f) => new Style({ image: new RegularShape({ points: 3, radius: 8, fill: fill(statusColor(f.get('status')) ?? '#b45309'), stroke: demoStroke(f) }) }),
    legend: [{ color: '#b45309', label: 'Poste de vigie', shape: 'triangle' }] },
  { id: 'cameras', apiLayer: 'cameras', label: 'Caméras (champ de vision)', group: 'Surveillance', available: true, defaultVisible: true, zIndex: 9,
    style: (f) => [
      new Style({ geometry: wedge, fill: fill('rgba(124,58,237,0.07)'), stroke: stroke('rgba(124,58,237,0.5)', 1) }),
      new Style({ image: new CircleStyle({ radius: 5, fill: fill(statusColor(f.get('status')) ?? '#7c3aed'), stroke: demoStroke(f) }) }),
    ],
    legend: [{ color: '#7c3aed', label: 'Caméra thermique / bispectrale', shape: 'circle' }] },
  { id: 'drones', apiLayer: 'drones', label: 'Drones', group: 'Surveillance', available: true, defaultVisible: true, zIndex: 12,
    style: (f) => new Style({ image: new RegularShape({ points: 4, radius: 8, fill: fill(statusColor(f.get('status')) ?? '#0e7490'), stroke: demoStroke(f) }),
      text: new Text({ text: '✈', font: '10px sans-serif', fill: fill('#fff') }) }),
    legend: [{ color: '#0e7490', label: 'Drone disponible', shape: 'diamond' }, { color: '#7c3aed', label: 'Drone en mission', shape: 'diamond' }] },

  { id: 'units', apiLayer: 'units', label: 'Moyens de lutte', group: 'Moyens de lutte', available: true, defaultVisible: false, zIndex: 13,
    note: 'Position actuelle : base, prépositionnement validé, ou position déclarée sur un incendie',
    style: (f) => cached(`u:${f.get('type')}:${f.get('statut')}:${!!f.get('is_demo')}`, () => new Style({
      image: new RegularShape({ points: 4, radius: 9, angle: Math.PI / 4, fill: fill(UNIT_STATUS_COLORS[f.get('statut')] ?? '#6b7280'), stroke: demoStroke(f) }),
      text: new Text({ text: UNIT_LETTER[f.get('type')] ?? '?', font: 'bold 10px sans-serif', fill: fill('#fff') }) })),
    legend: [{ color: UNIT_STATUS_COLORS.disponible, label: 'Disponible (à sa base)', shape: 'square' }, { color: UNIT_STATUS_COLORS.prepositionne, label: 'Prépositionné (plan validé)', shape: 'square' },
      { color: UNIT_STATUS_COLORS.engage, label: 'Engagé sur un incendie', shape: 'square' }, { color: UNIT_STATUS_COLORS.indisponible, label: 'Indisponible', shape: 'square' }] },
  { id: 'deployment_zones', apiLayer: 'deployment_zones', label: 'Plan de prépositionnement en vigueur (zones couvertes)', group: 'Moyens de lutte', available: true, defaultVisible: false, zIndex: 4,
    note: 'Cercles : zone atteignable dans le délai cible (vol d\'oiseau × détour). Pointillés : patrouille préventive proposée',
    style: (f) => f.get('role') === 'verification'
      ? cached('dz:v', () => new Style({ stroke: stroke('#0e7490', 1.5, [6, 4]), fill: fill('rgba(14,116,144,0.06)') }))
      : cached('dz:l', () => new Style({ stroke: stroke('#1d4ed8', 1.2), fill: fill('rgba(29,78,216,0.07)') })),
    legend: [{ color: '#1d4ed8', label: 'Zone couverte dans le délai cible', shape: 'fill' }, { color: '#0e7490', label: 'Zone de patrouille proposée', shape: 'line' }] },

  { id: 'detections', apiLayer: 'detections', label: 'Détections thermiques satellitaires (MTG, VIIRS, MODIS)', group: 'Détection', available: true, defaultVisible: true, timeFiltered: true, zIndex: 20,
    style: (f) => {
      const src = String(f.get('source') ?? '');
      const c = SAT_COLORS[satFamily(src, f.get('sensor'))];
      const alerted = !!f.get('alert_id');
      const geo = satFamily(src, f.get('sensor')).startsWith('MTG');
      return cached(`det:${c}:${alerted}:${geo}`, () => new Style({ image: new RegularShape({
        points: 4, radius: geo ? 7 : 5, angle: geo ? 0 : Math.PI / 4,
        fill: fill(alerted ? c : `${c}55`), stroke: stroke(alerted ? '#111827' : c, alerted ? 1.5 : 1) }) }));
    },
    legend: [
      { color: SAT_COLORS.MTG_FIR, label: 'MTG-FCI FIR (EUMETSAT, géostationnaire, 10 min)', shape: 'square' },
      { color: SAT_COLORS.MTG_FRP, label: 'MTG FRP-Pixel (LSA SAF, démonstration)', shape: 'square' },
      { color: SAT_COLORS.VIIRS, label: 'VIIRS 375 m (FIRMS)', shape: 'square' },
      { color: SAT_COLORS.MODIS, label: 'MODIS 1 km (FIRMS)', shape: 'square' },
      { color: '#e5e7eb', label: 'Plein = alerte ; pâle = filtrée (hors forêt, confiance faible…)', shape: 'square' },
    ] },
  { id: 'detection_footprints', apiLayer: 'detection_footprints', label: 'Emprise des pixels MTG (6 dernières heures)', group: 'Détection', available: true, defaultVisible: false, timeFiltered: true, zIndex: 19,
    style: (f) => cached(`fp:${f.get('decision') === 'alerte'}`, () => new Style({ fill: fill(f.get('decision') === 'alerte' ? 'rgba(249,115,22,0.18)' : 'rgba(156,163,175,0.12)'), stroke: stroke('#ea580c', 1, [3, 3]) })),
    legend: [{ color: 'rgba(249,115,22,0.5)', label: 'Pixels MTG regroupés (emprise approximative)', shape: 'fill' }] },
  { id: 'reports', apiLayer: 'reports', label: 'Signalements publics', group: 'Détection', available: true, defaultVisible: true, timeFiltered: true, zIndex: 21,
    note: 'Étoile = position de l\'OBSERVATEUR. Flèche = direction indiquée (boussole) ; losange rouge = position ESTIMÉE du feu (± cercle), à confirmer',
    style: reportStyle,
    legend: [{ color: '#facc15', label: 'Signalement citoyen (observateur)', shape: 'circle' }, { color: REP_LINE, label: 'Direction visée (pointillés : distance inconnue)', shape: 'line' },
      { color: '#dc2626', label: 'Position estimée du feu ± incertitude', shape: 'diamond' }] },
  { id: 'alerts', apiLayer: 'alerts', label: 'Alertes', group: 'Détection', available: true, defaultVisible: true, timeFiltered: true, zIndex: 30,
    style: (f) => {
      const c = LEVEL[f.get('priority_level')] ?? '#6b7280';
      const closed = ['cloturee', 'faux_signalement', 'non_confirmee'].includes(f.get('status'));
      return [
        new Style({ geometry: uncertaintyCircle, fill: fill(closed ? 'rgba(0,0,0,0.03)' : `${c}22`), stroke: stroke(c, 1, [4, 3]) }),
        new Style({ image: new CircleStyle({ radius: 9, fill: fill(closed ? '#d1d5db' : c), stroke: stroke('#fff', 2) }),
          text: new Text({ text: String(Math.round(f.get('priority_score') ?? 0)), font: 'bold 9px sans-serif', fill: fill('#fff') }) }),
      ];
    },
    legend: Object.entries(LEVEL).map(([k, v]) => ({ color: v, label: `Priorité ${k}`, shape: 'circle' as const })) },
  { id: 'ignitions', apiLayer: 'ignitions', label: 'Points d\'éclosion', group: 'Incendies', available: true, defaultVisible: true, zIndex: 25,
    style: (f) => new Style({ image: new RegularShape({ points: 3, radius: f.get('is_historical') ? 5 : 9, fill: fill(f.get('is_historical') ? '#78716c' : '#b91c1c'), stroke: stroke('#fff', 1.5) }) }),
    legend: [{ color: '#b91c1c', label: 'Éclosion (incendie en cours)', shape: 'triangle' }, { color: '#78716c', label: 'Éclosion (historique)', shape: 'triangle' }] },
  { id: 'perimeters', apiLayer: 'perimeters', label: 'Périmètres OBSERVÉS', group: 'Incendies', available: true, defaultVisible: true, zIndex: 6,
    style: (f) => f.get('is_final')
      ? new Style({ fill: fill('rgba(87,83,78,0.30)'), stroke: stroke('#44403c', 1) })
      : new Style({ fill: fill('rgba(234,88,12,0.25)'), stroke: stroke('#c2410c', 2) }),
    legend: [{ color: 'rgba(234,88,12,0.6)', label: 'Périmètre observé (en cours)', shape: 'fill' }, { color: 'rgba(87,83,78,0.6)', label: 'Surface brûlée finale', shape: 'fill' }] },
  { id: 'simulated', apiLayer: 'simulated', label: 'Périmètres SIMULÉS (dernière simulation par feu actif)', group: 'Incendies', available: true, defaultVisible: true, zIndex: 7,
    note: 'Prévisions : ne représentent pas des surfaces brûlées',
    style: (f) => f.get('kind') === 'enveloppe'
      ? new Style({ stroke: stroke('#7c3aed', 1, [2, 4]), fill: fill('rgba(124,58,237,0.04)') })
      : new Style({ stroke: stroke('#7c3aed', 2, [8, 4]), fill: fill('rgba(124,58,237,0.10)'),
          text: new Text({ text: `+${f.get('horizon_min')} min`, font: '10px sans-serif', fill: fill('#5b21b6'), stroke: stroke('#fff', 3), overflow: true }) }),
    legend: [{ color: '#7c3aed', label: 'Périmètre prévu (simulé)', shape: 'line' }, { color: 'rgba(124,58,237,0.4)', label: 'Zone potentiellement atteignable (ensemble)', shape: 'fill' }] },
  { id: 'tracks', apiLayer: 'tracks', label: 'Trajectoires de drones (télémétrie et journaux de vol)', group: 'Incendies', available: true, timeFiltered: true, zIndex: 16,
    style: (f) => new Style({ stroke: stroke(f.get('simule') ? '#a21caf' : f.get('temps_reel') ? '#0e7490' : '#64748b', f.get('temps_reel') ? 3 : 2, f.get('simule') ? [8, 4] : undefined),
      text: new Text({ text: `${f.get('drone') ?? ''}${f.get('simule') ? ' (SIMULÉ)' : ''}`, placement: 'line', font: '11px sans-serif', fill: fill('#0f172a'), stroke: stroke('#fff', 3) }) }),
    legend: [{ color: '#0e7490', label: 'Télémétrie en temps réel', shape: 'line' }, { color: '#64748b', label: 'Journal de vol importé', shape: 'line' }, { color: '#a21caf', label: 'Simulateur (fictif)', shape: 'line' }] },
  { id: 'missions', apiLayer: 'missions', label: 'Missions de vérification actives', group: 'Incendies', available: true, defaultVisible: true, zIndex: 15,
    style: () => cached('mis', () => new Style({ stroke: stroke('#7c3aed', 2, [6, 4]), fill: fill('rgba(124,58,237,0.08)') })) },

  { id: 'danger', raster: 'danger', label: 'Danger météorologique (FWI)', group: 'Cartes d\'aide à la décision', available: true, note: 'Dernière carte produite ; seuils EFFIS non calibrés' },
  { id: 'danger_j1', raster: 'danger_prevu_1', label: 'Danger PRÉVU demain (FWI J+1)', group: 'Cartes d\'aide à la décision', available: true, note: 'Prévision : codes observés du jour puis météo prévue ; la carte observée fait foi' },
  { id: 'danger_j2', raster: 'danger_prevu_2', label: 'Danger PRÉVU à J+2 (FWI)', group: 'Cartes d\'aide à la décision', available: true, note: 'Prévision à 2 jours' },
  { id: 'danger_j3', raster: 'danger_prevu_3', label: 'Danger PRÉVU à J+3 (FWI)', group: 'Cartes d\'aide à la décision', available: true, note: 'Prévision à 3 jours : incertitude plus forte' },
  { id: 'eclosion_j0', raster: 'eclosion_0', label: 'Probabilité d\'éclosion du jour', group: 'Cartes d\'aide à la décision', available: true, note: 'Modèle journalier calibré ; classes = rapport à la moyenne de saison' },
  { id: 'eclosion_j1', raster: 'eclosion_1', label: 'Probabilité d\'éclosion PRÉVUE demain (J+1)', group: 'Cartes d\'aide à la décision', available: true, note: 'Facteurs météo prévus' },
  { id: 'eclosion_j3', raster: 'eclosion_3', label: 'Probabilité d\'éclosion PRÉVUE à J+3', group: 'Cartes d\'aide à la décision', available: true, note: 'Incertitude plus forte' },
  { id: 'susceptibility', raster: 'susceptibilite', label: 'Susceptibilité (apprentissage automatique)', group: 'Cartes d\'aide à la décision', available: true, note: 'Classes relatives (quantiles), non probabilistes' },
  { id: 'risk', raster: 'risque', label: 'Risque d\'incendie', group: 'Cartes d\'aide à la décision', available: true, note: 'Indice relatif susceptibilité × danger × exposition' },
];

export const POPUP_LABELS: Record<string, string> = {
  code: 'Code', nom: 'Nom', status: 'Statut', type: 'Type', organisme: 'Organisme', priority_score: 'Score', priority_level: 'Priorité',
  observation_count: 'Observations', last_observed_at: 'Dernière observation', observed_at: 'Observé le', sensor: 'Capteur', confidence: 'Confiance',
  frp_mw: 'FRP (MW)', area_ha: 'Surface (ha)', source: 'Source', fire_code: 'Incendie', battery_pct: 'Batterie (%)', camera_type: 'Type caméra',
  range_km: 'Portée (km)', visibility_radius_km: 'Visibilité (km)', essence: 'Essence', trust_score: 'Confiance', reference: 'Référence',
  categorie: 'Catégorie', uncertainty_m: 'Incertitude (m)', valeur: 'Valeur', classe: 'Classe', unite: 'Unité', date_validite: 'Validité',
  declare: 'Déclaré', photo: 'Photo', direction: 'Direction du feu', distance_estimee: 'Distance estimée', position_feu: 'Position estimée du feu',
  statut: 'Statut', base: 'Base', incendie: 'Incendie', effectif: 'Effectif', capacite_eau_l: 'Eau (L)', plan: 'Plan', moyen: 'Moyen', libelle: 'Libellé', rayon_km: 'Rayon (km)', role: 'Rôle', action: 'Action',
  methode: 'Méthode de classes', model: 'Modèle', horizon_min: 'Horizon (min)', kind: 'Nature', probability: 'Fréquence d\'atteinte', valid_at: 'Prévu pour', first_detected_at: 'Détecté le', is_demo: 'Démo', motif: 'Motif', modele: 'Modèle',
};
