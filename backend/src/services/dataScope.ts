/**
 * Responsabilité des données : l'administrateur de wilaya fournit et entretient les données de SON territoire
 * (MNT, pente, exposition, massifs, enjeux, points d'eau, couches des facteurs…). Les profils nationaux
 * (permission « référentiels » ou « risque ») peuvent agir partout.
 */
import type { Request } from 'express';
import { hasPermission, type Permission } from '@fdz/shared';
import { HttpError } from '../api/http';
import { one } from '../database/pool';

export type DataScope = { national: true; wilaya: null } | { national: false; wilaya: number };

export function dataScope(req: Request, nationalPerm: Permission = 'referentiels.manage'): DataScope {
  const u = req.user!;
  if (hasPermission(u.role, nationalPerm)) return { national: true, wilaya: null };
  if (hasPermission(u.role, 'referentiels.wilaya') && u.wilayaCode) return { national: false, wilaya: u.wilayaCode };
  throw new HttpError(403, 'Données réservées à l\'administrateur de la wilaya concernée (compte sans wilaya de rattachement)');
}

/** Wilaya de destination : imposée pour un compte de wilaya, au choix (ou nationale) pour un profil national. */
export function targetWilaya(scope: DataScope, requested?: number | null) {
  if (!scope.national) {
    if (requested && requested !== scope.wilaya) throw new HttpError(403, `Vous ne pouvez fournir des données que pour votre wilaya (${scope.wilaya})`);
    return scope.wilaya;
  }
  return requested ?? null;
}

/** Part d'une emprise (bbox) qui recouvre le territoire de la wilaya (0 à 1). */
export async function overlapWithWilaya(w: number, bbox: [number, number, number, number]) {
  const r = await one(
    `SELECT ST_Area(ST_Intersection(t.geom, e)) / NULLIF(ST_Area(t.geom), 0) couvre, ST_Intersects(t.geom, e) touche
       FROM wilaya_territories t, ST_MakeEnvelope($2, $3, $4, $5, 4326) e WHERE t.code = $1`, [w, ...bbox]);
  return { couvre: Number(r?.couvre ?? 0), touche: !!r?.touche };
}
