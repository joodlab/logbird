import { createFileRoute, redirect } from '@tanstack/react-router';

/**
 * The link the server puts on a case (`casePath` in the contracts): `/p/<project>/cases/<case>`. It opens the case on
 * the cases page, where the selected case is a search parameter.
 */
export const Route = createFileRoute('/_authed/_workspace/p/$projectId/cases_/$caseId')({
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/p/$projectId/cases', params: { projectId: params.projectId }, search: { case: params.caseId }, replace: true });
  },
});
