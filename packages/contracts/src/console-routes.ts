export const CONSOLE_ROUTES = {
  webhookSettings: '/p/$projectId/settings/webhooks',
  case: '/p/$projectId/cases/$caseId',
} as const;

export function webhookSettingsPath(projectId: string) {
  return CONSOLE_ROUTES.webhookSettings.replace('$projectId', encodeURIComponent(projectId));
}

/** Opaque ids only: a link never carries a customer, a ticket or a record. */
export function casePath(projectId: string, caseId: string) {
  return CONSOLE_ROUTES.case.replace('$projectId', encodeURIComponent(projectId)).replace('$caseId', encodeURIComponent(caseId));
}
