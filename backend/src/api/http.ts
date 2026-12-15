import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, type ZodTypeAny, type z } from 'zod';

export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
  }
}

/** Enveloppe un handler asynchrone pour transmettre les erreurs à Express. */
export const ah =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  return schema.parse(data);
}

export function errorHandler(err: any, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ZodError) {
    return res.status(400).json({ error: 'Données invalides', details: err.issues });
  }
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, details: err.details });
  }
  if (err?.code === '23505') {
    return res.status(409).json({ error: 'Conflit : enregistrement déjà existant', details: err.detail });
  }
  if (err?.code === '22P02') {
    // identifiant mal formé (ex. « /missions/abc ») : l'élément ne peut pas exister
    return res.status(404).json({ error: 'Élément introuvable (identifiant invalide)' });
  }
  if (err?.name === 'MulterError') {
    return res.status(400).json({ error: `Fichier refusé : ${err.message}` });
  }
  console.error('[api] erreur non gérée', err);
  res.status(500).json({ error: 'Erreur interne du serveur' });
}

/** Pagination standard : ?page=1&pageSize=50 (max 500). */
export function pagination(q: any) {
  const page = Math.max(1, Number(q.page ?? 1) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(q.pageSize ?? 50) || 50));
  return { page, pageSize, offset: (page - 1) * pageSize };
}
