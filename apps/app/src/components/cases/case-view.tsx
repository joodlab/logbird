import { CopyButton } from '@logbird/ui/components/copy-button';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { useQuery } from '@tanstack/react-query';
import { ExternalLinkIcon } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { EntityProfileLink } from '@/components/entity-link';
import { Timestamp } from '@/components/timestamp';
import { caseQuery } from '@/lib/api/cases';
import { ApiRequestError } from '@/lib/api/errors';
import { useSetCrumb } from '@/lib/crumbs';
import { placeholderKeys } from '@/lib/placeholders';
import { useDocumentTitle } from '@/lib/use-document-title';
import { type CasesSearch, OUTCOME_LABELS, recordLabel, resolutionOf } from './case-copy';
import { EditCaseDialog, ReopenCaseDialog, ResolveCaseDialog, ShareCaseDialog } from './case-dialogs';
import { CaseEvidence } from './case-evidence';
import { CaseHistory } from './case-history';
import { CaseSearchPanel } from './case-search';
import { CustomerSummaryPanel } from './customer-summary';
import { CasesLink, SearchTabs } from './parts';

const VIEWS = [
  { value: 'evidence', label: 'Evidence' },
  { value: 'search', label: 'Search' },
  { value: 'customer', label: 'Customer summary' },
  { value: 'history', label: 'History' },
] as const;
type View = (typeof VIEWS)[number]['value'];

/** One case: what it is about, its evidence, and what was concluded. */
export function CaseView({
  projectId,
  caseId,
  search,
  onEventAdded,
  onEditWording,
}: {
  projectId: string;
  caseId: string;
  search: CasesSearch;
  /** The event the Explorer sent along is in the case now: drop it from the URL. */
  onEventAdded: () => void;
  onEditWording: () => void;
}) {
  const query = useQuery(caseQuery(projectId, caseId));
  // A handover can revoke access. Never keep the cached title or actions after a denied refresh.
  const detail = query.isError ? undefined : query.data;
  useSetCrumb(detail?.title);
  useDocumentTitle(detail ? `${detail.title} · Cases · Logbird` : null);
  const [dialog, setDialog] = useState<'edit' | 'share' | 'resolve' | 'reopen' | null>(null);

  if (query.isPending)
    return (
      <div aria-busy="true" aria-label="Loading" className="flex flex-col gap-5 p-4 sm:p-6" role="status">
        <Skeleton className="h-7 w-72" />
        <Skeleton className="h-4 w-96 max-w-full" />
        <Skeleton className="h-9 w-80 max-w-full" />
        <div className="flex flex-col gap-2">
          {placeholderKeys(4).map((key) => (
            <Skeleton className="h-14 w-full" key={key} />
          ))}
        </div>
      </div>
    );
  if (!detail) {
    const missing = query.error instanceof ApiRequestError && query.error.status === 404;
    return (
      <div className="p-4 sm:p-6">
        {missing ? (
          <EmptyState description="It does not exist, or it is not shared with you." title="Case not found" titleAs="h1">
            <Button render={<CasesLink projectId={projectId} search={{}} />} size="sm" variant="outline">
              All cases
            </Button>
          </EmptyState>
        ) : (
          <ErrorState error={query.error} onRetry={() => query.refetch()} title="Could not load this case" />
        )}
      </div>
    );
  }

  const view: View = search.view ?? 'evidence';
  const resolution = resolutionOf(detail);
  const { edit, manage } = detail.permissions;
  const open = detail.status === 'open';
  return (
    <div className="flex flex-col gap-5 p-4 sm:p-6">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex min-w-0 flex-col gap-2">
          <h1 className="wrap-anywhere font-semibold text-xl tracking-tight">{detail.title}</h1>
          <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
            <Fact label="Tenant">
              <EntityProfileLink className="font-mono text-[13px] hover:underline" id={detail.tenantId} kind="tenant" projectId={projectId}>
                {detail.tenantId}
              </EntityProfileLink>
            </Fact>
            <Fact label="Environment">{detail.environment}</Fact>
            {detail.record ? (
              <Fact label="Record">
                <EntityProfileLink
                  className="font-mono text-[13px] hover:underline"
                  id={detail.record.id}
                  kind="target"
                  projectId={projectId}
                  type={detail.record.type}
                >
                  {recordLabel(detail.record)}
                </EntityProfileLink>
              </Fact>
            ) : null}
            {detail.ticketRef ? (
              <Fact label="Ticket">
                {detail.ticketUrl ? (
                  <a
                    className="inline-flex items-center gap-1 font-mono text-[13px] hover:underline"
                    href={detail.ticketUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {detail.ticketRef}
                    <ExternalLinkIcon aria-hidden className="size-3" />
                  </a>
                ) : (
                  <span className="font-mono text-[13px]">{detail.ticketRef}</span>
                )}
              </Fact>
            ) : null}
            {detail.assignee ? <Fact label="Assigned to">{detail.assignee.name}</Fact> : null}
          </dl>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <CopyButton label="Copy link" showLabel size="sm" value={detail.url} variant="outline" />
          {manage ? (
            <Button onClick={() => setDialog('share')} size="sm" variant="outline">
              Assign and share
            </Button>
          ) : null}
          {edit ? (
            <Button onClick={() => setDialog('edit')} size="sm" variant="outline">
              Edit case
            </Button>
          ) : null}
          {edit ? (
            <Button onClick={() => setDialog(open ? 'resolve' : 'reopen')} size="sm">
              {open ? 'Resolve case' : 'Reopen case'}
            </Button>
          ) : null}
        </div>
      </div>
      {resolution ? (
        <div className="flex flex-col gap-1 rounded-lg border bg-muted/30 px-4 py-3 text-sm" data-testid="case-resolution">
          <p>
            Resolved: {resolution.outcome ? OUTCOME_LABELS[resolution.outcome] : 'no outcome recorded'}
            <span className="text-muted-foreground">
              {resolution.by ? ` by ${resolution.by.name}, ` : ', '}
              <Timestamp iso={resolution.at} />
            </span>
          </p>
          {resolution.note ? <p className="wrap-anywhere whitespace-pre-wrap text-muted-foreground">{resolution.note}</p> : null}
        </div>
      ) : null}
      <SearchTabs
        active={view}
        label="Case sections"
        projectId={projectId}
        searchFor={(value) => ({ case: caseId, eventId: search.eventId, view: value === 'evidence' ? undefined : value })}
        tabs={VIEWS}
      />
      {view === 'evidence' ? (
        <CaseEvidence detail={detail} eventId={search.eventId} onEventAdded={onEventAdded} projectId={projectId} />
      ) : view === 'search' ? (
        <CaseSearchPanel detail={detail} projectId={projectId} />
      ) : view === 'customer' ? (
        <CustomerSummaryPanel detail={detail} onEditWording={onEditWording} projectId={projectId} />
      ) : (
        <CaseHistory history={detail.history} />
      )}
      <EditCaseDialog detail={detail} onClose={() => setDialog(null)} open={dialog === 'edit'} projectId={projectId} />
      <ShareCaseDialog detail={detail} onClose={() => setDialog(null)} open={dialog === 'share'} projectId={projectId} />
      <ResolveCaseDialog detail={detail} onClose={() => setDialog(null)} open={dialog === 'resolve'} projectId={projectId} />
      <ReopenCaseDialog detail={detail} onClose={() => setDialog(null)} open={dialog === 'reopen'} projectId={projectId} />
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline gap-1.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate">{children}</dd>
    </div>
  );
}
