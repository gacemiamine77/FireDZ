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
  return handle<T>(res.status, res.statusText, await res.text(), !!token);
}

/** Réponse non JSON (page d'erreur de l'hébergeur, coupure) : message lisible au lieu d'une erreur d'analyse. */
function handle<T>(status: number, statusText: string, text: string, hadToken: boolean): T {
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch {
    if (status >= 200 && status < 300) throw new ApiError(status, 'Réponse illisible du serveur');
    data = { error: `${HTTP_HINT[status] ?? `Erreur ${status} ${statusText}`}` };
  }
  if (status < 200 || status >= 300) {
    if (status === 401 && hadToken) { setToken(null); window.dispatchEvent(new Event('fdz:logout')); }
    const details = Array.isArray(data?.details) ? data.details.map((d: any) => `${d.path?.join('.') ?? ''} ${d.message}`).join(' ; ') : '';
    throw new ApiError(status, `${data?.error ?? statusText}${details ? ` (${details})` : ''}`, data?.details);
  }
  return data as T;
}

const HTTP_HINT: Record<number, string> = {
  413: 'Fichier trop volumineux pour le serveur',
  502: 'Le serveur ne répond pas pour l\'instant (redémarrage ou mise en veille de l\'hébergeur) : réessayer dans une minute',
  503: 'Service momentanément indisponible : réessayer dans une minute',
  504: 'Le serveur a mis trop de temps à répondre',
};

/** Envoi d'un formulaire avec suivi de la progression de l'envoi (gros fichiers). */
export function uploadForm<T = any>(path: string, form: FormData, onProgress: (sentRatio: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${path}`);
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.upload.onload = () => onProgress(1);
    xhr.onload = () => { try { resolve(handle<T>(xhr.status, xhr.statusText, xhr.responseText, !!token)); } catch (e) { reject(e); } };
    xhr.onerror = () => reject(new ApiError(0, 'Connexion interrompue pendant l\'envoi (réseau ou serveur) : rien n\'a été enregistré, réessayer'));
    xhr.ontimeout = () => reject(new ApiError(0, 'Délai dépassé'));
    xhr.send(form);
  });
}

/** Récupère un média protégé (photo) en blob URL. */
export async function protectedMediaUrl(path: string) {
  const res = await fetch(`/api${path}`, { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!res.ok) throw new ApiError(res.status, 'Média indisponible');
  return URL.createObjectURL(await res.blob());
}
