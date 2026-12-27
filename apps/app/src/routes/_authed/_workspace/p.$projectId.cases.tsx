import { PageHeader } from '@logbird/ui/components/page-header';
import { Button } from '@logbird/ui/components/ui/button';
import { createFileRoute } from '@tanstack/react-router';
import { XIcon } from 'lucide-react';
import { useState } from 'react';
import { type CasesSearch, casesSearchSchema } from '@/components/cases/case-copy';
import { CaseList } from '@/components/cases/case-list';
import { CaseView } from '@/components/cases/case-view';
import { EvidenceRequests, RequestExportDialog } from '@/components/cases/evidence-requests';
import { OpenCaseDialog } from '@/components/cases/open-case-dialog';
import { SearchTabs } from '@/components/cases/parts';
import { RequireApprovalDialog, Safeguards, useExportApproval } from '@/components/cases/safeguards';
import { SupportSettingsDialog } from '@/components/cases/support-settings-dialog';
import { caseQuery } from '@/lib/api/cases';
import { useCan } from '@/lib/permissions';

const TABS = [
  { value: 'cases', label: 'Cases' },
  { value: 'requests', label: 'Evidence requests' },
  { value: 'safeguards', label: 'Safeguards' },
] as const;
type Dialog = 'open-case' | 'settings' | 'request' | 'approval' | null;

/**
 * Support cases, evidence requests and project safeguards. Everything that selects a view is in the URL: `tab`, the
 * open `case` and its `view`, the list's `status` and `mine`. `eventId` carries an event from the Explorer to the case
 * it should be added to. A customer reference, a record id or a question is never in the URL.
 */
export const Route = createFileRoute('/_authed/_workspace/p/$projectId/cases')({
  validateSearch: casesSearchSchema,
  staticData: { crumb: 'Cases', crumbTo: '/p/$projectId/cases' },
  loaderDeps: ({ search }) => ({ caseId: search.case }),
  loader: ({ context, params, deps }) => {
    if (deps.caseId) context.queryClient.prefetchQuery(caseQuery(params.projectId, deps.caseId));
  },
  head: () => ({ meta: [{ title: 'Cases · Logbird' }] }),
  component: CasesPage,
});

function CasesPage() {
  const { projectId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const can = useCan();
  const [dialog, setDialog] = useState<Dialog>(null);
  const close = () => setDialog(null);
  const go = (next: CasesSearch, replace = false) => navigate({ search: next, replace });
  const tab = search.tab ?? 'cases';
  const approvalRequired = useExportApproval(projectId);

  return (
    <>
      {search.case ? (
        <CaseView
          caseId={search.case}
          // A new key per case: nothing typed into one case's search or forms carries over to another.
          key={search.case}
          onEditWording={() => setDialog('settings')}
          onEventAdded={() => go({ ...search, eventId: undefined }, true)}
          projectId={projectId}
          search={search}
        />
      ) : (
        <div className="flex flex-col gap-5 p-4 sm:p-6">
          <PageHeader
            actions={
              tab === 'cases' ? (
                <>
                  {can.isAdmin ? (
                    <Button onClick={() => setDialog('settings')} size="sm" variant="outline">
                      Case settings
                    </Button>
                  ) : null}
                  <Button onClick={() => setDialog('open-case')} size="sm">
                    Open case
                  </Button>
                </>
              ) : tab === 'requests' ? (
                <Button onClick={() => setDialog('request')} size="sm">
                  Request export
                </Button>
              ) : can.isAdmin && approvalRequired === false ? (
                <Button onClick={() => setDialog('approval')} size="sm">
                  Require export approval
                </Button>
              ) : null
            }
            title="Cases and evidence"
          />
          <SearchTabs
            active={tab}
            label="Cases and evidence"
            projectId={projectId}
            searchFor={(value) => (value === 'cases' ? { eventId: search.eventId } : { tab: value })}
            tabs={TABS}
          />
          {tab === 'cases' ? (
            <>
              {search.eventId ? (
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" data-testid="event-to-add">
                  Choose the case for event <code className="wrap-anywhere font-mono text-xs">{search.eventId}</code>, or open a new case with it.
                  <Button
                    aria-label="Do not add this event"
                    onClick={() => go({ ...search, eventId: undefined }, true)}
                    size="icon-xs"
                    variant="ghost"
                  >
                    <XIcon />
                  </Button>
                </p>
              ) : null}
              <CaseList
                onFilter={(filter) => go({ ...filter, eventId: search.eventId })}
                onOpenCase={() => setDialog('open-case')}
                projectId={projectId}
                search={search}
              />
            </>
          ) : tab === 'requests' ? (
            <EvidenceRequests onRequest={() => setDialog('request')} projectId={projectId} />
          ) : (
            <Safeguards onRequire={() => setDialog('approval')} projectId={projectId} />
          )}
        </div>
      )}
      <OpenCaseDialog
        eventId={search.eventId}
        onClose={close}
        onOpened={(detail) => go({ case: detail.id })}
        open={dialog === 'open-case'}
        projectId={projectId}
      />
      <SupportSettingsDialog onClose={close} open={dialog === 'settings'} projectId={projectId} />
      <RequestExportDialog onClose={close} open={dialog === 'request'} projectId={projectId} />
      <RequireApprovalDialog onClose={close} open={dialog === 'approval'} projectId={projectId} />
    </>
  );
}
