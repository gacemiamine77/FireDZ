/**
 * Visibilité des rubriques selon les droits du profil. Ce n'est qu'un reflet de l'interface :
 * chaque donnée est de toute façon filtrée par le serveur (droits ET territoire).
 */
import type { Permission } from '@fdz/shared';

type Can = (p: Permission) => boolean;
const any = (can: Can, ...p: Permission[]) => p.some((x) => can(x));

export const ROUTE_ACCESS: Record<string, (can: Can) => boolean> = {
  '/': (can) => can('alerts.read'),
  '/carte': (can) => can('resources.read'),
  '/prevention': (can) => any(can, 'deployment.propose', 'deployment.validate', 'units.manage', 'risk.manage'),
  '/eclosion': (can) => any(can, 'risk.manage', 'forecasts.manage', 'deployment.propose', 'settings.manage'),
  '/previsions': (can) => any(can, 'forecasts.manage', 'risk.manage', 'settings.manage', 'deployment.propose'),
  '/risque': (can) => any(can, 'risk.manage', 'settings.manage'),
  '/alertes': (can) => can('alerts.read'),
  '/satellites': (can) => any(can, 'alerts.update_status', 'imports.run', 'connectors.manage'),
  '/suivi': (can) => can('fires.read'),
  '/incendies': (can) => can('fires.read'),
  '/moyens': (can) => can('resources.read'),
  '/consignes': (can) => any(can, 'notices.create', 'notices.approve', 'safety.manage'),
  '/admin': (can) => ADMIN_TABS.some((t) => t.visible(can)),
};

export const ADMIN_TABS: { key: string; label: string; visible: (can: Can) => boolean }[] = [
  { key: 'supervision', label: 'Supervision et démonstration', visible: (can) => any(can, 'settings.manage', 'demo.run') },
  { key: 'moteurs', label: 'Moteurs scientifiques', visible: (can) => any(can, 'settings.manage', 'risk.manage') },
  { key: 'referentiels', label: 'Référentiels et relief', visible: (can) => can('referentiels.manage') || can('referentiels.wilaya') },
  { key: 'donnees', label: 'Sauvegarde et réinitialisation', visible: (can) => can('data.reset') },
  { key: 'combustibles', label: 'Carte des combustibles', visible: (can) => can('referentiels.manage') || can('risk.manage') },
  { key: 'cles', label: 'Clés d\'API', visible: (can) => can('connectors.manage') },
  { key: 'settings', label: 'Paramètres du score', visible: (can) => can('settings.manage') },
  { key: 'rules', label: 'Règles d\'alerte', visible: (can) => can('settings.manage') },
  { key: 'users', label: 'Utilisateurs', visible: (can) => can('users.manage') },
  { key: 'audit', label: 'Journal d\'audit', visible: (can) => can('audit.read') },
];

/** Rubrique de départ : la première autorisée (un agent sans tableau de bord arrive sur les alertes, etc.). */
export function homeFor(can: Can) {
  return Object.keys(ROUTE_ACCESS).find((p) => ROUTE_ACCESS[p](can)) ?? '/carte';
}
export function canAccess(path: string, can: Can) {
  const key = '/' + (path.split('/')[1] ?? '');
  const rule = ROUTE_ACCESS[key === '/' ? '/' : key];
  return rule ? rule(can) : true;
}
