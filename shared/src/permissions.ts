import type { Role } from './domain';

export const PERMISSIONS = [
  'alerts.read',
  'alerts.update_status',
  'alerts.assign',
  'missions.propose',
  'missions.validate',
  'missions.record_result',
  'fires.read',
  'fires.manage',
  'resources.read',
  'resources.manage',
  'observations.create',
  'reports.read_personal',
  'settings.manage',
  'users.manage',
  'audit.read',
  'demo.run',
  'imports.run',
  'notices.create',
  'notices.approve',
  'risk.manage',
  'simulations.run',
  'history.edit',
  'connectors.manage',
  'referentiels.manage',
  'safety.manage',
  'units.manage',
  'deployment.propose',
  'deployment.validate',
  'forecasts.manage',
  'data.reset',
  'referentiels.wilaya',
  'drones.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ALL = [...PERMISSIONS];

/** Matrice rôles → permissions. Modifiable ici et vérifiée côté serveur. */
export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  admin_national: ALL,
  responsable_wilaya: [
    'alerts.read', 'alerts.update_status', 'alerts.assign', 'missions.propose', 'missions.validate',
    'missions.record_result', 'fires.read', 'fires.manage', 'resources.read', 'resources.manage',
    'observations.create', 'reports.read_personal', 'audit.read', 'notices.create', 'notices.approve',
    'simulations.run', 'history.edit', 'safety.manage', 'units.manage', 'deployment.propose', 'deployment.validate', 'forecasts.manage', 'referentiels.wilaya', 'drones.manage',
  ],
  operateur_centre: [
    'alerts.read', 'alerts.update_status', 'alerts.assign', 'missions.propose', 'missions.record_result',
    'fires.read', 'fires.manage', 'resources.read', 'observations.create', 'reports.read_personal',
    'imports.run', 'demo.run', 'notices.create', 'simulations.run', 'safety.manage', 'deployment.propose', 'forecasts.manage',
  ],
  agent_forestier: ['alerts.read', 'fires.read', 'resources.read', 'observations.create', 'missions.record_result'],
  // flotte de drones seulement (drones.manage) : ne crée ni stations, ni postes de vigie, ni caméras
  responsable_drones: [
    'alerts.read', 'fires.read', 'resources.read', 'drones.manage', 'missions.propose', 'missions.validate',
    'missions.record_result', 'observations.create',
  ],
  observateur_vigie: ['alerts.read', 'resources.read', 'observations.create'],
  analyste_sig: ['alerts.read', 'fires.read', 'fires.manage', 'resources.read', 'imports.run', 'risk.manage', 'simulations.run', 'history.edit', 'referentiels.manage', 'deployment.propose'],
  expert_scientifique: ['alerts.read', 'fires.read', 'resources.read', 'settings.manage', 'risk.manage', 'simulations.run'],
  // pilote les drones : voit les missions qui lui sont affectées, déclare le décollage, saisit le résultat et les photos
  telepilote: ['alerts.read', 'fires.read', 'resources.read', 'missions.record_result', 'observations.create'],
};

export function hasPermission(role: Role | undefined, perm: Permission): boolean {
  if (!role) return false;
  return ROLE_PERMISSIONS[role]?.includes(perm) ?? false;
}
