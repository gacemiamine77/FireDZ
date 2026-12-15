#!/usr/bin/env node
/**
 * Simulateur de drones pour la plateforme « Surveillance des feux de forêt ».
 * Aucune dépendance : Node.js 18 ou plus.   →   node server.mjs   puis   http://localhost:4100
 *
 * Le navigateur simule le vol, la batterie, la caméra (images de synthèse) ; ce petit serveur :
 *   - sert la page du simulateur ;
 *   - garde l'adresse de la plateforme et la clé d'API (fichier config.json local, jamais envoyée au navigateur) ;
 *   - relaie les envois vers l'API machine de la plateforme (/api/telemetry/...) avec l'en-tête X-API-Key.
 * Toutes les données envoyées sont marquées « simulées » : la plateforme les affiche « SIMULÉ ».
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SIM_PORT ?? 4100);
const CONFIG_FILE = path.join(DIR, 'config.json');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

let config = { api: 'http://localhost:4000', key: '' };
try { config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch { /* première utilisation */ }
const saveConfig = () => fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => { size += c.length; if (size > 25 * 1024 * 1024) { reject(new Error('trop volumineux')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});

const send = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    // ---- configuration (la clé n'est jamais renvoyée en clair)
    if (url.pathname === '/config' && req.method === 'GET') {
      return send(res, 200, { api: config.api, cle_configuree: !!config.key, indice: config.key ? `${config.key.slice(0, 8)}…${config.key.slice(-4)}` : null });
    }
    if (url.pathname === '/config' && req.method === 'POST') {
      const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (b.api) config.api = String(b.api).replace(/\/$/, '');
      if (b.key) config.key = String(b.key).trim();
      saveConfig();
      return send(res, 200, { ok: true, api: config.api, cle_configuree: !!config.key });
    }
    // ---- test de connexion : la plateforme répond-elle et la clé est-elle acceptée ?
    if (url.pathname === '/test' && req.method === 'GET') {
      const code = url.searchParams.get('code') ?? '';
      try {
        const h = await fetch(`${config.api}/api/health`, { signal: AbortSignal.timeout(5000) });
        if (!h.ok) return send(res, 200, { ok: false, message: `Plateforme : HTTP ${h.status}` });
        if (!config.key) return send(res, 200, { ok: false, message: 'Plateforme joignable, mais aucune clé d\'API saisie.' });
        const r = await fetch(`${config.api}/api/telemetry/fleet`, { headers: { 'X-API-Key': config.key }, signal: AbortSignal.timeout(8000) });
        const t = await r.text();
        if (!r.ok) return send(res, 200, { ok: false, message: `Clé refusée (HTTP ${r.status}) : ${t.slice(0, 200)}` });
        const j = JSON.parse(t);
        const terr = j.territoire ? j.territoire.wilayas.map((w) => w.nom).join(', ') : 'national';
        return send(res, 200, { ok: true, message: `Connexion réussie : clé « ${j.cle} », territoire ${terr}, ${j.drones.length} drone(s).` + (code ? '' : '') });
      } catch (e) {
        return send(res, 200, { ok: false, message: `Plateforme injoignable à ${config.api} (${e.cause?.code ?? e.message})` });
      }
    }
    // ---- relais vers l'API machine de la plateforme
    if (url.pathname.startsWith('/proxy/')) {
      if (!config.key) return send(res, 400, { error: 'Clé d\'API non configurée dans le simulateur' });
      const target = `${config.api}/api/telemetry/${url.pathname.slice('/proxy/'.length)}${url.search}`;
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
      const headers = { 'X-API-Key': config.key };
      for (const h of ['content-type', 'x-timestamp', 'x-simulated']) if (req.headers[h]) headers[h] = req.headers[h];
      try {
        const r = await fetch(target, { method: req.method, headers, body, signal: AbortSignal.timeout(30000) });
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? 'application/json' });
        return res.end(buf);
      } catch (e) {
        return send(res, 502, { error: `Plateforme injoignable (${e.cause?.code ?? e.message})` });
      }
    }
    // ---- fichiers statiques
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const file = path.join(DIR, 'public', path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(path.join(DIR, 'public')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Introuvable'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    send(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`Simulateur de drones : http://localhost:${PORT}`);
  console.log(`Plateforme cible : ${config.api} – clé ${config.key ? 'configurée' : 'NON configurée (à saisir dans la page)'}`);
});
