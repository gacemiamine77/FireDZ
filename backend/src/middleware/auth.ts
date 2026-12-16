import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { hasPermission, type Permission, type Role } from '@fdz/shared';
import { config } from '../config';
import { HttpError } from '../api/http';

export interface AuthUser {
  id: string;
  email: string;
  role: Role;
  fullName: string;
  wilayaCode: number | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signToken(u: AuthUser) {
  return jwt.sign(u, config.jwtSecret, { expiresIn: config.jwtExpiresIn as jwt.SignOptions['expiresIn'] });
}

export function verifyToken(token: string): AuthUser {
  const p = jwt.verify(token, config.jwtSecret) as any;
  return { id: p.id, email: p.email, role: p.role, fullName: p.fullName, wilayaCode: p.wilayaCode ?? null };
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) return next(new HttpError(401, 'Authentification requise'));
  try {
    req.user = verifyToken(h.slice(7));
    next();
  } catch {
    next(new HttpError(401, 'Session invalide ou expirée'));
  }
}

export const requirePerm =
  (...perms: Permission[]) =>
  (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new HttpError(401, 'Authentification requise'));
    const missing = perms.filter((p) => !hasPermission(req.user!.role, p));
    if (missing.length) return next(new HttpError(403, `Permission refusée (${missing.join(', ')})`));
    next();
  };

/** Au moins une des permissions. */
export const requireAnyPerm =
  (...perms: Permission[]) =>
  (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new HttpError(401, 'Authentification requise'));
    if (!perms.some((p) => hasPermission(req.user!.role, p))) return next(new HttpError(403, `Permission refusée (${perms.join(' ou ')})`));
    next();
  };
