import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Permission, Role } from '@fdz/shared';
import { api, getToken, setToken } from './api';

export interface User { id: string; email: string; role: Role; fullName: string; wilayaCode: number | null }
/** Territoire de visibilité calculé par le serveur (null = national). */
export interface Territory { mode: 'national' | 'wilaya' | 'wilaya_voisines'; libelle: string; wilaya_rattachement: number | null;
  wilayas: { code: number; nom: string; principale: boolean }[] | null; bbox: [number, number, number, number] | null }
interface AuthCtx {
  user: User | null;
  territory: Territory | null;
  permissions: Permission[];
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
  can: (p: Permission) => boolean;
}

const Ctx = createContext<AuthCtx>(null as any);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [territory, setTerritory] = useState<Territory | null>(null);
  const [loading, setLoading] = useState(!!getToken());

  useEffect(() => {
    if (!getToken()) return;
    api('/auth/me')
      .then((r) => { setUser(r.user); setPermissions(r.permissions); setTerritory(r.territoire ?? null); })
      .catch(() => setToken(null))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    const h = () => { setUser(null); setPermissions([]); setTerritory(null); };
    window.addEventListener('fdz:logout', h);
    return () => window.removeEventListener('fdz:logout', h);
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const r = await api('/auth/login', { body: { email, password } });
    setToken(r.token);
    setUser(r.user);
    setPermissions(r.permissions);
    setTerritory(r.territoire ?? null);
  }, []);

  const logout = useCallback(() => { setToken(null); setUser(null); setPermissions([]); setTerritory(null); }, []);
  const can = useCallback((p: Permission) => permissions.includes(p), [permissions]);

  return <Ctx.Provider value={{ user, territory, permissions, loading, login, logout, can }}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);

/** Liste de wilayas restreinte au territoire de l'utilisateur (toutes si national). */
export function useTerritoryFilter() {
  const { territory } = useAuth();
  const codes = territory?.wilayas?.map((w) => w.code) ?? null;
  return <T extends { code: number | string }>(list: T[] | null | undefined): T[] => (list ?? []).filter((w) => !codes || codes.includes(Number(w.code)));
}
