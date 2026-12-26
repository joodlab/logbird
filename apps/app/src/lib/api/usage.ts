import { routes, workspaceUsageSchema } from '@logbird/contracts';
import { queryOptions } from '@tanstack/react-query';
import { send } from './lifecycle';
import { shouldRetry } from './queries';

/** One UTC month of a workspace's usage (owners only). Without `month`: the current one, by the server's clock. */
export const usageQuery = (workspaceId: string, month?: string) =>
  queryOptions({
    queryKey: ['workspace-usage', workspaceId, month ?? null] as const,
    queryFn: ({ signal }) =>
      send(workspaceUsageSchema, 'GET', `${routes.workspaceUsage.path}${month ? `?month=${encodeURIComponent(month)}` : ''}`, { signal }),
    retry: shouldRetry,
  });
