/**
 * Photos (drones, applications mobiles) : fichier sur le disque du serveur ET copie dans la base (v0.24).
 *
 * Sur Render, le disque est effacé à chaque redémarrage : la copie dans la base garde les photos qui servent à
 * confirmer ou infirmer une alerte. La copie est limitée (paramètre « stockage_medias » : quota total et taille
 * maximale par photo) pour ne pas remplir la base (offre gratuite Neon : 1 Go pour tout).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import { one } from '../database/pool';
import { HttpError } from '../api/http';
import { getSetting } from './settings';

export async function mediaUsage() {
  const st = await getSetting<{ quota_mo: number; taille_max_mo: number }>('stockage_medias');
  const u = await one<{ mo: number; n: number }>(`SELECT COALESCE(SUM(size_bytes), 0) / 1e6 AS mo, COUNT(*)::int n FROM media_blobs`);
  return { quota_mo: Number(st?.quota_mo ?? 150), taille_max_mo: Number(st?.taille_max_mo ?? 3), utilise_mo: Math.round(Number(u?.mo ?? 0) * 10) / 10, photos: u?.n ?? 0 };
}

/** Copie dans la base si la place le permet ; retourne l'identifiant, ou null (copie non faite, avec la raison). */
export async function keepCopy(buf: Buffer, mime: string): Promise<{ id: number | null; raison?: string }> {
  const u = await mediaUsage();
  if (buf.length > u.taille_max_mo * 1e6) return { id: null, raison: `photo de ${(buf.length / 1e6).toFixed(1)} Mo > ${u.taille_max_mo} Mo` };
  if (u.utilise_mo + buf.length / 1e6 > u.quota_mo) return { id: null, raison: `quota de ${u.quota_mo} Mo atteint` };
  const r = await one<{ id: number }>(`INSERT INTO media_blobs (mime, size_bytes, data) VALUES ($1, $2, $3) RETURNING id`, [mime, buf.length, buf]);
  return { id: r!.id };
}

/** Envoie la photo : fichier du disque s'il existe encore, sinon copie de la base. */
export async function sendMedia(res: Response, m: { path: string | null; blob_id: number | null; mime: string | null }, dir?: string) {
  const file = m.path ? (dir ? path.join(dir, path.basename(m.path)) : m.path) : null;
  if (file && fs.existsSync(file)) { res.type(m.mime ?? 'image/jpeg'); return res.sendFile(path.resolve(file)); }
  if (m.blob_id) {
    const b = await one<{ data: Buffer; mime: string }>(`SELECT data, mime FROM media_blobs WHERE id = $1`, [m.blob_id]);
    if (b) { res.type(b.mime).setHeader('Cache-Control', 'private, max-age=86400'); return res.send(b.data); }
  }
  throw new HttpError(404, 'Photo perdue : fichier effacé au redémarrage du serveur et non copié dans la base (quota atteint)');
}
