import { Router } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { hasPermission, PERMISSIONS } from '@fdz/shared';
import { ah, HttpError, parse } from '../api/http';
import { one } from '../database/pool';
import { requireAuth, signToken } from '../middleware/auth';
import { audit } from '../services/audit';

export const authRouter = Router();

const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });

authRouter.post(
  '/login',
  loginLimiter,
  ah(async (req, res) => {
    const { email, password } = parse(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
    const u = await one('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
    if (!u || !u.active || !(await bcrypt.compare(password, u.password_hash))) {
      await audit(req, 'auth.login_failed', 'user', null, { email });
      throw new HttpError(401, 'Identifiants incorrects');
    }
    await one('UPDATE users SET last_login_at = now() WHERE id = $1', [u.id]);
    const user = { id: u.id, email: u.email, role: u.role, fullName: u.full_name, wilayaCode: u.wilaya_code };
    req.user = user;
    await audit(req, 'auth.login', 'user', u.id);
    const { describeTerritory } = await import('../services/territory');
    res.json({ token: signToken(user), user, permissions: PERMISSIONS.filter((p) => hasPermission(u.role, p)),
      territoire: await describeTerritory({ role: u.role, wilayaCode: u.wilaya_code, territoire: u.territoire }) });
  }),
);

authRouter.get(
  '/me',
  requireAuth,
  ah(async (req, res) => {
    const { describeTerritory, territoryProfile } = await import('../services/territory');
    res.json({ user: req.user, permissions: PERMISSIONS.filter((p) => hasPermission(req.user!.role, p)), territoire: await describeTerritory(await territoryProfile(req)) });
  }),
);
