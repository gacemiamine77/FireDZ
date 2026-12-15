import type { Request } from 'express';
import { pool, type Db } from '../database/pool';

export async function audit(
  req: Request | null,
  action: string,
  entityType: string | null,
  entityId: string | null,
  details: unknown = null,
  db: Db = pool,
) {
  await db.query(
    'INSERT INTO audit_log (user_id, action, entity_type, entity_id, details, ip) VALUES ($1,$2,$3,$4,$5,$6)',
    [req?.user?.id ?? null, action, entityType, entityId, details ? JSON.stringify(details) : null, req?.ip ?? null],
  );
}
