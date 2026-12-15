/**
 * Proposition de prépositionnement des moyens (lutte et vérification) par couverture maximale gloutonne.
 *
 * Lutte : chaque moyen terrestre disponible peut être déplacé (au plus « deplacement_max_km » de sa base) vers le
 *   centre d'une cellule prioritaire. À chaque étape, on retient le couple (moyen, position) qui couvre le plus de
 *   « poids » (indice de priorisation) non encore couvert dans le délai cible. Les moyens aériens restent à leur
 *   base : leur couverture est comptée d'emblée.
 * Vérification : zones de patrouille préventive pour les drones disponibles et les patrouilles au sol, sur les
 *   cellules prioritaires NON surveillées (ni vigie ni caméra). Aucun vol n'est déclenché : ce sont des propositions.
 *
 * Le résultat est enregistré comme PROPOSITION ; il ne modifie la position des moyens qu'après validation.
 */
import { NATIONAL_GRID, cellAt, destinationPoint, haversineM } from '@fdz/shared';
import { one, query, tx } from '../database/pool';
import { AERIAL, FIGHTING, dstr, UNIT_TYPE_LABELS, availableUnits, priorityCells, reachKm, summarize, type PreventionSettings, type PriorityCell } from './analysis';

interface Resource { kind: 'unite' | 'drone'; id: string; code: string; label: string; type: string; speed: number; lon: number; lat: number; baseLon: number; baseLat: number; reach: number; maxMove: number; is_demo: boolean }

/** Index spatial des cellules par position de grille, pour trouver vite les cellules à moins de r km. */
function makeIndex(cells: PriorityCell[]) {
  const g = NATIONAL_GRID;
  const map = new Map<string, number[]>();
  cells.forEach((c, k) => {
    const rc = cellAt(g, c.lon, c.lat);
    if (!rc) return;
    const key = `${rc.row}:${rc.col}`;
    map.set(key, [...(map.get(key) ?? []), k]);
  });
  return (lon: number, lat: number, rKm: number): number[] => {
    const rc = cellAt(g, lon, lat);
    if (!rc || rKm <= 0) return [];
    const kr = Math.ceil(rKm / (g.step * 111)) + 1, kc = Math.ceil(rKm / (g.step * 111 * Math.cos((lat * Math.PI) / 180))) + 1;
    const out: number[] = [];
    for (let r = rc.row - kr; r <= rc.row + kr; r++)
      for (let c = rc.col - kc; c <= rc.col + kc; c++)
        for (const k of map.get(`${r}:${c}`) ?? []) if (haversineM({ lon, lat }, cells[k]) / 1000 <= rKm) out.push(k);
    return out;
  };
}

/**
 * Couverture gloutonne. Pour chaque ressource, les positions possibles (sa base + centres de cellules à moins de
 * maxMove de sa base) et les cellules couvertes depuis chacune sont précalculées une fois.
 */
function greedy(cells: PriorityCell[], weight: (c: PriorityCell) => number, resources: Resource[], covered: Set<number>, near: ReturnType<typeof makeIndex>) {
  type Opt = { lon: number; lat: number; ks: number[]; moved: boolean };
  const options = new Map<Resource, Opt[]>();
  for (const r of resources) {
    const opts: Opt[] = [{ lon: r.baseLon, lat: r.baseLat, ks: near(r.baseLon, r.baseLat, r.reach), moved: false }];
    if (r.maxMove > 0)
      for (const k of near(r.baseLon, r.baseLat, r.maxMove)) {
        if (weight(cells[k]) <= 0) continue;
        opts.push({ lon: cells[k].lon, lat: cells[k].lat, ks: near(cells[k].lon, cells[k].lat, r.reach), moved: true });
      }
    options.set(r, opts);
  }
  const gainOf = (ks: number[]) => ks.reduce((a, k) => (covered.has(k) ? a : a + weight(cells[k])), 0);
  const out: { r: Resource; lon: number; lat: number; cells: number[]; gain: number; moved: boolean }[] = [];
  const remaining = [...resources];
  while (remaining.length) {
    let best: { i: number; o: Opt; gain: number } | null = null;
    remaining.forEach((r, i) => {
      const opts = options.get(r)!;
      const baseGain = gainOf(opts[0].ks);
      let pick = { o: opts[0], gain: baseGain };
      // un déplacement n'est retenu que s'il couvre au moins 10 % de plus que de rester à la base
      for (const o of opts.slice(1)) { const g = gainOf(o.ks); if (g > pick.gain && g > baseGain * 1.1) pick = { o, gain: g }; }
      if (!best || pick.gain > best.gain + 1e-9) best = { i, ...pick };
    });
    const b = best as { i: number; o: Opt; gain: number } | null;
    if (!b || b.gain <= 0) break;
    const r = remaining.splice(b.i, 1)[0];
    const newK = b.o.ks.filter((k) => !covered.has(k));
    newK.forEach((k) => covered.add(k));
    out.push({ r, lon: b.o.lon, lat: b.o.lat, cells: newK, gain: b.gain, moved: b.o.moved });
  }
  for (const r of remaining) out.push({ r, lon: r.baseLon, lat: r.baseLat, cells: [], gain: 0, moved: false });
  return out;
}

function circle(lon: number, lat: number, rKm: number, n = 32) {
  const pts: [number, number][] = [];
  for (let i = 0; i <= n; i++) { const p = destinationPoint({ lon, lat }, (360 * i) / n, rKm * 1000); pts.push([p.lon, p.lat]); }
  pts[n] = pts[0];
  return { type: 'Polygon', coordinates: [pts] };
}

export interface ProposalInput { kind?: 'auto' | 'risque' | 'danger'; minClass?: number; foretSeulement?: boolean; wilayas?: number[] | null; wilaya?: number; delaiMin?: number; deplacementMaxKm?: number; verification?: boolean }

export async function computeProposal(input: ProposalInput) {
  const pc = await priorityCells({ kind: input.kind, minClass: input.minClass, wilaya: input.wilaya, wilayas: input.wilayas, foretSeulement: input.foretSeulement });
  if (!pc) return null;
  const s: PreventionSettings = { ...pc.settings, delai_cible_min: input.delaiMin ?? pc.settings.delai_cible_min, deplacement_max_km: input.deplacementMaxKm ?? pc.settings.deplacement_max_km };
  const cells = pc.cells;
  const near = makeIndex(cells);
  const units = await availableUnits();
  // Moyens utiles : base à portée (déplacement max + rayon) d'au moins une cellule
  const useful = (lon: number, lat: number, r: number) => cells.some((c) => haversineM({ lon, lat }, c) / 1000 <= r);

  const fight: Resource[] = [], aerial: Resource[] = [], patrols: Resource[] = [];
  for (const u of units) {
    const reach = reachKm(u.type, u.vitesse, s.delai_cible_min, s);
    const base = { lon: u.lon, lat: u.lat, baseLon: u.base_lon, baseLat: u.base_lat };
    const res: Resource = { kind: 'unite', id: u.id, code: u.code, label: u.nom, type: u.type, speed: u.vitesse, ...base, reach, maxMove: s.deplacement_max_km, is_demo: u.is_demo };
    if (AERIAL.has(u.type)) { if (useful(u.base_lon, u.base_lat, reach)) aerial.push({ ...res, maxMove: 0 }); }
    else if (FIGHTING.has(u.type)) { if (useful(u.base_lon, u.base_lat, reach + s.deplacement_max_km)) fight.push(res); }
    else if (u.type === 'patrouille') { if (useful(u.base_lon, u.base_lat, 6 + s.deplacement_max_km)) patrols.push({ ...res, reach: 6 }); }
  }

  // Couverture « avant » : moyens disponibles à leur position actuelle
  const coveredBefore = new Set<number>();
  for (const r of [...fight, ...aerial]) near(r.lon, r.lat, r.reach).forEach((k) => coveredBefore.add(k));
  const w = (c: PriorityCell) => c.score;
  const totalW = cells.reduce((a, c) => a + w(c), 0) || 1;
  const pctW = (set: Set<number>) => Math.round((100 * [...set].reduce((a, k) => a + w(cells[k]), 0)) / totalW);

  const covered = new Set<number>();
  const items: any[] = [];
  for (const r of aerial) {
    const ks = near(r.baseLon, r.baseLat, r.reach);
    const newK = ks.filter((k) => !covered.has(k));
    ks.forEach((k) => covered.add(k));
    items.push(item('lutte', r, r.baseLon, r.baseLat, 'maintenir_base', newK, r.reach, cells, s, 'Moyen aérien : reste à sa base, couverture comptée depuis la base'));
  }
  for (const a of greedy(cells, w, fight, covered, near)) {
    items.push(item('lutte', a.r, a.lon, a.lat, a.moved ? 'prepositionner' : 'maintenir_base', a.cells, a.r.reach, cells, s,
      a.moved ? null : a.gain > 0 ? 'Sa base couvre déjà des cellules prioritaires' : 'Aucun gain de couverture en le déplaçant'));
  }

  // Vérification : cellules non surveillées
  let verif: any = null;
  if (input.verification !== false) {
    const unwatched = (c: PriorityCell) => (c.surveille ? 0 : c.score);
    const drones = await query(
      `SELECT id, code, modele, drone_type, max_range_km::float8 portee, ST_X(COALESCE(geom, home_geom)) lon, ST_Y(COALESCE(geom, home_geom)) lat,
              ST_X(home_geom) base_lon, ST_Y(home_geom) base_lat, is_demo FROM drones WHERE status = 'disponible' AND home_geom IS NOT NULL`);
    const dres: Resource[] = drones.map((d) => ({ kind: 'drone' as const, id: d.id, code: d.code, label: `Drone ${d.code} – ${d.modele ?? d.drone_type}`, type: 'drone', speed: 50,
      lon: d.lon, lat: d.lat, baseLon: d.base_lon, baseLat: d.base_lat, reach: Math.min(10, (d.portee ?? 10) / 3), maxMove: Math.max(0, (d.portee ?? 10) * 0.6), is_demo: d.is_demo }))
      .filter((r) => useful(r.baseLon, r.baseLat, r.reach + r.maxMove));
    const vCovered = new Set<number>();
    const nUnwatched = cells.filter((c) => !c.surveille).length;
    const res = greedy(cells, unwatched, [...dres, ...patrols], vCovered, near);
    for (const a of res) {
      if (!a.cells.length) continue;
      items.push(item('verification', a.r, a.lon, a.lat, 'patrouille', a.cells, a.r.reach, cells, s,
        a.r.kind === 'drone' ? 'Zone de patrouille préventive proposée : AUCUN vol n\'est déclenché ; tout vol suit la procédure d\'autorisation habituelle' : 'Zone de patrouille au sol proposée'));
    }
    const wU = cells.reduce((a, c) => a + unwatched(c), 0) || 1;
    verif = { cellules_non_surveillees: nUnwatched, poids_couvert_pct: Math.round((100 * [...vCovered].reduce((a, k) => a + unwatched(cells[k]), 0)) / wU),
      drones_proposes: items.filter((i) => i.role === 'verification' && i.resource_kind === 'drone').length,
      patrouilles_proposees: items.filter((i) => i.role === 'verification' && i.resource_kind === 'unite').length };
  }

  const warnings = [
    `Carte utilisée : ${pc.ref.raison} du ${dstr(pc.ref.map.valid_date)}`,
    'Indice de priorisation et délais : estimations non calibrées (distances à vol d\'oiseau × facteur de détour, vitesses moyennes, pas de réseau routier).',
    'Proposition à valider par une autorité habilitée ; les moyens ne sont pas déplacés tant qu\'elle n\'est pas validée.',
  ];
  if (pc.foretSeulement) warnings.push('Seules les cellules touchant un massif forestier référencé sont prises en compte.');
  if (pc.truncated) warnings.push('Nombre de cellules limité aux plus fortes valeurs.');
  if (units.some((u) => u.is_demo) || pc.ref.map.is_demo) warnings.push('Contient des données de DÉMONSTRATION (moyens fictifs).');
  if (!cells.length) warnings.push('Aucune cellule au-dessus du seuil : rien à prépositionner.');

  const summary = {
    ...summarize(cells, s), communes: undefined,
    delai_cible_min: s.delai_cible_min, deplacement_max_km: s.deplacement_max_km,
    couverture_avant_pct: pctW(coveredBefore), couverture_apres_pct: pctW(covered),
    moyens_prepositionnes: items.filter((i) => i.action === 'prepositionner').length,
    moyens_consideres: fight.length + aerial.length,
    verification: verif, avertissements: warnings,
    carte: { id: pc.ref.map.id, kind: pc.ref.map.kind, date: dstr(pc.ref.map.valid_date), label: pc.ref.label },
  };
  delete (summary as any).communes;
  return { summary, items, ref: pc.ref, params: { ...input, delaiMin: s.delai_cible_min, deplacementMaxKm: s.deplacement_max_km, minClass: pc.minClass } };
}

function item(role: 'lutte' | 'verification', r: Resource, lon: number, lat: number, action: string, ks: number[], reach: number, cells: PriorityCell[], s: PreventionSettings, note: string | null) {
  const cov = ks.map((k) => cells[k]);
  const enjeux = new Set<number>();
  cov.forEach((c) => c.enjeux_ids.forEach((i) => enjeux.add(i)));
  const communes = [...new Set(cov.map((c) => c.commune).filter(Boolean))].slice(0, 4);
  const dist = haversineM({ lon: r.lon, lat: r.lat }, { lon, lat }) / 1000;
  return {
    role, resource_kind: r.kind, resource_id: r.id, resource_code: r.code, resource_label: r.label, action,
    from: [r.lon, r.lat], target: [lon, lat], zone: reach > 0 ? circle(lon, lat, reach) : null, distance_km: Math.round(dist * 10) / 10,
    details: {
      type: r.type, type_label: r.kind === 'drone' ? 'Drone' : UNIT_TYPE_LABELS[r.type] ?? r.type, rayon_km: Math.round(reach * 10) / 10, cellules_couvertes: cov.length, poids_couvert: Math.round(cov.reduce((a, c) => a + c.score, 0) * 10) / 10,
      enjeux: enjeux.size, communes,
      duree_trajet_min: r.kind === 'unite' && action === 'prepositionner' ? Math.round((60 * dist * s.facteur_detour) / r.speed) : null,
      note, demo: r.is_demo,
    },
  };
}
export async function savePlan(p: NonNullable<Awaited<ReturnType<typeof computeProposal>>>, userId: string, wilaya?: number) {
  return tx(async (c) => {
    const n = (await one<{ n: number }>(`SELECT count(*)::int n FROM deployment_plans WHERE proposed_at::date = current_date`, [], c))!.n + 1;
    const ref = `PREP-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${String(n).padStart(2, '0')}`;
    const isDemo = p.items.some((i) => i.details.demo) || !!p.ref.map.is_demo;
    const plan = await one(
      `INSERT INTO deployment_plans (reference, risk_map_id, map_kind, map_date, wilaya_code, params, summary, proposed_by, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, reference`,
      [ref, p.ref.map.id, p.ref.map.kind, p.ref.map.valid_date, wilaya ?? null, JSON.stringify(p.params), JSON.stringify(p.summary), userId, isDemo], c);
    for (const i of p.items)
      await query(
        `INSERT INTO deployment_items (plan_id, role, resource_kind, resource_id, resource_code, resource_label, action, from_geom, target_geom, zone, distance_km, details)
         VALUES ($1,$2,$3,$4,$5,$6,$7, ST_SetSRID(ST_MakePoint($8,$9),4326), ST_SetSRID(ST_MakePoint($10,$11),4326),
                 CASE WHEN $12::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($12),4326) END, $13, $14)`,
        [plan!.id, i.role, i.resource_kind, i.resource_id, i.resource_code, i.resource_label, i.action, i.from[0], i.from[1], i.target[0], i.target[1],
         i.zone ? JSON.stringify(i.zone) : null, i.distance_km, JSON.stringify(i.details)], c);
    return plan!;
  });
}
