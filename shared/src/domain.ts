/**
 * Types et énumérations du domaine, partagés par le backend, le frontend
 * et (à terme) les applications mobiles. Les valeurs correspondent
 * exactement aux types ENUM de la base PostgreSQL (migration 001).
 */

export const ALERT_STATUSES = [
  'nouvelle',
  'attente_verification',
  'en_verification',
  'confirmee',
  'non_confirmee',
  'faux_signalement',
  'incendie_actif',
  'incendie_maitrise',
  'cloturee',
] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

export const ALERT_STATUS_LABELS: Record<AlertStatus, { fr: string; ar: string }> = {
  nouvelle: { fr: 'Nouvelle', ar: 'جديد' },
  attente_verification: { fr: 'En attente de vérification', ar: 'في انتظار التحقق' },
  en_verification: { fr: 'En cours de vérification', ar: 'قيد التحقق' },
  confirmee: { fr: 'Confirmée', ar: 'مؤكد' },
  non_confirmee: { fr: 'Non confirmée', ar: 'غير مؤكد' },
  faux_signalement: { fr: 'Faux signalement', ar: 'بلاغ كاذب' },
  incendie_actif: { fr: 'Incendie actif', ar: 'حريق نشط' },
  incendie_maitrise: { fr: 'Incendie maîtrisé', ar: 'حريق تمت السيطرة عليه' },
  cloturee: { fr: 'Clôturée', ar: 'مغلق' },
};

/** Transitions de statut autorisées (machine à états). */
export const ALERT_TRANSITIONS: Record<AlertStatus, AlertStatus[]> = {
  nouvelle: ['attente_verification', 'en_verification', 'confirmee', 'non_confirmee', 'faux_signalement'],
  attente_verification: ['en_verification', 'confirmee', 'non_confirmee', 'faux_signalement'],
  en_verification: ['confirmee', 'non_confirmee', 'faux_signalement', 'attente_verification'],
  confirmee: ['incendie_actif', 'cloturee'],
  non_confirmee: ['attente_verification', 'cloturee'],
  faux_signalement: ['cloturee'],
  incendie_actif: ['incendie_maitrise'],
  incendie_maitrise: ['incendie_actif', 'cloturee'],
  cloturee: [],
};

/** Statuts considérés comme « ouverts » pour la corrélation. */
export const OPEN_ALERT_STATUSES: AlertStatus[] = [
  'nouvelle',
  'attente_verification',
  'en_verification',
  'confirmee',
  'incendie_actif',
];

export const SOURCE_TYPES = [
  'satellite_viirs',
  'satellite_modis',
  'satellite_autre',
  'satellite_mtg',
  'camera_thermique',
  'camera_visible',
  'drone',
  'vigie',
  'station',
  'citoyen',
  'ia',
  'agent_forestier',
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const SOURCE_LABELS: Record<SourceType, string> = {
  satellite_viirs: 'Satellite VIIRS',
  satellite_modis: 'Satellite MODIS',
  satellite_autre: 'Satellite (autre)',
  satellite_mtg: 'Satellite MTG (géostationnaire)',
  camera_thermique: 'Caméra thermique',
  camera_visible: 'Caméra visible',
  drone: 'Drone',
  vigie: 'Poste de vigie',
  station: 'Station de surveillance',
  citoyen: 'Signalement public',
  ia: 'Détection IA',
  agent_forestier: 'Agent forestier',
};

export const PRIORITY_LEVELS = ['basse', 'moyenne', 'haute', 'critique'] as const;
export type PriorityLevel = (typeof PRIORITY_LEVELS)[number];

export const MISSION_STATUSES = ['proposee', 'validee', 'en_cours', 'terminee', 'annulee', 'rejetee'] as const;
export type MissionStatus = (typeof MISSION_STATUSES)[number];

export const RESOURCE_STATUSES = ['operationnel', 'disponible', 'en_mission', 'maintenance', 'hors_service', 'hors_ligne'] as const;
export type ResourceStatus = (typeof RESOURCE_STATUSES)[number];

export const STATION_TYPES = ['onm_fixe', 'mobile', 'locale'] as const;
export type StationType = (typeof STATION_TYPES)[number];

export const ROLES = [
  'admin_national',
  'responsable_wilaya',
  'operateur_centre',
  'agent_forestier',
  'responsable_drones',
  'observateur_vigie',
  'analyste_sig',
  'expert_scientifique',
  'telepilote',
] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  admin_national: 'Administrateur national',
  responsable_wilaya: 'Responsable de wilaya',
  operateur_centre: 'Opérateur du centre de surveillance',
  agent_forestier: 'Agent forestier',
  responsable_drones: 'Responsable des drones',
  observateur_vigie: 'Observateur de poste de vigie',
  analyste_sig: 'Analyste SIG',
  expert_scientifique: 'Expert scientifique',
  telepilote: 'Télépilote de drone',
};

export interface ScoreComponent {
  key: string;
  label: string;
  value: number; // 0..1
  weight: number;
  contribution: number; // points sur 100
  explanation: string;
}

export interface ScoreBreakdown {
  total: number;
  level: PriorityLevel;
  components: ScoreComponent[];
  rules: { ruleId: number; name: string; boost: number }[];
  computedAt: string;
}

export interface GeoPoint {
  lon: number;
  lat: number;
}
