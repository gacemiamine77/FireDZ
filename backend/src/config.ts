import path from 'node:path';

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 4000),
  databaseUrl: env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/fire_dz',
  jwtSecret: env.JWT_SECRET ?? 'dev-only-secret',
  jwtExpiresIn: env.JWT_EXPIRES_IN ?? '12h',
  corsOrigin: (env.CORS_ORIGIN ?? 'http://localhost:5173').split(',').map((s) => s.trim()),
  uploadDir: path.resolve(env.UPLOAD_DIR ?? './uploads'),
  backupDir: path.resolve(env.BACKUP_DIR ?? './backups'), // sauvegardes de la base (sur Render : disque éphémère, les TÉLÉCHARGER)
  ipHashSalt: env.IP_HASH_SALT ?? 'dev-salt',
  demoMode: (env.DEMO_MODE ?? 'true') === 'true',
  scheduler: {
    enabled: (env.SCHEDULER_ENABLED ?? 'true') === 'true',
    intervalMinutes: Number(env.SCHEDULER_INTERVAL_MINUTES ?? 15),
  },
  firms: {
    apiUrl: (env.FIRMS_API_URL ?? 'https://firms.modaps.eosdis.nasa.gov').replace(/\/$/, ''),
    mapKey: env.FIRMS_MAP_KEY ?? '',
    sources: (env.FIRMS_SOURCES ?? 'VIIRS_SNPP_NRT,VIIRS_NOAA20_NRT,VIIRS_NOAA21_NRT,MODIS_NRT').split(',').map((s) => s.trim()).filter(Boolean),
    bbox: env.FIRMS_BBOX ?? '-8.7,18.9,12.0,37.2',
  },
  /** EUMETSAT Data Store (API officielle : jeton OAuth2 client_credentials, recherche OpenSearch, téléchargement). */
  eumetsat: {
    apiUrl: (env.EUMETSAT_API_URL ?? 'https://api.eumetsat.int').replace(/\/$/, ''),
    consumerKey: env.EUMETSAT_CONSUMER_KEY ?? '',
    consumerSecret: env.EUMETSAT_CONSUMER_SECRET ?? '',
    firCollection: env.EUMETSAT_FIR_COLLECTION ?? 'EO:EUM:DAT:0682',
    minRequestSpacingMs: Number(env.EUMETSAT_MIN_SPACING_MS ?? 1000),
  },
  /** Serveur de données LSA SAF (compte distinct, identifiant + mot de passe). Chemin MTG à confirmer sur le serveur. */
  lsasaf: {
    baseUrl: (env.LSASAF_BASE_URL ?? 'https://datalsasaf.lsasvcs.ipma.pt').replace(/\/$/, ''),
    username: env.LSASAF_USERNAME ?? '',
    password: env.LSASAF_PASSWORD ?? '',
    pathTemplate: env.LSASAF_FRP_PATH ?? 'PRODUCTS/MTG/MTFRPPixel/NETCDF/{YYYY}/{MM}/{DD}/',
    fileRegex: env.LSASAF_FRP_FILE_REGEX ?? 'FRP.*\\.(nc|h5|hdf5)(\\.bz2)?$',
  },
  satellite: {
    pollerEnabled: (env.SATELLITE_POLLER_ENABLED ?? env.SCHEDULER_ENABLED ?? 'true') === 'true',
    tickSeconds: Number(env.SATELLITE_TICK_SECONDS ?? 60),
    bbox: (env.SATELLITE_BBOX ?? '-8.7,18.9,12.0,37.2').split(',').map(Number) as [number, number, number, number],
  },
  /** Clé de chiffrement des identifiants saisis dans l'interface (AES-256-GCM). Sans elle, seules les variables d'environnement sont utilisables. */
  credentialsKey: env.CREDENTIALS_KEY ?? '',
  onm: { url: env.ONM_API_URL ?? '', token: env.ONM_API_TOKEN ?? '' },
  openMeteo: { apiKey: env.OPEN_METEO_API_KEY ?? '' }, // clé seulement pour l'offre commerciale
  smtpUrl: env.SMTP_URL ?? '',
  sms: { url: env.SMS_PROVIDER_URL ?? '', token: env.SMS_PROVIDER_TOKEN ?? '' },
};

if (env.NODE_ENV === 'production' && config.jwtSecret.length < 32) {
  throw new Error('JWT_SECRET doit contenir au moins 32 caractères en production.');
}
