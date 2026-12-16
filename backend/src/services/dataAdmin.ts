/**
 * Sauvegarde, restauration et réinitialisation des données (administrateur national uniquement).
 *
 * Sauvegarde : instantané cohérent (transaction REPEATABLE READ) de TOUTES les tables, en JSON compressé
 *   (une ligne d'en-tête, puis des lots { t: table, r: [lignes] }). Les géométries sont écrites en EWKB
 *   hexadécimal (SRID conservé). Le fichier contient des données sensibles (comptes avec mots de passe
 *   chiffrés, identifiants de fournisseurs) : à conserver en lieu sûr.
 * Restauration : seulement sur le même schéma (mêmes migrations) ; une sauvegarde de sécurité est faite avant ;
 *   tout se fait dans une transaction (échec = rien n'est changé).
 * Réinitialisation :
 *   - « demo » : supprime les données de démonstration (is_demo) et ce qui en dépend ;
 *   - « zero » : vide les données opérationnelles (alertes, incendies, observations, simulations, cartes…),
 *     et en option les moyens et référentiels métier ; conserve comptes, paramètres, clés d'API, limites
 *     administratives et journal d'audit.
 *   Un aperçu exécute exactement la même opération puis l'annule (ROLLBACK) pour compter ce qui serait supprimé.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import type pg from 'pg';
import { config } from '../config';
import { one, pool, query } from '../database/pool';

/** Jamais sauvegardées, restaurées ni vidées. */
const SYSTEM = new Set(['schema_migrations', 'spatial_ref_sys', 'backups']);
/** Toujours conservées par la réinitialisation. */
const ALWAYS_KEEP = new Set([
  ...SYSTEM, 'wilayas', 'communes', 'national_boundary', 'wilaya_territories', 'app_settings', 'alert_rules', 'satellite_sources',
  'users', 'api_keys', 'api_credentials', 'audit_log', 'reference_imports', 'connector_status',
  'risk_factors', 'agricultural_calendar', 'public_holidays', 'model_grid_wilayas',
]);
/** Moyens et référentiels métier : vidés seulement si demandé. */
export const RESOURCE_TABLES = [
  'weather_stations', 'station_positions', 'lookout_posts', 'cameras', 'drones', 'intervention_units', 'forest_massifs',
  'sensitive_sites', 'water_points', 'restricted_airspace', 'assembly_points', 'dem_sources', 'dem_tiles', 'ml_models',
  'factor_layers', 'factor_features', 'factor_grids',
];

const FORMAT = 'fdz-sauvegarde';

async function tables(db: pg.PoolClient | pg.Pool = pool) {
  return (await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`))
    .rows.map((r) => r.table_name as string).filter((t) => !SYSTEM.has(t));
}

async function columns(db: pg.PoolClient, table: string) {
  return (await db.query(
    `SELECT a.attname name, format_type(a.atttypid, a.atttypmod) type, t.typname udt, a.attgenerated <> '' generated
       FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [`public.${table}`])).rows as
    { name: string; type: string; udt: string; generated: boolean }[];
}

const qi = (s: string) => `"${s.replace(/"/g, '""')}"`;
const migrations = async (db: pg.PoolClient | pg.Pool = pool) => (await db.query(`SELECT name FROM schema_migrations ORDER BY name`)).rows.map((r) => r.name as string);

// ------------------------------------------------------------------ sauvegarde
export async function createBackup(userId: string | null, type: 'manuelle' | 'avant_reinitialisation' | 'avant_restauration', note?: string) {
  fs.mkdirSync(config.backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const file = `fdz-sauvegarde-${stamp}-${crypto.randomBytes(3).toString('hex')}.json.gz`;
  const full = path.join(config.backupDir, file);
  const client = await pool.connect();
  const counts: Record<string, number> = {};
  const gz = zlib.createGzip({ level: 6 });
  const out = fs.createWriteStream(full);
  const done = new Promise<void>((ok, ko) => { out.on('finish', () => ok()); out.on('error', ko); gz.on('error', ko); });
  gz.pipe(out);
  const write = (o: unknown) => new Promise<void>((ok) => { if (gz.write(JSON.stringify(o) + '\n')) ok(); else gz.once('drain', () => ok()); });
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const list = await tables(client);
    const cols: Record<string, string[]> = {};
    for (const t of list) cols[t] = (await columns(client, t)).filter((c) => !c.generated).map((c) => c.name);
    await write({ format: FORMAT, version: 1, cree_le: new Date().toISOString(), migrations: await migrations(client), tables: list, colonnes: cols });
    for (const t of list) {
      const cs = (await columns(client, t)).filter((c) => !c.generated);
      const geo = cs.filter((c) => c.udt === 'geometry' || c.udt === 'geography');
      const sel = geo.length
        ? `to_jsonb(x) - ARRAY[${geo.map((g) => `'${g.name}'`).join(',')}]::text[] || jsonb_build_object(${geo.map((g) => `'${g.name}', encode(ST_AsEWKB(x.${qi(g.name)}::geometry), 'hex')`).join(', ')})`
        : 'to_jsonb(x)';
      const gen = (await columns(client, t)).filter((c) => c.generated).map((c) => `'${c.name}'`);
      const expr = gen.length ? `(${sel}) - ARRAY[${gen.join(',')}]::text[]` : sel;
      let n = 0;
      for (let off = 0; ; off += 2000) {
        const rows = (await client.query(`SELECT ${expr} j FROM ${qi(t)} x ORDER BY ctid LIMIT 2000 OFFSET ${off}`)).rows.map((r) => r.j);
        if (!rows.length) break;
        await write({ t, r: rows });
        n += rows.length;
        if (rows.length < 2000) break;
      }
      counts[t] = n;
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    gz.destroy(); out.destroy(); fs.rmSync(full, { force: true });
    throw e;
  } finally {
    client.release();
  }
  gz.end();
  await done;
  const buf = fs.readFileSync(full);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const row = await one(
    `INSERT INTO backups (fichier, taille, sha256, type, tables, migrations, note, created_by, created_by_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,(SELECT full_name FROM users WHERE id = $8)) RETURNING *`,
    [file, buf.length, sha, type, counts, await migrations(), note ?? null, userId]);
  return row!;
}

export function backupPath(file: string) {
  if (!/^fdz-sauvegarde-[\w-]+\.json\.gz$/.test(file)) throw new Error('Nom de fichier de sauvegarde invalide');
  return path.join(config.backupDir, file);
}

/** La sauvegarde existe-t-elle toujours sur le disque, intacte ? */
export async function verifyBackup(id: number) {
  const b = await one(`SELECT * FROM backups WHERE id = $1`, [id]);
  if (!b) return { ok: false, raison: 'sauvegarde inconnue' } as const;
  const p = backupPath(b.fichier);
  if (!fs.existsSync(p)) return { ok: false, raison: 'fichier absent du serveur (disque effacé ?)' } as const;
  const sha = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  if (sha !== b.sha256) return { ok: false, raison: 'fichier altéré (empreinte différente)' } as const;
  return { ok: true, backup: b } as const;
}

// ------------------------------------------------------------------ restauration
async function readBackupFile(file: string) {
  const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let header: any = null;
  const chunks: { t: string; r: any[] }[] = [];
  for await (const line of rl) {
    if (!line.trim()) continue;
    const o = JSON.parse(line);
    if (!header) { header = o; continue; }
    chunks.push(o);
  }
  if (header?.format !== FORMAT) throw new Error('Ce fichier n\'est pas une sauvegarde de la plateforme');
  return { header, chunks };
}

/** Restaure un fichier de sauvegarde (remplace toutes les données). */
export async function restoreFile(file: string) {
  let parsed;
  try { parsed = await readBackupFile(file); } catch (e: any) { throw new Error(`Fichier illisible : ${e.message}`); }
  const { header, chunks } = parsed;
  const current = await migrations();
  const missing = current.filter((m) => !header.migrations.includes(m));
  const extra = header.migrations.filter((m: string) => !current.includes(m));
  if (missing.length || extra.length) {
    throw new Error(`Sauvegarde d'une autre version du schéma (${extra.length ? `migrations inconnues ici : ${extra.join(', ')}` : `migrations absentes de la sauvegarde : ${missing.join(', ')}`}). Restauration refusée.`);
  }
  const client = await pool.connect();
  const counts: Record<string, number> = {};
  try {
    await client.query('BEGIN');
    const list = await tables(client);
    // contraintes de clé étrangère vérifiées à la validation seulement (ordre d'insertion libre)
    const fks = (await client.query(
      `SELECT conrelid::regclass::text tbl, conname FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace AND NOT condeferrable`)).rows;
    for (const f of fks) await client.query(`ALTER TABLE ${f.tbl} ALTER CONSTRAINT ${qi(f.conname)} DEFERRABLE INITIALLY IMMEDIATE`);
    await client.query('SET CONSTRAINTS ALL DEFERRED');
    for (const t of list) await client.query(`ALTER TABLE ${qi(t)} DISABLE TRIGGER USER`);
    await client.query(`TRUNCATE ${list.map(qi).join(', ')}`);
    for (const { t, r } of chunks) {
      if (!list.includes(t)) throw new Error(`Table inconnue dans la sauvegarde : ${t}`);
      const cs = (await columns(client, t)).filter((c) => !c.generated).map((c) => c.name).filter((c) => header.colonnes[t]?.includes(c));
      await client.query(
        `INSERT INTO ${qi(t)} (${cs.map(qi).join(', ')}) OVERRIDING SYSTEM VALUE SELECT ${cs.map(qi).join(', ')} FROM jsonb_populate_recordset(NULL::${qi(t)}, $1::jsonb)`,
        [JSON.stringify(r)]);
      counts[t] = (counts[t] ?? 0) + r.length;
    }
    await client.query('SET CONSTRAINTS ALL IMMEDIATE'); // vérifie les liens maintenant ; erreur = sauvegarde incohérente, tout est annulé
    for (const t of list) await client.query(`ALTER TABLE ${qi(t)} ENABLE TRIGGER USER`);
    await resyncSequences(client);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  return { tables: counts, sauvegarde_du: header.cree_le };
}

async function resyncSequences(client: pg.PoolClient) {
  const seqs = (await client.query(
    `SELECT c.relname tbl, a.attname col, pg_get_serial_sequence(quote_ident(c.relname), a.attname) seq
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        AND pg_get_serial_sequence(quote_ident(c.relname), a.attname) IS NOT NULL`)).rows;
  for (const s of seqs) {
    await client.query(`SELECT setval($1, COALESCE((SELECT max(${qi(s.col)}) FROM ${qi(s.tbl)}), 0) + 1, false)`, [s.seq]);
  }
}

// ------------------------------------------------------------------ réinitialisation
export interface ResetOptions { mode: 'demo' | 'zero'; moyens?: boolean; comptes_demo?: boolean }
type Report = { tables: Record<string, number>; lignes_reelles_liees: Record<string, number>; avertissements: string[] };

async function fkChildren(client: pg.PoolClient) {
  return (await client.query(
    `SELECT c.conrelid::regclass::text child, c.confrelid::regclass::text parent, c.confdeltype del,
            array_agg(ac.attname::text ORDER BY k.n) child_cols, array_agg(ap.attname::text ORDER BY k.n) parent_cols,
            bool_and(NOT ac.attnotnull) nullable
       FROM pg_constraint c
       CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(ck, pk, n)
       JOIN pg_attribute ac ON ac.attrelid = c.conrelid AND ac.attnum = k.ck
       JOIN pg_attribute ap ON ap.attrelid = c.confrelid AND ap.attnum = k.pk
      WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
      GROUP BY c.conrelid, c.confrelid, c.confdeltype, c.conname`)).rows as
    { child: string; parent: string; del: string; child_cols: string[]; parent_cols: string[]; nullable: boolean }[];
}

async function hasDemo(client: pg.PoolClient, t: string) {
  return !!(await client.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'is_demo'`, [t])).rowCount;
}

/**
 * Supprime les lignes de `table` vérifiant `where`, après avoir supprimé (récursivement) les lignes des tables
 * qui les référencent sans suppression en cascade. Compte ce qui est supprimé, et parmi cela les lignes réelles.
 */
async function deleteWhere(client: pg.PoolClient, fks: Awaited<ReturnType<typeof fkChildren>>, table: string, where: string, rep: Report, keep: Set<string> = ALWAYS_KEEP, stack: string[] = []) {
  if (stack.length > 12) throw new Error(`Dépendances trop profondes : ${[...stack, table].join(' → ')}`);
  for (const f of fks.filter((x) => x.parent === table && x.del === 'a' || x.parent === table && x.del === 'r')) {
    if (f.child === table) continue; // auto-référence : traitée par la suppression elle-même (lignes du même ensemble)
    const cond = `(${f.child_cols.map(qi).join(', ')}) IN (SELECT ${f.parent_cols.map(qi).join(', ')} FROM ${qi(table)} WHERE ${where})`;
    if (keep.has(f.child) && !f.nullable) {
      const n = (await client.query(`SELECT count(*)::int n FROM ${qi(f.child)} WHERE ${cond}`)).rows[0].n;
      if (n) throw new Error(`${n} ligne(s) de ${f.child} (conservée) dépendent obligatoirement de ${table} : choisir aussi de vider ${f.child}.`);
      continue;
    }
    if ((keep.has(f.child) || stack.includes(f.child)) && f.nullable) {
      // table conservée, ou dépendance circulaire (ex. alerte ↔ incendie) : on retire le lien au lieu de supprimer
      // tables conservées (journal d'audit, paramètres…) : on garde la ligne, sans le lien
      const r = await client.query(`UPDATE ${qi(f.child)} SET ${f.child_cols.map((c) => `${qi(c)} = NULL`).join(', ')} WHERE ${cond}`);
      if (r.rowCount) rep.avertissements.push(`${f.child} : ${r.rowCount} ligne(s) conservée(s), lien vers ${table} retiré`);
      continue;
    }
    if (stack.includes(f.child)) throw new Error(`Dépendance circulaire obligatoire : ${[...stack, table, f.child].join(' → ')}`);
    await deleteWhere(client, fks, f.child, cond, rep, keep, [...stack, table]);
  }
  if (await hasDemo(client, table)) {
    const real = (await client.query(`SELECT count(*)::int n FROM ${qi(table)} WHERE (${where}) AND NOT is_demo`)).rows[0].n;
    if (real) rep.lignes_reelles_liees[table] = (rep.lignes_reelles_liees[table] ?? 0) + real;
  }
  const r = await client.query(`DELETE FROM ${qi(table)} WHERE ${where}`);
  if (r.rowCount) rep.tables[table] = (rep.tables[table] ?? 0) + r.rowCount;
}

async function runReset(client: pg.PoolClient, o: ResetOptions, actingUserId: string): Promise<Report> {
  const rep: Report = { tables: {}, lignes_reelles_liees: {}, avertissements: [] };
  const list = await tables(client);
  const fks = await fkChildren(client);
  if (o.mode === 'demo') {
    for (const t of list) {
      if (t === 'users' || !(await hasDemo(client, t))) continue;
      await deleteWhere(client, fks, t, 'is_demo', rep);
    }
  } else {
    const wipe = list.filter((t) => !ALWAYS_KEEP.has(t) && (o.moyens || !RESOURCE_TABLES.includes(t)));
    const kept = new Set(list.filter((t) => !wipe.includes(t)));
    // DELETE (et non TRUNCATE) : les tables conservées gardent leurs lignes, leurs liens vers les données vidées sont retirés
    for (const t of wipe) await deleteWhere(client, fks, t, 'TRUE', rep, kept);
    if (!o.moyens) {
      // plus d'incendie ni de mission : les moyens conservés redeviennent disponibles à leur base
      const u = await client.query(
        `UPDATE intervention_units SET statut = 'disponible', position_geom = base_geom, position_at = now(), fire_id = NULL, plan_id = NULL
          WHERE statut IN ('engage', 'prepositionne')`);
      if (u.rowCount) rep.avertissements.push(`${u.rowCount} moyen(s) de lutte remis « disponible » à leur base`);
      const d = await client.query(`UPDATE drones SET status = 'disponible' WHERE status = 'en_mission'`);
      if (d.rowCount) rep.avertissements.push(`${d.rowCount} drone(s) remis « disponible »`);
    }
  }
  if (o.comptes_demo) {
    const me = await client.query(`SELECT is_demo FROM users WHERE id = $1`, [actingUserId]);
    if (me.rows[0]?.is_demo) throw new Error('Vous êtes connecté avec un compte de démonstration : créez d\'abord un compte administrateur réel, connectez-vous avec, puis recommencez.');
    const admins = (await client.query(`SELECT count(*)::int n FROM users WHERE role = 'admin_national' AND active AND NOT is_demo`)).rows[0].n;
    if (!admins) throw new Error('Aucun administrateur national réel actif : les comptes de démonstration ne peuvent pas être supprimés.');
    await deleteWhere(client, fks, 'users', 'is_demo', rep);
  }
  return rep;
}

/** Aperçu : exécute la réinitialisation puis l'annule. */
export async function previewReset(o: ResetOptions, actingUserId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    return await runReset(client, o, actingUserId);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

export async function applyReset(o: ResetOptions, actingUserId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rep = await runReset(client, o, actingUserId);
    await client.query('COMMIT');
    return rep;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function listBackups() {
  const rows = await query(
    `SELECT id, fichier, taille, type, tables, note, created_at, created_by_name cree_par FROM backups ORDER BY id DESC LIMIT 50`);
  return rows.map((b) => ({ ...b, present: fs.existsSync(backupPath(b.fichier)), lignes: Object.values(b.tables as Record<string, number>).reduce((a, n) => a + n, 0) }));
}
