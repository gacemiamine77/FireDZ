/**
 * Observations des stations synoptiques : messages SYNOP (code FM 12, stations terrestres « AAXX ») échangés sur
 * le réseau de l'OMM – ce sont les MESURES des stations (ex. ONM 60520 Sidi Bel Abbès), pas des données de modèle.
 *
 * Sources :
 *  - Ogimet (service public qui republie les messages du réseau OMM) : une requête par bloc OMM (ex. « 60 » =
 *    Algérie et voisins) et par récupération ; usage modéré (le service bloque temporairement les abus) ;
 *  - import d'un texte de messages (bulletin transmis par l'ONM, copie d'un autre service).
 *
 * Décodé : température (1snTTT), point de rosée ou humidité (2snTdTdTd / 29UUU), vent (Nddff, 00fff ; unité selon iw),
 * rafale (section 3, 910ff / 911ff), précipitations (6RRRtR, sections 1 et 3 ; 7R24R24R24R24 en section 3).
 *
 * Pluie pour le FWI : le FWI additionne la pluie des 24 h précédant midi. Pour éviter tout double compte entre des
 * cumuls qui se recouvrent (6 h, 12 h, 24 h…), la pluie SYNOP est rangée sur UNE observation par jour : celle de
 * 06 UTC, avec le cumul 06 UTC (veille) → 06 UTC (jour) – soit le groupe 24 h, soit une chaîne de cumuls sans
 * recouvrement. S'il manque un maillon, la pluie reste INCONNUE (null), jamais remplacée par 0.
 */
import { one, query } from '../database/pool';
import { getSetting } from '../services/settings';

export interface SynopPrecip { mm: number; heures: number | null; section: 1 | 3; zero_omis?: boolean }
export interface SynopDecoded {
  station: string; jour_mois: number; heure: number; minute: number;
  vent_unite: 'm/s' | 'kt' | null;
  temperature_c: number | null; point_rosee_c: number | null; humidity_pct: number | null;
  wind_dir_deg: number | null; wind_speed_kmh: number | null; gust_kmh: number | null;
  precipitations: SynopPrecip[];     // cumuls déclarés (6RRRtR)
  pluie_24h_mm: number | null;       // groupe 7R24R24R24R24 (section 3)
  ir: number | null;                 // indicateur de précipitations (3 = aucune, 4 = non observé)
  avertissements: string[];
}

const TR_HOURS: Record<string, number | null> = { '0': null, '1': 6, '2': 12, '3': 18, '4': 24, '5': 1, '6': 2, '7': 3, '8': 9, '9': 15 };

function rrr(code: string): number | null {
  if (!/^\d{3}$/.test(code)) return null;
  const n = Number(code);
  if (n <= 988) return n;
  if (n === 990) return 0;            // traces
  if (n >= 991) return (n - 990) / 10; // 0,1 à 0,9 mm
  return null;
}
const signed = (sn: string, v: string) => (/^\d{3}$/.test(v) && (sn === '0' || sn === '1') ? (sn === '1' ? -1 : 1) * Number(v) / 10 : null);

/** Humidité relative (%) à partir de la température et du point de rosée (formule de Magnus). */
export function rhFrom(t: number, td: number) {
  const g = (x: number) => Math.exp((17.625 * x) / (243.04 + x));
  return Math.max(1, Math.min(100, Math.round((100 * g(td)) / g(t))));
}

/** Décode un message SYNOP terrestre. Renvoie null pour « NIL » ou un message non conforme. */
export function decodeSynop(raw: string): SynopDecoded | null {
  const text = raw.replace(/=.*$/s, '').replace(/\s+/g, ' ').trim();
  let g = text.split(' ');
  if (g[0] === 'AAXX') g = g.slice(1);
  if (g.length < 3 || g.includes('NIL') || !/^\d{4}[0134/]$/.test(g[0]) || !/^\d{5}$/.test(g[1])) return null;
  const out: SynopDecoded = {
    station: g[1], jour_mois: Number(g[0].slice(0, 2)), heure: Number(g[0].slice(2, 4)), minute: 0,
    vent_unite: g[0][4] === '0' || g[0][4] === '1' ? 'm/s' : g[0][4] === '3' || g[0][4] === '4' ? 'kt' : null,
    temperature_c: null, point_rosee_c: null, humidity_pct: null, wind_dir_deg: null, wind_speed_kmh: null, gust_kmh: null,
    precipitations: [], pluie_24h_mm: null, ir: null, avertissements: [],
  };
  const toKmh = (v: number) => (out.vent_unite === 'kt' ? v * 1.852 : out.vent_unite === 'm/s' ? v * 3.6 : null);
  // section 1 : iRiXhVV Nddff [00fff] puis groupes numérotés 1…9
  const ir = g[2]?.[0];
  out.ir = ir && /\d/.test(ir) ? Number(ir) : null;
  let i = 4;
  const wind = g[3];
  if (wind && /^[\d/]{5}$/.test(wind)) {
    const dd = wind.slice(1, 3), ff = wind.slice(3, 5);
    let speed = /^\d\d$/.test(ff) ? Number(ff) : null;
    if (speed === 99 && /^00\d{3}$/.test(g[4] ?? '')) { speed = Number(g[4].slice(2)); i = 5; }
    if (dd === '00') { out.wind_dir_deg = null; speed = speed ?? 0; } else if (/^\d\d$/.test(dd) && Number(dd) <= 36) out.wind_dir_deg = Number(dd) * 10 % 360;
    if (speed != null) {
      const k = toKmh(speed);
      if (k == null) out.avertissements.push('unité du vent non indiquée (iw) : vent ignoré');
      else out.wind_speed_kmh = Math.round(k * 10) / 10;
    }
  }
  let section = 1;
  let afterSunshine = false, lastRad = -1;
  for (; i < g.length; i++) {
    const x = g[i];
    if (x === '333') { section = 3; continue; }
    if (x === '555' || x === '444' || x === '222' || /^222\d\d$/.test(x)) break; // sections non utilisées
    if (!/^[\d/]{5}$/.test(x)) continue;
    const k = x[0];
    if (section === 1) {
      if (k === '1') out.temperature_c = signed(x[1], x.slice(2));
      else if (k === '2') {
        if (x[1] === '9' && /^\d{3}$/.test(x.slice(2))) out.humidity_pct = Math.min(100, Number(x.slice(2)));
        else out.point_rosee_c = signed(x[1], x.slice(2));
      } else if (k === '6') {
        const mm = rrr(x.slice(1, 4));
        if (mm != null) out.precipitations.push({ mm, heures: TR_HOURS[x[4]] ?? null, section: 1 });
      }
    } else {
      if (afterSunshine) {
        // groupes de rayonnement après 55SSS : premiers chiffres 0…5 croissants
        const d = Number(k);
        if (/\d/.test(k) && d <= 5 && d > lastRad) { lastRad = d; continue; }
        afterSunshine = false;
      }
      if (k === '5' && x[1] === '5') { afterSunshine = true; lastRad = -1; continue; }
      if (k === '6') {
        const mm = rrr(x.slice(1, 4));
        if (mm != null) out.precipitations.push({ mm, heures: TR_HOURS[x[4]] ?? null, section: 3 });
      } else if (k === '7') {
        const v = x.slice(1);
        out.pluie_24h_mm = v === '9999' ? 0 : /^\d{4}$/.test(v) ? Number(v) / 10 : null;
      } else if (k === '9' && (x.slice(0, 3) === '910' || x.slice(0, 3) === '911') && /^\d\d$/.test(x.slice(3))) {
        const kmh = toKmh(Number(x.slice(3)));
        if (kmh != null) out.gust_kmh = Math.max(out.gust_kmh ?? 0, Math.round(kmh * 10) / 10);
      }
    }
  }
  if (out.humidity_pct == null && out.temperature_c != null && out.point_rosee_c != null) out.humidity_pct = rhFrom(out.temperature_c, out.point_rosee_c);
  if (out.ir === 3) out.precipitations.push({ mm: 0, heures: null, section: 1, zero_omis: true });
  return out;
}

/** Lignes Ogimet « station,année,mois,jour,heure,minute,message » → (date UTC, message). */
export function parseOgimet(text: string) {
  const out: { station: string; at: Date; raw: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(\d{5}),(\d{4}),(\d{2}),(\d{2}),(\d{2}),(\d{2}),(.*)$/);
    if (!m) continue;
    out.push({ station: m[1], at: new Date(Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6])), raw: m[7].trim() });
  }
  return out;
}

/**
 * Messages SYNOP « nus » (bulletin) : la date complète vient de l'année et du mois fournis, le jour et l'heure du
 * message (YYGG). Un message peut s'étendre sur plusieurs lignes ; il se termine par « = ».
 */
export function parseBulletin(text: string, year: number, month: number) {
  const out: { station: string; at: Date; raw: string }[] = [];
  const msgs = text.replace(/\r/g, '').split('=').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  let head: string | null = null; // « AAXX YYGGi » vaut pour tous les messages qui suivent dans le bulletin
  for (const m0 of msgs) {
    let m = m0;
    const a = m.indexOf('AAXX');
    if (a >= 0) {
      const g = m.slice(a + 4).trim().split(' ');
      if (!/^\d{4}[0134/]$/.test(g[0] ?? '')) continue;
      head = g[0];
      m = g.slice(1).join(' ');
    }
    if (!head) continue;
    const d = decodeSynop(`${head} ${m}`);
    if (!d) continue;
    out.push({ station: d.station, at: new Date(Date.UTC(year, month - 1, d.jour_mois, d.heure)), raw: `AAXX ${head} ${m}=` });
  }
  return out;
}

// ------------------------------------------------------------------ enregistrement
export interface SynopSettings { actif: boolean; url: string; intervalle_h: number; fenetre_h: number }

/** Enregistre des messages : message brut, observation (contrôle qualité habituel), puis pluie 24 h à 06 UTC. */
export async function ingestSynop(items: { station: string; at: Date; raw: string }[], provenance: string, wilayas: number[] | null = null) {
  const { insertWeather } = await import('../modules/resources.routes');
  // compte territorial : seules les stations de son territoire reçoivent des messages
  const stations = new Map((await query(
    `SELECT id, wmo_id FROM weather_stations WHERE wmo_id IS NOT NULL AND status <> 'hors_service' AND ($1::int[] IS NULL OR wilaya_code = ANY($1::int[]))`,
    [wilayas])).map((s) => [s.wmo_id, s.id]));
  const rep = { messages: items.length, stations_connues: 0, nouvelles: 0, deja_recues: 0, nil_ou_illisibles: 0, inconnues: new Set<string>(), pluie_24h: 0, pluie_inconnue: [] as string[] };
  const touched = new Map<string, Set<string>>(); // station → jours (06 UTC) à recalculer
  for (const it of items) {
    const sid = stations.get(it.station);
    if (!sid) { rep.inconnues.add(it.station); continue; }
    rep.stations_connues++;
    const d = decodeSynop(it.raw);
    if (!d) { rep.nil_ou_illisibles++; continue; }
    const ins = await one(
      `INSERT INTO synop_reports (station_id, observed_at, raw, decoded, provenance) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (station_id, observed_at) DO NOTHING RETURNING observed_at`, [sid, it.at, it.raw, d, provenance]);
    if (!ins) { rep.deja_recues++; continue; }
    rep.nouvelles++;
    if (d.temperature_c != null || d.wind_speed_kmh != null) {
      await insertWeather(sid, it.at, {
        temperature_c: d.temperature_c ?? undefined, humidity_pct: d.humidity_pct ?? undefined, wind_speed_kmh: d.wind_speed_kmh ?? undefined,
        wind_dir_deg: d.wind_dir_deg ?? undefined, gust_kmh: d.gust_kmh ?? undefined,
      }, `synop_${provenance}`);
    }
    // les messages des 24 h suivantes peuvent compléter la pluie du jour : on recalcule les deux 06 UTC encadrants
    const day = it.at.toISOString().slice(0, 10);
    const next = new Date(it.at.getTime() + 18 * 3600_000).toISOString().slice(0, 10);
    if (!touched.has(sid)) touched.set(sid, new Set());
    touched.get(sid)!.add(day).add(next);
  }
  for (const [sid, days] of touched) {
    for (const day of days) {
      const r = await rain24At06(sid, day);
      if (r.mm != null) {
        rep.pluie_24h++;
        await query(
          `INSERT INTO weather_observations (station_id, observed_at, processed_at, precip_mm, quality_flag, quality_notes, source)
           VALUES ($1, $2, now(), $3, 'ok', $4, 'synop')
           ON CONFLICT (station_id, observed_at) DO UPDATE SET precip_mm = EXCLUDED.precip_mm,
             quality_notes = COALESCE(weather_observations.quality_notes, '[]'::jsonb) || EXCLUDED.quality_notes`,
          [sid, `${day}T06:00:00Z`, r.mm, JSON.stringify([`pluie 24 h (06 UTC → 06 UTC) : ${r.methode}`])]);
      } else if (new Date(`${day}T06:00:00Z`) <= new Date()) {
        rep.pluie_inconnue.push(`${day} : ${r.methode}`);
      }
    }
  }
  return { ...rep, inconnues: [...rep.inconnues].slice(0, 30) };
}

/**
 * Pluie du jour J : cumul (J−1 06 UTC, J 06 UTC]. 1) groupe 24 h du message de 06 UTC ; sinon 2) chaîne de cumuls
 * sans recouvrement, en remontant le temps depuis 06 UTC (le plus long cumul possible à chaque étape) ; « aucune
 * précipitation » (iR = 3) vaut 0 depuis le message précédent de la station, si celui-ci date de 6 h au plus.
 */
export async function rain24At06(stationId: string, day: string): Promise<{ mm: number | null; methode: string }> {
  const end = new Date(`${day}T06:00:00Z`).getTime();
  const start = end - 24 * 3600_000;
  const rows = await query(
    `SELECT observed_at, decoded FROM synop_reports WHERE station_id = $1 AND observed_at > $2 AND observed_at <= $3 ORDER BY observed_at`,
    [stationId, new Date(start - 6 * 3600_000), new Date(end)]);
  const at = new Map<number, SynopDecoded>(rows.map((r) => [new Date(r.observed_at).getTime(), r.decoded as SynopDecoded]));
  const m06 = at.get(end);
  if (m06?.pluie_24h_mm != null) return { mm: m06.pluie_24h_mm, methode: 'groupe 24 h (7R24) du message de 06 UTC' };
  const p24 = m06?.precipitations.find((p) => p.heures === 24);
  if (p24) return { mm: p24.mm, methode: 'cumul 24 h (6RRR4) du message de 06 UTC' };
  const times = [...at.keys()].sort((a, b) => a - b);
  let cursor = end, total = 0;
  const parts: string[] = [];
  while (cursor > start) {
    const msg = at.get(cursor);
    if (!msg) return { mm: null, methode: `pas de message à ${new Date(cursor).toISOString().slice(11, 16)} UTC pour compléter le cumul` };
    const options = msg.precipitations.filter((p) => p.heures != null && cursor - p.heures * 3600_000 >= start).sort((a, b) => b.heures! - a.heures!);
    if (options.length) {
      const p = options[0];
      total += p.mm; cursor -= p.heures! * 3600_000; parts.push(`${p.heures} h`);
      continue;
    }
    if (msg.ir === 3) {
      const prev = times.filter((t) => t < cursor).pop();
      if (prev != null && cursor - prev <= 6 * 3600_000 && prev >= start) { cursor = prev; parts.push('sans pluie'); continue; }
      if (prev != null && prev < start && cursor - start <= 6 * 3600_000) { cursor = start; parts.push('sans pluie'); continue; }
    }
    return { mm: null, methode: `cumul manquant pour la période se terminant à ${new Date(cursor).toISOString().slice(11, 16)} UTC` };
  }
  return { mm: Math.round(total * 10) / 10, methode: `chaîne de cumuls (${parts.join(' + ')})` };
}

/** Récupération auprès d'Ogimet : une requête par bloc OMM des stations enregistrées. */
export async function fetchSynop(now = new Date()) {
  const st = await getSetting<SynopSettings>('observations_synop');
  const ids = (await query(`SELECT wmo_id FROM weather_stations WHERE wmo_id IS NOT NULL AND status <> 'hors_service'`)).map((r) => r.wmo_id as string);
  if (!ids.length) throw new Error('Aucune station avec un numéro OMM : renseigner le numéro OMM des stations synoptiques (ex. 60520)');
  const fmt = (d: Date) => d.toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const begin = fmt(new Date(now.getTime() - st.fenetre_h * 3600_000)), end = fmt(now);
  const blocks = [...new Set(ids.map((x) => x.slice(0, 2)))];
  const items: { station: string; at: Date; raw: string }[] = [];
  for (const b of blocks) {
    const u = new URL(st.url);
    u.searchParams.set('block', b);
    u.searchParams.set('begin', begin);
    u.searchParams.set('end', end);
    const r = await fetch(u, { signal: AbortSignal.timeout(60_000), headers: { 'User-Agent': 'FireDZ (plateforme de surveillance des feux de forêt)' } });
    const text = await r.text();
    if (!r.ok) throw new Error(`SYNOP (${u.host}) HTTP ${r.status} : ${text.slice(0, 200)}`);
    if (/^Status:|limit|blocked|exceed/i.test(text.slice(0, 200)) && !/^\d{5},/.test(text)) throw new Error(`SYNOP (${u.host}) : ${text.slice(0, 200)}`);
    items.push(...parseOgimet(text).filter((x) => ids.includes(x.station)));
  }
  return ingestSynop(items, 'ogimet');
}
