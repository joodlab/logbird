import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { DeleteWorkspaceSection } from '@/components/lifecycle/delete-workspace';
import { ExportWorkspaceSection } from '@/components/lifecycle/export-workspace';
import { UsageSection } from '@/components/usage/usage-section';
import { hasRole } from '@/lib/organization';

/** /workspace: usage, export and deletion of the workspace, for owners. Everyone else opens the first section they can use. */
export const Route = createFileRoute('/_authed/_workspace/workspace/')({
  validateSearch: z.object({
    month: z
      .string()
      .regex(/^\d{4}-(?:0[1-9]|1[0-2])$/)
      .optional()
      .catch(undefined),
  }),
  beforeLoad: ({ context }) => {
    if (!hasRole(context.workspace.role, 'owner')) throw redirect({ to: '/workspace/members', replace: true });
  },
  component: WorkspaceGeneral,
});

function WorkspaceGeneral() {
  const { workspace } = Route.useRouteContext();
  const { month } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <div className="flex flex-col gap-5">
      <UsageSection
        key={workspace.id}
        month={month}
        onMonthChange={(next) => navigate({ search: (prev) => ({ ...prev, month: next }), replace: true, resetScroll: false })}
        workspaceId={workspace.id}
      />
      <ExportWorkspaceSection />
      <DeleteWorkspaceSection workspace={workspace} />
    </div>
  );
}
