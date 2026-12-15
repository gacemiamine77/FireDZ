import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import multer from 'multer';
import { config } from '../config';
import { emit } from '../realtime/io';
import { applyReset, backupPath, createBackup, listBackups, previewReset, restoreFile, verifyBackup } from '../services/dataAdmin';
import { invalidateTerritories, invalidateUserTerritory } from '../services/territory';
import { scopeOf } from '../services/territory';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { ROLES } from '@fdz/shared';
import { ah, HttpError, pagination, parse } from '../api/http';
import { one, query } from '../database/pool';
import { requirePerm } from '../middleware/auth';
import { audit } from '../services/audit';
import { invalidateSettings } from '../services/settings';

export const adminRouter = Router();

// ---------- Utilisateurs ----------
adminRouter.get('/users', requirePerm('users.manage'), ah(async (_req, res) => {
  res.json(await query(`SELECT u.id, u.email, u.full_name, u.role, u.wilaya_code, w.nom_fr wilaya, u.territoire, u.active, u.is_demo, u.last_login_at, u.created_at
                          FROM users u LEFT JOIN wilayas w ON w.code = u.wilaya_code ORDER BY u.role, u.full_name`));
}));

/** Liste minimale (affectation des alertes) accessible aux opérateurs. */
adminRouter.get('/users/assignable', requirePerm('alerts.assign'), ah(async (_req, res) => {
  res.json(await query(`SELECT id, full_name, role FROM users WHERE active = true ORDER BY full_name`));
}));

adminRouter.post('/users', requirePerm('users.manage'), ah(async (req, res) => {
  const b = parse(z.object({
    email: z.string().email(), full_name: z.string().min(2), role: z.enum(ROLES),
    password: z.string().min(10, '10 caractères minimum'), wilaya_code: z.number().int().min(1).max(58).nullable().optional(),
    territoire: z.enum(['national', 'wilaya', 'wilaya_voisines']).nullable().optional(),
  }), req.body);
  const r = await one(`INSERT INTO users (email, password_hash, full_name, role, wilaya_code, territoire) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [b.email.toLowerCase(), await bcrypt.hash(b.password, 11), b.full_name, b.role, b.wilaya_code ?? null, b.territoire ?? null]);
  await audit(req, 'user.create', 'user', r!.id, { email: b.email, role: b.role });
  res.status(201).json(r);
}));

adminRouter.patch('/users/:id', requirePerm('users.manage'), ah(async (req, res) => {
  const b = parse(z.object({ role: z.enum(ROLES).optional(), active: z.boolean().optional(), wilaya_code: z.number().int().nullable().optional(), password: z.string().min(10).optional(),
    territoire: z.enum(['national', 'wilaya', 'wilaya_voisines']).nullable().optional() }), req.body);
  if (req.params.id === req.user!.id && b.active === false) throw new HttpError(400, 'Impossible de désactiver son propre compte');
  await query(`UPDATE users SET role = COALESCE($2, role), active = COALESCE($3, active),
                 wilaya_code = CASE WHEN $4::boolean THEN $5 ELSE wilaya_code END, password_hash = COALESCE($6, password_hash),
                 territoire = CASE WHEN $7::boolean THEN $8 ELSE territoire END WHERE id = $1`,
    [req.params.id, b.role ?? null, b.active ?? null, b.wilaya_code !== undefined, b.wilaya_code ?? null, b.password ? await bcrypt.hash(b.password, 11) : null,
     b.territoire !== undefined, b.territoire ?? null]);
  (await import('../services/territory')).invalidateUserTerritory(req.params.id);
  await audit(req, 'user.update', 'user', req.params.id, { ...b, password: b.password ? '***' : undefined });
  res.json({ ok: true });
}));

// ---------- Paramètres et règles ----------
adminRouter.get('/settings', requirePerm('alerts.read'), ah(async (_req, res) => {
  res.json(await query('SELECT key, value, description, updated_at FROM app_settings ORDER BY key'));
}));

adminRouter.put('/settings/:key', requirePerm('settings.manage'), ah(async (req, res) => {
  const { value } = parse(z.object({ value: z.record(z.any()) }), req.body);
  const before = await one('SELECT value FROM app_settings WHERE key = $1', [req.params.key]);
  if (!before) throw new HttpError(404, 'Paramètre inconnu');
  if (req.params.key === 'scoring') {
    const sum = Object.values(value.weights ?? {}).reduce((a: number, b: any) => a + Number(b), 0);
    if (Math.abs(sum - 100) > 0.01) throw new HttpError(400, `La somme des pondérations doit valoir 100 (actuellement ${sum})`);
  }
  await query('UPDATE app_settings SET value = $2, updated_by = $3, updated_at = now() WHERE key = $1', [req.params.key, value, req.user!.id]);
  invalidateSettings();
  await audit(req, 'settings.update', 'setting', req.params.key, { before: before.value, after: value });
  res.json({ ok: true });
}));

adminRouter.get('/rules', requirePerm('alerts.read'), ah(async (_req, res) => {
  res.json(await query(`SELECT r.*, (SELECT COUNT(*) FROM alert_rule_hits h WHERE h.rule_id = r.id)::int AS hits FROM alert_rules r ORDER BY id`));
}));

const ruleSchema = z.object({
  name: z.string().min(3), description: z.string().optional(), enabled: z.boolean().default(true),
  conditions: z.object({
    source_groups: z.array(z.array(z.string()).min(1)).optional(), within_minutes: z.number().positive().optional(),
    in_forest: z.boolean().optional(), min_distinct_sources: z.number().int().min(2).optional(),
  }).refine((c) => c.source_groups?.length || c.min_distinct_sources, 'Définir source_groups ou min_distinct_sources'),
  actions: z.object({
    priority_boost: z.number().min(0).max(40).default(0),
    notify_level: z.enum(['information', 'vigilance', 'alerte', 'alerte_prioritaire']).optional(),
    request_verification: z.boolean().optional(),
  }),
});

adminRouter.post('/rules', requirePerm('settings.manage'), ah(async (req, res) => {
  const b = parse(ruleSchema, req.body);
  const r = await one(`INSERT INTO alert_rules (name, description, enabled, conditions, actions, updated_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [b.name, b.description ?? null, b.enabled, b.conditions, b.actions, req.user!.id]);
  await audit(req, 'rule.create', 'rule', String(r!.id), b);
  res.status(201).json(r);
}));

adminRouter.put('/rules/:id', requirePerm('settings.manage'), ah(async (req, res) => {
  const b = parse(ruleSchema, req.body);
  const before = await one('SELECT * FROM alert_rules WHERE id = $1', [req.params.id]);
  if (!before) throw new HttpError(404, 'Règle inconnue');
  await query(`UPDATE alert_rules SET name=$2, description=$3, enabled=$4, conditions=$5, actions=$6, updated_by=$7, updated_at=now() WHERE id=$1`,
    [req.params.id, b.name, b.description ?? null, b.enabled, b.conditions, b.actions, req.user!.id]);
  await audit(req, 'rule.update', 'rule', req.params.id, { before, after: b });
  res.json({ ok: true });
}));

// ---------- Journal, tâches, connecteurs ----------
adminRouter.get('/audit', requirePerm('audit.read'), ah(async (req, res) => {
  const { pageSize, offset, page } = pagination(req.query);
  // compte territorial : seulement les actions des agents rattachés à son territoire
  const scope = await scopeOf(req);
  const rows = await query(
    `SELECT l.*, u.full_name, u.email, COUNT(*) OVER() total FROM audit_log l LEFT JOIN users u ON u.id = l.user_id
      WHERE ($1::text IS NULL OR l.entity_id = $1) AND ($2::text IS NULL OR l.action LIKE $2 || '%')
        AND ($3::int[] IS NULL OR u.wilaya_code = ANY($3))
      ORDER BY l.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`,
    [req.query.entity ? String(req.query.entity) : null, req.query.action ? String(req.query.action) : null, scope]);
  res.json({ items: rows.map(({ total, ...r }) => r), total: rows[0]?.total ?? 0, page, pageSize });
}));

adminRouter.get('/jobs', requirePerm('alerts.read'), ah(async (_req, res) => {
  res.json({
    runs: await query('SELECT * FROM job_runs ORDER BY started_at DESC LIMIT 50'),
    connectors: await query('SELECT * FROM connector_status ORDER BY name'),
  });
}));

// ---------- Notifications de l'utilisateur ----------
adminRouter.get('/notifications', requirePerm('alerts.read'), ah(async (req, res) => {
  const scope = await scopeOf(req); // notifications nationales (sans wilaya) + celles du territoire
  res.json(await query(
    `SELECT n.*, n.target_roles::text[] AS target_roles, (r.user_id IS NOT NULL) AS read FROM notifications n
       LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $1
      WHERE n.audience = 'personnel' AND n.status = 'publiee'
        AND (n.target_roles IS NULL OR $2 = ANY(n.target_roles)) AND (n.expires_at IS NULL OR n.expires_at > now())
        AND ($3::int[] IS NULL OR n.wilaya_code IS NULL OR n.wilaya_code = ANY($3))
      ORDER BY n.created_at DESC LIMIT 100`, [req.user!.id, req.user!.role, scope]));
}));

adminRouter.post('/notifications/read', requirePerm('alerts.read'), ah(async (req, res) => {
  const { ids } = parse(z.object({ ids: z.array(z.number().int()).max(500) }), req.body);
  await query(`INSERT INTO notification_reads (notification_id, user_id) SELECT unnest($1::bigint[]), $2 ON CONFLICT DO NOTHING`, [ids, req.user!.id]);
  res.json({ ok: true });
}));

/**
 * État des moteurs scientifiques : vérification RÉELLE (exécution de chaque moteur de propagation sur un cas test,
 * chargement des modèles de risque exportés) et état des données produites (FWI, cartes, simulations).
 */
adminRouter.get('/moteurs', requirePerm('alerts.read'), ah(async (req, res) => {
  const { science, scienceProbe, SCIENCE_URL } = await import('../services/science');
  const [models, maps, fwi, sims] = await Promise.all([
    query(`SELECT id, algorithm, version, artifact, active, trained_at, metrics->'spatial'->>'auc' AS auc_spatiale FROM ml_models ORDER BY trained_at DESC LIMIT 12`),
    query(`SELECT DISTINCT ON (kind) kind, id, valid_date, created_at, is_demo FROM risk_maps ORDER BY kind, created_at DESC`),
    one(`SELECT max(day) AS derniere_date, count(DISTINCT day)::int AS jours FROM fwi_daily`),
    one(`SELECT count(*) FILTER (WHERE status = 'terminee')::int AS terminees, count(*) FILTER (WHERE status = 'echec')::int AS echecs,
                max(created_at) FILTER (WHERE status = 'terminee') AS derniere FROM simulations`),
  ]);
  const probe = await scienceProbe(); // jusqu'à 75 s pour un moteur distant en veille (le réveille)
  const up = probe.ok;
  let diag: any = null;
  let erreur: string | null = probe.erreur;
  if (up && req.query.verifier !== 'false') {
    const artifacts = [...new Set(models.filter((m: any) => m.active).map((m: any) => m.artifact).concat(models.slice(0, 1).map((m: any) => m.artifact)))];
    try { diag = await science('/diagnostic', { artifacts }, 180_000); } catch (e: any) { erreur = e.message; }
  }
  res.json({
    service_scientifique: { url: SCIENCE_URL, disponible: up, erreur,
      aide: probe.aide, duree_ms: probe.duree_ms },
    diagnostic: diag,
    risque: { modeles: models, cartes: maps, fwi },
    simulations: sims,
    verifie_le: new Date().toISOString(),
  });
}));

// ======================= Sauvegarde, restauration, réinitialisation (administrateur national) =======================
const ResetBody = z.object({ mode: z.enum(['demo', 'zero']), moyens: z.boolean().default(false), comptes_demo: z.boolean().default(false) });
const restoreUpload = multer({ dest: path.join(os.tmpdir(), 'fdz-restauration'), limits: { fileSize: 2 * 1024 * 1024 * 1024 } });

async function checkPassword(userId: string, password: string | undefined) {
  const u = await one(`SELECT password_hash FROM users WHERE id = $1`, [userId]);
  if (!u || !password || !(await bcrypt.compare(password, u.password_hash))) throw new HttpError(403, 'Mot de passe incorrect');
}
function afterDataChange() {
  invalidateSettings(); invalidateTerritories(); invalidateUserTerritory();
  emit('layers:refresh', { at: new Date().toISOString() });
}

adminRouter.get('/donnees/sauvegardes', requirePerm('data.reset'), ah(async (_req, res) => {
  res.json({ sauvegardes: await listBackups(), dossier: config.backupDir });
}));

adminRouter.post('/donnees/sauvegardes', requirePerm('data.reset'), ah(async (req, res) => {
  const b = parse(z.object({ note: z.string().max(300).optional() }), req.body ?? {});
  const r = await createBackup(req.user!.id, 'manuelle', b.note);
  await audit(req, 'data.backup', 'backups', String(r.id), { fichier: r.fichier, taille: r.taille });
  res.status(201).json(r);
}));

adminRouter.get('/donnees/sauvegardes/:id/fichier', requirePerm('data.reset'), ah(async (req, res) => {
  const v = await verifyBackup(Number(req.params.id));
  if (!v.ok) throw new HttpError(404, `Sauvegarde indisponible : ${v.raison}`);
  await audit(req, 'data.backup_download', 'backups', req.params.id, { fichier: v.backup.fichier });
  res.download(backupPath(v.backup.fichier), v.backup.fichier);
}));

adminRouter.post('/donnees/reinitialisation/sauvegarde', requirePerm('data.reset'), ah(async (req, res) => {
  const b = parse(z.object({ mode: z.enum(['demo', 'zero']) }), req.body);
  const r = await createBackup(req.user!.id, 'avant_reinitialisation', `avant réinitialisation (${b.mode === 'demo' ? 'données de démonstration' : 'repartir de zéro'})`);
  await audit(req, 'data.backup', 'backups', String(r.id), { fichier: r.fichier, taille: r.taille, avant: b.mode });
  res.status(201).json(r);
}));

adminRouter.post('/donnees/reinitialisation/apercu', requirePerm('data.reset'), ah(async (req, res) => {
  const o = parse(ResetBody, req.body);
  try { res.json(await previewReset(o, req.user!.id)); } catch (e: any) { throw new HttpError(409, e.message); }
}));

adminRouter.post('/donnees/reinitialisation', requirePerm('data.reset'), ah(async (req, res) => {
  const b = parse(ResetBody.extend({ sauvegarde_id: z.number().int(), confirmation: z.string(), mot_de_passe: z.string() }), req.body);
  if (b.confirmation !== 'RÉINITIALISER') throw new HttpError(400, 'Tapez exactement RÉINITIALISER pour confirmer');
  await checkPassword(req.user!.id, b.mot_de_passe);
  const v = await verifyBackup(b.sauvegarde_id);
  if (!v.ok) throw new HttpError(409, `Sauvegarde préalable invalide : ${v.raison}`);
  if (v.backup.type !== 'avant_reinitialisation' || v.backup.created_by !== req.user!.id || Date.now() - new Date(v.backup.created_at).getTime() > 60 * 60_000) {
    throw new HttpError(409, 'Il faut une sauvegarde préalable faite par vous dans l\'heure (étape 2)');
  }
  let rep;
  try { rep = await applyReset(b, req.user!.id); } catch (e: any) { throw new HttpError(409, e.message); }
  await audit(req, 'data.reset', 'database', null, { mode: b.mode, moyens: b.moyens, comptes_demo: b.comptes_demo, sauvegarde: v.backup.fichier, supprime: rep.tables });
  afterDataChange();
  res.json({ ...rep, sauvegarde: v.backup.fichier });
}));

adminRouter.post('/donnees/restauration', requirePerm('data.reset'), restoreUpload.single('file'), ah(async (req, res) => {
  const b = parse(z.object({ sauvegarde_id: z.coerce.number().int().optional(), confirmation: z.string(), mot_de_passe: z.string() }), req.body);
  const cleanup = () => { if (req.file) fs.rmSync(req.file.path, { force: true }); };
  try {
    if (b.confirmation !== 'RESTAURER') throw new HttpError(400, 'Tapez exactement RESTAURER pour confirmer');
    await checkPassword(req.user!.id, b.mot_de_passe);
    let file: string;
    if (req.file) file = req.file.path;
    else if (b.sauvegarde_id) {
      const v = await verifyBackup(b.sauvegarde_id);
      if (!v.ok) throw new HttpError(404, `Sauvegarde indisponible : ${v.raison}`);
      file = backupPath(v.backup.fichier);
    } else throw new HttpError(400, 'Choisir une sauvegarde du serveur ou envoyer un fichier');
    const userId = req.user!.id;
    const safety = await createBackup(userId, 'avant_restauration', 'Sauvegarde automatique avant restauration');
    let r;
    try { r = await restoreFile(file); } catch (e: any) { throw new HttpError(409, `Restauration annulée, rien n'a changé : ${e.message}`); }
    // le compte qui restaure peut ne pas exister dans la sauvegarde : l'audit ne doit pas échouer
    await query(`INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES ((SELECT id FROM users WHERE id = $1), 'data.restore', 'database', NULL, $2)`,
      [userId, { sauvegarde_du: r.sauvegarde_du, securite: safety.fichier, lignes: Object.values(r.tables).reduce((a: number, n: any) => a + n, 0) }]).catch(() => undefined);
    afterDataChange();
    res.json({ ...r, sauvegarde_de_securite: safety.fichier });
  } finally { cleanup(); }
}));
