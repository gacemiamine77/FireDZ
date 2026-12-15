/**
 * Appels HTTP vers les fournisseurs : délai maximal, nouvelles tentatives sur 429/5xx/erreur réseau
 * (respect de l'en-tête Retry-After), espacement minimal entre requêtes par hôte (bonne conduite).
 */
export class ProviderError extends Error {
  constructor(message: string, public status?: number, public retryable = false) {
    super(message);
  }
}

const lastCall = new Map<string, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface FetchOpts extends RequestInit {
  timeoutMs?: number;
  attempts?: number;
  minSpacingMs?: number;
  label?: string;
}

export async function providerFetch(url: string, opts: FetchOpts = {}): Promise<Response> {
  const { timeoutMs = 60_000, attempts = 3, minSpacingMs = 0, label = new URL(url).host, ...init } = opts;
  const host = new URL(url).host;
  let lastErr: ProviderError | null = null;
  for (let i = 0; i < attempts; i++) {
    const wait = (lastCall.get(host) ?? 0) + minSpacingMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall.set(host, Date.now());
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e: any) {
      lastErr = new ProviderError(`${label} : ${e?.cause?.code ?? e?.name ?? 'erreur réseau'} (${e?.message ?? ''})`, undefined, true);
      await sleep(Math.min(30_000, 1000 * 2 ** i));
      continue;
    }
    if (res.ok) return res;
    const body = await res.text().catch(() => '');
    const msg = `${label} : HTTP ${res.status}${body ? ` – ${body.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`;
    if (res.status === 429 || res.status >= 500) {
      lastErr = new ProviderError(msg, res.status, true);
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 120) * 1000 : Math.min(30_000, 1000 * 2 ** i));
      continue;
    }
    throw new ProviderError(msg, res.status, false); // 401/403/404… : inutile de réessayer
  }
  throw lastErr ?? new ProviderError(`${label} : échec`);
}
