/**
 * Client EUMETSAT Data Store (API officielle, d'après la bibliothèque eumdac d'EUMETSAT) :
 *  - jeton : POST {api}/token, authentification Basic consumer_key:consumer_secret, grant_type=client_credentials ;
 *  - recherche : GET {api}/data/search-products/1.0.0/os?format=json&pi=<collection>&dtstart=…&sort=…
 *    (réponse GeoJSON ; properties.date = « début/fin » d'acquisition, properties.updated = publication) ;
 *  - téléchargement : GET {api}/data/download/1.0.0/collections/<collection>/products/<id> (archive ZIP).
 * Non testé contre le service réel depuis l'environnement de développement (réseau restreint) :
 * testé contre un serveur simulé reproduisant ces formats (backend/tests/satellite.test.ts).
 */
import { config } from '../config';
import { getCredentials } from './credentials';
import { providerFetch, ProviderError } from './http';

let tokenCache: { token: string; expires: number; key: string } | null = null;

export function resetTokenCache() {
  tokenCache = null;
}

export async function eumetsatToken(): Promise<string> {
  const cred = await getCredentials('EUMETSAT');
  if (!cred) throw new ProviderError('Identifiants EUMETSAT non configurés');
  if (tokenCache && tokenCache.key === cred.consumerKey && tokenCache.expires > Date.now() + 60_000) return tokenCache.token;
  const res = await providerFetch(`${config.eumetsat.apiUrl}/token`, {
    method: 'POST',
    label: 'EUMETSAT jeton',
    attempts: 2,
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${cred.consumerKey}:${cred.consumerSecret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  const j: any = await res.json();
  if (!j.access_token) throw new ProviderError('EUMETSAT : réponse de jeton sans access_token');
  tokenCache = { token: j.access_token, expires: Date.now() + Number(j.expires_in ?? 3600) * 1000, key: cred.consumerKey };
  return j.access_token;
}

export interface DsProduct {
  id: string;
  sensingStart: Date | null;
  sensingEnd: Date | null;
  publishedAt: Date | null;
  sizeKb: number | null;
}

function toProduct(f: any): DsProduct {
  const p = f.properties ?? {};
  const [s, e] = String(p.date ?? '').split('/');
  const d = (x?: string) => (x && !Number.isNaN(Date.parse(x)) ? new Date(x) : null);
  return {
    id: String(f.id ?? p.identifier),
    sensingStart: d(s),
    sensingEnd: d(e),
    publishedAt: d(p.updated ?? p.published ?? p.publicationDate),
    sizeKb: Number(p.productInformation?.size) || null,
  };
}

/**
 * Produits PUBLIÉS après `publishedAfter` (curseur de publication, tri ascendant « publicationDate,,1 » comme eumdac).
 * Le curseur porte sur la publication et non sur l'acquisition : un produit publié en retard n'est pas manqué.
 * `sensingAfter` borne en plus la date d'acquisition (évite de rapatrier un historique trop ancien au démarrage).
 */
export async function searchProducts(collection: string, publishedAfter: Date, sensingAfter: Date, max = 50): Promise<{ total: number; products: DsProduct[] }> {
  const token = await eumetsatToken();
  const [w, s, e, n] = config.satellite.bbox;
  const params = new URLSearchParams({
    format: 'json', pi: collection, si: '0', c: String(max),
    publication: `[${publishedAfter.toISOString()}`, dtstart: sensingAfter.toISOString(),
    bbox: `${w},${s},${e},${n}`, sort: 'publicationDate,,1',
  });
  const res = await providerFetch(`${config.eumetsat.apiUrl}/data/search-products/1.0.0/os?${params}`, {
    headers: { Authorization: `Bearer ${token}` }, label: 'EUMETSAT recherche', minSpacingMs: config.eumetsat.minRequestSpacingMs,
  });
  const j: any = await res.json();
  if (!Array.isArray(j.features)) throw new ProviderError('EUMETSAT : réponse de recherche inattendue (features absent)');
  return { total: Number(j.totalResults ?? j.features.length), products: j.features.map(toProduct) };
}

/** Dernier produit publié dans la collection (contrôle de disponibilité). */
export async function latestProduct(collection: string): Promise<DsProduct | null> {
  const token = await eumetsatToken();
  const params = new URLSearchParams({ format: 'json', pi: collection, si: '0', c: '1', sort: 'publicationDate,,0',
    publication: `[${new Date(Date.now() - 24 * 3600_000).toISOString()}` });
  const res = await providerFetch(`${config.eumetsat.apiUrl}/data/search-products/1.0.0/os?${params}`, {
    headers: { Authorization: `Bearer ${token}` }, label: 'EUMETSAT disponibilité', minSpacingMs: config.eumetsat.minRequestSpacingMs,
  });
  const j: any = await res.json();
  return j.features?.length ? toProduct(j.features[0]) : null;
}

export async function downloadProduct(collection: string, id: string): Promise<{ data: Buffer; fileName: string }> {
  const token = await eumetsatToken();
  const res = await providerFetch(
    `${config.eumetsat.apiUrl}/data/download/1.0.0/collections/${encodeURIComponent(collection)}/products/${encodeURIComponent(id)}`,
    { headers: { Authorization: `Bearer ${token}` }, label: 'EUMETSAT téléchargement', timeoutMs: 180_000, minSpacingMs: config.eumetsat.minRequestSpacingMs },
  );
  const cd = res.headers.get('content-disposition') ?? '';
  const m = /filename="?([^";]+)"?/.exec(cd);
  return { data: Buffer.from(await res.arrayBuffer()), fileName: m?.[1] ?? `${id}.zip` };
}

/** Test des identifiants : obtention d'un jeton. */
export async function testEumetsat() {
  resetTokenCache();
  await eumetsatToken();
  return 'Jeton EUMETSAT obtenu.';
}
