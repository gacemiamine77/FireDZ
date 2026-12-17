/**
 * Une seule base de code, cinq applications Android distinctes selon APP_PROFILE :
 *   citizen | forest-agent | lookout | drone-operator | management
 * Exemple : APP_PROFILE=lookout npx expo start
 */
import type { ConfigContext, ExpoConfig } from 'expo/config';
// Table des profils partagée avec le backend et le web (shared/data/mobile_profiles.json)
const MOBILE_PROFILES = require('../shared/data/mobile_profiles.json') as Record<string, { name: string; androidPackage: string; color: string }>;
type MobileProfile = string;

// Réglages de compilation : variables d'environnement, sinon mobile/compilation.json (écrit par construire-apk.bat,
// pour qu'un build lancé depuis Android Studio reprenne le même profil et la même adresse de serveur).
let saved: { profile?: string; apiUrl?: string; allowHttp?: boolean; configPin?: string } = {};
try { saved = require('./compilation.json'); } catch { /* absent : valeurs par défaut */ }
const profile = (process.env.APP_PROFILE ?? saved.profile ?? 'citizen') as MobileProfile;
const apiUrl = process.env.API_URL ?? saved.apiUrl ?? 'http://10.0.2.2:4000'; // 10.0.2.2 = machine hôte depuis l'émulateur Android
const allowHttp = process.env.ALLOW_HTTP ? process.env.ALLOW_HTTP === '1' : saved.allowHttp ?? apiUrl.startsWith('http://');
if (!MOBILE_PROFILES[profile]) throw new Error(`APP_PROFILE inconnu : ${profile}`);
const p = MOBILE_PROFILES[profile];
// Icône propre à chaque application (dessinée par scripts/dessiner_icones.py) : flamme, agent, vigie, drone, bouclier
const ICONS = `./assets/profils/${profile}`;

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: p.name,
  slug: `feux-algerie-${profile}`,
  version: '0.10.0',
  orientation: 'portrait',
  icon: `${ICONS}/icon.png`,
  userInterfaceStyle: 'light',
  android: {
    package: p.androidPackage,
    versionCode: 10,
    adaptiveIcon: { foregroundImage: `${ICONS}/adaptive-foreground.png`, monochromeImage: `${ICONS}/adaptive-monochrome.png`, backgroundColor: p.color },
    // Localisation uniquement au premier plan (jamais en arrière-plan pour les citoyens)
    permissions: ['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'CAMERA', 'POST_NOTIFICATIONS'],
    blockedPermissions: ['ACCESS_BACKGROUND_LOCATION', 'RECORD_AUDIO'],
  },
  plugins: [
    ['expo-location', { locationWhenInUsePermission: 'Votre position est utilisée uniquement, à votre demande, pour localiser un signalement ou vérifier sur votre téléphone si vous êtes dans une zone de consigne. Elle n\'est jamais suivie en continu.' }],
    ['expo-image-picker', { cameraPermission: 'L\'appareil photo permet de joindre une photographie au signalement.' }],
    ['expo-notifications', { color: p.color, icon: `${ICONS}/notification.png` }],
    'expo-sqlite',
    'expo-secure-store',
    'expo-localization',
    // http:// en clair interdit par Android dans les builds release : autorisé seulement pour une adresse http:// (essais sur réseau local)
    ['expo-build-properties', { android: { usesCleartextTraffic: allowHttp } }],
    './plugins/withReleaseSigning',
    ['./plugins/withSplashProfil', { image: `${ICONS}/adaptive-foreground.png`, color: p.color }],
  ],
  extra: {
    profile,
    color: p.color,
    apiUrl,
    allowHttp,
    // Code permettant de changer l'adresse du serveur dans l'application citoyenne (vide = impossible pour le public)
    configPin: process.env.CONFIG_PIN ?? saved.configPin ?? '',
    eas: { projectId: process.env.EAS_PROJECT_ID },
  },
});
