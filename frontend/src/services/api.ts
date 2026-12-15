/** Client HTTP de l'API. Le jeton JWT est conservé en sessionStorage (fermé avec l'onglet). */
const TOKEN_KEY = 'fdz.token';

export function getToken() {
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}
export function setToken(t: string | null) {
  try { t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY); } catch { /* stockage indisponible */ }
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public details?: unknown) { super(message); }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; form?: FormData; params?: Record<string, any> } = {}): Promise<T> {
  const qs = opts.params
    ? '?' + new URLSearchParams(Object.entries(opts.params).filter(([, v]) => v !== undefined && v !== '' && v !== null).map(([k, v]) => [k, String(v)])).toString()
    : '';
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`/api${path}${qs}`, {
    method: opts.method ?? (opts.body !== undefined || opts.form ? 'POST' : 'GET'),
    headers,
    body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    if (res.status === 401 && token) { setToken(null); window.dispatchEvent(new Event('fdz:logout')); }
    const details = Array.isArray(data?.details) ? data.details.map((d: any) => `${d.path?.join('.') ?? ''} ${d.message}`).join(' ; ') : '';
    throw new ApiError(res.status, `${data?.error ?? res.statusText}${details ? ` (${details})` : ''}`, data?.details);
  }
  return data as T;
}

/** Récupère un média protégé (photo) en blob URL. */
export async function protectedMediaUrl(path: string) {
  const res = await fetch(`/api${path}`, { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!res.ok) throw new ApiError(res.status, 'Média indisponible');
  return URL.createObjectURL(await res.blob());
}
