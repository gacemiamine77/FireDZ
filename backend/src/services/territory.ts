/**
 * Compétence territoriale.
 *  - VISIBILITÉ : ce qu'un utilisateur peut voir (national, sa wilaya, ou sa wilaya et les wilayas limitrophes).
 *  - DÉCISION : ce qu'il peut valider / publier → sa propre wilaya pour un responsable de wilaya (règles des modules).
 * Le filtrage est appliqué CÔTÉ SERVEUR : l'interface ne fait que refléter ces droits.
 */
import type { Request } from 'express';
import type { Role } from '@fdz/shared';
import { HttpError } from '../api/http';
import { one, query } from '../database/pool';

export type TerritoryMode = 'national' | 'wilaya' | 'wilaya_voisines';

/** Rôles nationaux par nature (même si une wilaya de rattachement est renseignée). */
const NATIONAL_ROLES: Role[] = ['admin_national', 'analyste_sig', 'expert_scientifique'];

/** Mode effectif : choix explicite du compte, sinon défaut du rôle. Sans wilaya de rattachement → national. */
export function effectiveMode(role: Role, wilayaCode: number | null, explicit: TerritoryMode | null | undefined): TerritoryMode {
  if (!wilayaCode) return 'national';
  if (explicit) return explicit;
  return NATIONAL_ROLES.includes(role) ? 'national' : 'wilaya_voisines';
}

let cache: { at: number; voisines: Map<number, number[]>; noms: Map<number, string> } | null = null;
export const invalidateTerritories = () => { cache = null; };

async function territories() {
  if (cache && Date.now() - cache.at < 10 * 60_000) return cache;
  let rows = await query<{ code: number; voisines: number[]; nom_fr: string }>(
    `SELECT w.code, COALESCE(t.voisines, '{}') voisines, w.nom_fr FROM wilayas w LEFT JOIN wilaya_territories t ON t.code = w.code`);
  if (rows.length && rows.every((r) => !r.voisines.length)) {
    await query(`SELECT refresh_wilaya_territories()`); // premier usage après un chargement de référentiels
    rows = await query(`SELECT w.code, COALESCE(t.voisines, '{}') voisines, w.nom_fr FROM wilayas w LEFT JOIN wilaya_territories t ON t.code = w.code`);
  }
  cache = { at: Date.now(), voisines: new Map(rows.map((r) => [Number(r.code), r.voisines.map(Number)])), noms: new Map(rows.map((r) => [Number(r.code), r.nom_fr])) };
  return cache;
}

/** Codes des wilayas visibles, ou null = tout le territoire national. */
export async function scopeFor(u: { role: Role; wilayaCode: number | null; territoire?: TerritoryMode | null }): Promise<number[] | null> {
  const mode = effectiveMode(u.role, u.wilayaCode, u.territoire);
  if (mode === 'national') return null;
  if (mode === 'wilaya') return [u.wilayaCode!];
  const t = await territories();
  return [u.wilayaCode!, ...(t.voisines.get(u.wilayaCode!) ?? [])];
}

// Profil territorial à jour (wilaya, mode) lu en base avec un cache court : un changement fait par
// l'administrateur s'applique en moins d'une minute, sans attendre l'expiration du jeton.
const userCache = new Map<string, { at: number; v: { role: Role; wilayaCode: number | null; territoire: TerritoryMode | null } }>();
export const invalidateUserTerritory = (id?: string) => (id ? userCache.delete(id) : userCache.clear());
export async function territoryProfile(req: Request) {
  const id = req.user!.id;
  const c = userCache.get(id);
  if (c && Date.now() - c.at < 60_000) return c.v;
  const r = await one<{ role: Role; wilaya_code: number | null; territoire: TerritoryMode | null }>(`SELECT role, wilaya_code, territoire FROM users WHERE id = $1`, [id]);
  const v = r ? { role: r.role, wilayaCode: r.wilaya_code, territoire: r.territoire } : { role: req.user!.role, wilayaCode: req.user!.wilayaCode, territoire: null };
  userCache.set(id, { at: Date.now(), v });
  return v;
}

/** Portée de la requête (mise en cache sur l'objet requête). */
export async function scopeOf(req: Request): Promise<number[] | null> {
  if (!req.user) return [];
  if ((req as any)._scope !== undefined) return (req as any)._scope;
  const s = await scopeFor(await territoryProfile(req));
  (req as any)._scope = s;
  return s;
}

/** Wilaya de décision : un responsable de wilaya ne décide que pour sa propre wilaya (null = toutes). */
export async function decisionWilaya(req: Request): Promise<number | null> {
  const p = await territoryProfile(req);
  return effectiveMode(p.role, p.wilayaCode, p.territoire) === 'national' ? null : p.wilayaCode;
}

/**
 * Condition SQL « colonne wilaya dans le territoire ». Ajoute le paramètre à `params` et renvoie la condition
 * ('TRUE' si national). Une ligne sans wilaya (NULL) n'est visible qu'au niveau national.
 */
export function wilayaCond(scope: number[] | null, column: string, params: unknown[]): string {
  if (!scope) return 'TRUE';
  params.push(scope);
  return `${column} = ANY($${params.length}::int[])`;
}

/** Condition SQL spatiale (objets sans colonne wilaya) : intersecte le contour du territoire. */
export function geomCond(scope: number[] | null, geomExpr: string, params: unknown[]): string {
  if (!scope) return 'TRUE';
  params.push(scope);
  return `EXISTS (SELECT 1 FROM wilaya_territories tt WHERE tt.code = ANY($${params.length}::int[]) AND tt.geom && ${geomExpr} AND ST_Intersects(tt.geom, ${geomExpr}))`;
}

/** Refuse l'accès à un objet hors territoire (404 : on ne révèle pas son existence). */
export async function assertVisible(req: Request, wilayaCode: number | null | undefined, what = 'Élément') {
  const s = await scopeOf(req);
  if (s && !(wilayaCode && s.includes(Number(wilayaCode)))) throw new HttpError(404, `${what} introuvable dans votre territoire`);
}

/** Description lisible du territoire (interface). */
export async function describeTerritory(u: { role: Role; wilayaCode: number | null; territoire?: TerritoryMode | null }) {
  const mode = effectiveMode(u.role, u.wilayaCode, u.territoire);
  const scope = await scopeFor(u);
  const t = await territories();
  const bbox = scope ? await one<{ b: any }>(
    `SELECT json_build_array(ST_XMin(e), ST_YMin(e), ST_XMax(e), ST_YMax(e)) b FROM (SELECT ST_Extent(bbox)::geometry e FROM wilaya_territories WHERE code = ANY($1::int[])) x`, [scope]) : null;
  return {
    mode,
    libelle: mode === 'national' ? 'National' : mode === 'wilaya' ? `Wilaya ${t.noms.get(u.wilayaCode!) ?? u.wilayaCode}` : `${t.noms.get(u.wilayaCode!) ?? u.wilayaCode} et wilayas voisines`,
    wilaya_rattachement: u.wilayaCode,
    wilayas: scope ? scope.map((c) => ({ code: c, nom: t.noms.get(c) ?? String(c), principale: c === u.wilayaCode })) : null,
    bbox: bbox?.b ?? null,
  };
}

/**
 * Garde pour les routes « /:id » d'un routeur : l'objet doit appartenir au territoire visible.
 * `sql` reçoit l'identifiant en $1 et renvoie une colonne `w` (code de wilaya, ou tableau de codes).
 * Objet introuvable → la route répond elle-même 404 ; objet hors territoire → 404 sans révéler son existence.
 */
export function territoryParam(sql: string | ((id: string, req: Request) => { sql: string; params: unknown[] } | null), what = 'Élément') {
  return async (req: Request, _res: unknown, next: (e?: unknown) => void, id: string) => {
    try {
      const s = await scopeOf(req);
      if (!s) return next();
      const q = typeof sql === 'string' ? { sql, params: [id] } : sql(id, req);
      if (!q) return next();
      const r = await one<{ w: number | number[] | null }>(q.sql, q.params);
      if (!r) return next();
      const codes = (Array.isArray(r.w) ? r.w : [r.w]).filter((x) => x !== null && x !== undefined).map(Number);
      if (!codes.some((c) => s.includes(c))) return next(new HttpError(404, `${what} introuvable dans votre territoire`));
      next();
    } catch (e) { next(e); }
  };
}
export const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/**
 * Middleware pour les listes non paginées : filtre la réponse JSON (tableau, ou objet { items }) sur la colonne
 * de wilaya (nombre ou tableau de nombres). Sans wilaya → visible seulement au niveau national.
 */
export function filterByTerritory(field = 'wilaya_code') {
  return async (req: Request, res: any, next: (e?: unknown) => void) => {
    try {
      const s = await scopeOf(req);
      if (!s || req.method !== 'GET') return next();
      const json = res.json.bind(res);
      const keep = (r: any) => {
        if (!r || typeof r !== 'object' || !(field in r)) return true; // objet sans notion de wilaya (ex. synthèse)
        const v = r[field];
        const codes = (Array.isArray(v) ? v : [v]).filter((x) => x !== null && x !== undefined).map(Number);
        return codes.some((c) => s.includes(c));
      };
      res.json = (body: any) => {
        if (Array.isArray(body)) return json(body.filter(keep));
        if (body && Array.isArray(body.items)) return json({ ...body, items: body.items.filter(keep) });
        return json(body);
      };
      next();
    } catch (e) { next(e); }
  };
}
