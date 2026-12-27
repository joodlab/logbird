import {
  BellIcon,
  BookmarkIcon,
  Building2Icon,
  CogIcon,
  LayoutDashboardIcon,
  LifeBuoyIcon,
  ListTreeIcon,
  type LucideIcon,
  PackageIcon,
  Rows3Icon,
  SettingsIcon,
  UserIcon,
} from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  exact?: boolean;
  keywords?: string;
}

/**
 * Project navigation, shared by the sidebar and the command palette. Setup is deliberately not here: while it is
 * incomplete the sidebar footer shows "Finish setup n/m"; afterwards it lives under Settings → General and ⌘K.
 *
 * Every item is for every member, Cases and Alerts included: the server decides which cases a member may open, and
 * members read and acknowledge alerts while owners and admins manage the rules.
 */
export const PROJECT_NAV: { group: string | null; items: NavItem[] }[] = [
  {
    group: null,
    items: [
      { to: '/p/$projectId', label: 'Overview', icon: LayoutDashboardIcon, exact: true, keywords: 'dashboard home kpi' },
      { to: '/p/$projectId/events', label: 'Explorer', icon: Rows3Icon, keywords: 'events search logs query' },
      { to: '/p/$projectId/cases', label: 'Cases', icon: LifeBuoyIcon, keywords: 'support tickets customers investigations' },
      { to: '/p/$projectId/alerts', label: 'Alerts', icon: BellIcon, keywords: 'rules incidents notifications capture health' },
    ],
  },
  {
    group: 'Follow',
    items: [
      { to: '/p/$projectId/actors', label: 'Actors', icon: UserIcon, keywords: 'users people who' },
      { to: '/p/$projectId/tenants', label: 'Tenants', icon: Building2Icon, keywords: 'customers accounts businesses' },
      { to: '/p/$projectId/workers', label: 'Executors', icon: CogIcon, keywords: 'workers jobs queues cron schedulers webhooks api' },
      { to: '/p/$projectId/records', label: 'Records', icon: PackageIcon, keywords: 'targets objects' },
    ],
  },
  {
    group: 'Data',
    items: [
      { to: '/p/$projectId/views', label: 'Saved views', icon: BookmarkIcon, keywords: 'views bookmarks filters' },
      { to: '/p/$projectId/fields', label: 'Fields', icon: ListTreeIcon, keywords: 'schema conformance attributes' },
    ],
  },
  {
    group: 'Project',
    items: [{ to: '/p/$projectId/settings', label: 'Project settings', icon: SettingsIcon, keywords: 'settings retention keys danger general' }],
  },
];
