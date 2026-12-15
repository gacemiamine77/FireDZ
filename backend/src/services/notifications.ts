/**
 * Service central de notifications. Le canal in_app (Socket.IO + table) est toujours actif.
 * Courriel / SMS / push : adaptateurs déclarés « non configurés » tant qu'aucun fournisseur
 * n'est renseigné dans .env — aucun envoi n'est simulé.
 */
import type { Role } from '@fdz/shared';
import { config } from '../config';
import { one, pool, type Db } from '../database/pool';
import { emit } from '../realtime/io';

export type NotificationLevel = 'information' | 'vigilance' | 'alerte' | 'alerte_prioritaire' | 'consigne_officielle';

export interface NotificationInput {
  level: NotificationLevel;
  title: string;
  body: string;
  alertId?: string | null;
  wilayaCode?: number | null;
  targetRoles?: Role[];
  recommendedActions?: string[];
  channels?: ('in_app' | 'email' | 'sms' | 'push')[];
  expiresAt?: Date | null;
  isDemo?: boolean;
}

function channelDelivery(channels: string[]) {
  const d: Record<string, string> = {};
  for (const c of channels) {
    if (c === 'in_app') d[c] = 'diffusee';
    else if (c === 'email') d[c] = config.smtpUrl ? 'en_file' : 'non_configure';
    else if (c === 'sms') d[c] = config.sms.url ? 'en_file' : 'non_configure';
    else if (c === 'push') d[c] = 'non_configure';
  }
  return d;
}

export async function createNotification(n: NotificationInput, db: Db = pool) {
  const channels = n.channels ?? (n.level === 'alerte_prioritaire' ? ['in_app', 'email', 'sms'] : ['in_app']);
  const row = await one(
    `INSERT INTO notifications (level,title,body,alert_id,wilaya_code,target_roles,recommended_actions,channels,delivery,expires_at,is_demo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *, target_roles::text[] AS target_roles`,
    [
      n.level, n.title, n.body, n.alertId ?? null, n.wilayaCode ?? null, n.targetRoles ?? null,
      n.recommendedActions ?? null, channels, JSON.stringify(channelDelivery(channels)), n.expiresAt ?? null, n.isDemo ?? false,
    ],
    db,
  );
  return row;
}

/** À appeler après COMMIT : diffuse les notifications créées dans la transaction. */
export function broadcastNotifications(rows: any[]) {
  for (const r of rows) emit('notification', r);
}
