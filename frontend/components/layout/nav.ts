import type { IconName } from '../ui/Icon';

export interface NavLink {
  href: string;
  label: string;
  icon: IconName;
  /** Other path prefixes that light this item. */
  also?: string[];
  /** Paths under this item that belong to another one. */
  except?: string[];
}

export const PRIMARY_NAV: NavLink[] = [
  { href: '/', label: 'Matches', icon: 'live', also: ['/matches', '/venues'] },
  { href: '/series', label: 'Series', icon: 'trophy' },
  { href: '/rankings', label: 'Rankings', icon: 'rankings' },
  { href: '/records', label: 'Records', icon: 'signal' },
  { href: '/fixtures', label: 'Fixtures', icon: 'calendar' },
  { href: '/teams', label: 'Teams', icon: 'teams' },
  { href: '/players/compare', label: 'Compare', icon: 'compare' },
];

export function isActive(pathname: string, link: NavLink): boolean {
  const hit = (p: string) => (p === '/' ? pathname === '/' : pathname === p || pathname.startsWith(`${p}/`));
  if ((link.except ?? []).some(hit)) return false;
  return hit(link.href) || (link.also ?? []).some(hit);
}
