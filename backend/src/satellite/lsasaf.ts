/**
 * Client du serveur de données LSA SAF (produit MTG FRP-Pixel, LSA-509 « MTFRPPixel »).
 * Le produit n'est PAS distribué par le Data Store EUMETSAT : il est servi par la LSA SAF (IPMA) via HTTPS
 * avec authentification Basic (compte LSA SAF). L'arborescence exacte du produit MTG n'a pas pu être vérifiée :
 * le chemin (LSASAF_FRP_PATH, variables {YYYY} {MM} {DD}) et le motif des noms de fichiers (LSASAF_FRP_FILE_REGEX)
 * sont paramétrables. La date de publication est lue dans la colonne « Last modified » de l'index si présente,
 * sinon elle reste inconnue (le délai de publication n'est alors pas calculé, jamais estimé).
 */
import { config } from '../config';
import { getCredentials } from './credentials';
import { providerFetch, ProviderError } from './http';

export interface ListedFile {
  name: string;
  url: string;
  lastModified: Date | null;
  sizeText: string | null;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function dirUrl(day: Date) {
  const p = config.lsasaf.pathTemplate
    .replace('{YYYY}', String(day.getUTCFullYear()))
    .replace('{MM}', pad(day.getUTCMonth() + 1))
    .replace('{DD}', pad(day.getUTCDate()));
  return `${config.lsasaf.baseUrl}/${p.replace(/^\//, '')}`;
}

async function auth() {
  const c = await getCredentials('LSA_SAF');
  if (!c) throw new ProviderError('Identifiants LSA SAF non configurés');
  return 'Basic ' + Buffer.from(`${c.username}:${c.password}`).toString('base64');
}

/** Analyse un index HTML de type Apache/nginx : liens + date de modification éventuelle sur la même ligne. */
export function parseIndex(html: string, base: string, re: RegExp): ListedFile[] {
  const out: ListedFile[] = [];
  const seen = new Set<string>();
  for (const line of html.split(/\r?\n|<tr/i)) {
    const m = /href="([^"?#]+)"/i.exec(line);
    if (!m) continue;
    const name = decodeURIComponent(m[1].split('/').pop() ?? '');
    if (!name || seen.has(name) || !re.test(name)) continue;
    seen.add(name);
    const text = line.replace(/<[^>]+>/g, ' ');
    const d = /(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?)|(\d{2}-[A-Za-z]{3}-\d{4} \d{2}:\d{2})/.exec(text);
    let lastModified: Date | null = null;
    if (d) {
      const t = Date.parse((d[1] ? d[1].replace(' ', 'T') : d[2].replace(/-/g, ' ')) + (d[1] ? 'Z' : ' UTC'));
      lastModified = Number.isNaN(t) ? null : new Date(t);
    }
    const size = /\s(\d+(?:\.\d+)?[KMG]?)\s*$/.exec(text.trim());
    out.push({ name, url: new URL(m[1], base.endsWith('/') ? base : base + '/').toString(), lastModified, sizeText: size?.[1] ?? null });
  }
  return out;
}

export async function listFiles(day: Date): Promise<ListedFile[]> {
  const url = dirUrl(day);
  let res: Response;
  try {
    res = await providerFetch(url, { headers: { Authorization: await auth() }, label: 'LSA SAF index', attempts: 2 });
  } catch (e: any) {
    if (e instanceof ProviderError && e.status === 404) return []; // répertoire du jour pas encore créé
    throw e;
  }
  return parseIndex(await res.text(), url, new RegExp(config.lsasaf.fileRegex));
}

export async function downloadFile(f: ListedFile): Promise<Buffer> {
  const res = await providerFetch(f.url, { headers: { Authorization: await auth() }, label: 'LSA SAF téléchargement', timeoutMs: 120_000 });
  return Buffer.from(await res.arrayBuffer());
}

export async function testLsasaf() {
  const files = await listFiles(new Date());
  return `Accès au serveur LSA SAF : ${files.length} fichier(s) FRP-Pixel listé(s) aujourd'hui (${dirUrl(new Date())}).`;
}
