import { EXPORT_FORMAT_LABELS, type EvidenceRequest, type EvidenceSchedule, type ExportFormat } from '@logbird/contracts';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { useConfirm } from '@logbird/ui/components/ui/confirm';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@logbird/ui/components/ui/dialog';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Textarea } from '@logbird/ui/components/ui/textarea';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { toast } from 'sonner';
import { exportFailureDescription } from '@/components/explorer/export-error';
import { Timestamp } from '@/components/timestamp';
import { api } from '@/lib/api/client';
import { ApiRequestError, errorMessage } from '@/lib/api/errors';
import {
  downloadEvidence,
  downloadManifest,
  evidenceApi,
  evidenceKeys,
  evidenceRequestsQuery,
  evidenceSchedulesQuery,
  manifestProblem,
  requestActions,
  type Viewer,
} from '@/lib/api/evidence';
import { activeSafeguards, safeguardsQuery } from '@/lib/api/lifecycle';
import { meQuery } from '@/lib/api/queries';
import { useCan } from '@/lib/permissions';
import { placeholderKeys } from '@/lib/placeholders';
import { Field, REASON_ERROR, TextInput } from './parts';

const FORMATS = Object.keys(EXPORT_FORMAT_LABELS) as ExportFormat[];
const CADENCE: Record<EvidenceSchedule['cadence'], string> = { daily: 'Every day', weekly: 'Every week', monthly: 'Every month' };
const PAGE = 20;

/** Who is looking, from the session. Null until the session is known. */
function useViewer(): Viewer | null {
  const me = useQuery(meQuery());
  const { isAdmin } = useCan();
  return me.data ? { userId: me.data.user.id, isAdmin } : null;
}

function useRefresh(projectId: string) {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: evidenceKeys.all(projectId) });
}

/**
 * Exports that a second person approves. The request pins the range, filter and format; only its requester can download
 * it, and only while the approval lasts.
 */
export function EvidenceRequests({ projectId, onRequest }: { projectId: string; onRequest: () => void }) {
  const viewer = useViewer();
  const requests = useQuery(evidenceRequestsQuery(projectId));
  const safeguards = useQuery(safeguardsQuery(projectId));
  const [shown, setShown] = useState(PAGE);
  const [deciding, setDeciding] = useState<{ request: EvidenceRequest; decision: 'approve' | 'reject' } | null>(null);
  const approvalRequired = activeSafeguards(safeguards.data).some((entry) => entry.kind === 'export_approval');

  if (requests.isPending || !viewer)
    return (
      <div aria-busy="true" className="flex flex-col gap-2">
        {placeholderKeys(4).map((key) => (
          <Skeleton className="h-16 w-full" key={key} />
        ))}
      </div>
    );
  if (requests.isError) return <ErrorState error={requests.error} onRetry={() => requests.refetch()} title="Could not load evidence requests" />;
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-3">
        {approvalRequired ? (
          <p className="text-muted-foreground text-sm" data-testid="approval-required">
            Every export of this project needs an approved request.
          </p>
        ) : null}
        {requests.data.length === 0 ? (
          <div className="rounded-xl border border-dashed">
            <EmptyState description="Ask for an export. Another owner or admin approves it before you download it." title="No evidence requests">
              <Button onClick={onRequest} size="sm" variant="outline">
                Request export
              </Button>
            </EmptyState>
          </div>
        ) : (
          <ul className="divide-y rounded-xl border bg-card shadow-xs" data-testid="evidence-requests">
            {requests.data.slice(0, shown).map((request) => (
              <RequestRow
                key={request.id}
                onDecide={(decision) => setDeciding({ request, decision })}
                projectId={projectId}
                request={request}
                viewer={viewer}
              />
            ))}
          </ul>
        )}
        {requests.data.length > shown ? (
          <Button className="self-start" onClick={() => setShown(shown + PAGE)} size="sm" variant="outline">
            Show more
          </Button>
        ) : null}
      </div>
      <Schedules isAdmin={viewer.isAdmin} projectId={projectId} />
      <DecideDialog deciding={deciding} onClose={() => setDeciding(null)} projectId={projectId} />
    </div>
  );
}

function RequestRow({
  projectId,
  request,
  viewer,
  onDecide,
}: {
  projectId: string;
  request: EvidenceRequest;
  viewer: Viewer;
  onDecide: (decision: 'approve' | 'reject') => void;
}) {
  const refresh = useRefresh(projectId);
  const confirm = useConfirm();
  const can = requestActions(request, viewer);
  const own = request.requestedBy.id === viewer.userId;
  const [downloading, setDownloading] = useState(false);
  const cancel = useMutation({
    mutationFn: () => evidenceApi.requests.cancel(projectId, request.id),
    onSuccess: () => toast.success('Request canceled'),
    onError: (error) => toast.error('Could not cancel the request', { description: errorMessage(error) }),
    onSettled: refresh,
  });
  const manifest = useMutation({
    mutationFn: (exportId: string) => downloadManifest(exportId),
    onError: (error) => toast.error('No manifest to download', { description: manifestProblem(error) }),
  });
  const download = async () => {
    setDownloading(true);
    const controller = new AbortController();
    const notice = toast.loading('Preparing the export…', { cancel: { label: 'Cancel', onClick: () => controller.abort() } });
    let exportId: string | null = null;
    try {
      await downloadEvidence(projectId, request, controller.signal, (id) => {
        exportId = id;
      });
      toast.success('Export downloaded', { id: notice, cancel: null });
    } catch (error) {
      const failedId = exportId as string | null;
      if (controller.signal.aborted) toast.info('Download canceled', { id: notice, cancel: null });
      else
        toast.error('Export failed', {
          id: notice,
          cancel: null,
          description: failedId ? await exportFailureDescription(failedId, (signal) => api.exportStatus(failedId, signal)) : downloadProblem(error),
        });
    } finally {
      setDownloading(false);
      refresh();
    }
  };

  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-4" data-status={request.status} data-testid="evidence-request">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="wrap-anywhere text-sm">{request.reason}</p>
        <p className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground text-xs">
          <span>
            <Timestamp iso={request.from} /> to <Timestamp iso={request.to} />
          </span>
          <span>{EXPORT_FORMAT_LABELS[request.format]}</span>
          {request.q ? <code className="wrap-anywhere font-mono">{request.q}</code> : null}
        </p>
        <p className="text-muted-foreground text-xs" data-testid="request-state">
          <RequestState own={own} request={request} />
        </p>
        {request.decisionNote ? <p className="wrap-anywhere text-muted-foreground text-xs">{request.decisionNote}</p> : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {can.decide ? (
          <>
            <Button onClick={() => onDecide('approve')} size="sm" variant="outline">
              Approve
            </Button>
            <Button onClick={() => onDecide('reject')} size="sm" variant="outline">
              Reject
            </Button>
          </>
        ) : null}
        {can.download ? (
          <Button loading={downloading} onClick={download} size="sm" variant="outline">
            Download
          </Button>
        ) : null}
        {request.lastExportId ? (
          <Button loading={manifest.isPending} onClick={() => manifest.mutate(request.lastExportId as string)} size="sm" variant="ghost">
            Download manifest
          </Button>
        ) : null}
        {can.cancel ? (
          <Button
            loading={cancel.isPending}
            onClick={async () => {
              const approved = request.status === 'approved';
              const ok = await confirm({
                title: 'Cancel this request?',
                description: approved ? 'Its approval is withdrawn and it can no longer be downloaded.' : undefined,
                confirmLabel: 'Cancel request',
                cancelLabel: 'Keep request',
                destructive: true,
              });
              if (ok) cancel.mutate();
            }}
            size="sm"
            variant="ghost"
          >
            Cancel request
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function RequestState({ request, own }: { request: EvidenceRequest; own: boolean }) {
  const requester = own ? 'you' : request.requestedBy.name;
  const decider = request.decidedBy?.name ?? 'someone';
  const downloaded = request.lastExportedAt ? (
    <>
      {' '}
      Last downloaded <Timestamp iso={request.lastExportedAt} />.
    </>
  ) : null;
  switch (request.status) {
    case 'pending':
      return (
        <>
          Requested by {requester}, <Timestamp format="relative" iso={request.createdAt} />.{' '}
          {own ? 'Waiting for another owner or admin to approve it.' : 'Waiting for approval.'}
        </>
      );
    case 'approved':
      return (
        <>
          Approved by {decider} for {requester}. {own ? 'You can download it' : 'Only the requester can download it,'} until{' '}
          <Timestamp iso={request.expiresAt} />.{downloaded}
        </>
      );
    case 'rejected':
      return (
        <>
          Rejected by {decider}, <Timestamp format="relative" iso={request.decidedAt} />. Requested by {requester}.
        </>
      );
    case 'expired':
      return (
        <>
          The approval expired <Timestamp format="relative" iso={request.expiresAt} />. Requested by {requester}.{downloaded}
        </>
      );
    case 'canceled':
      return (
        <>
          Canceled. Requested by {requester}.{downloaded}
        </>
      );
  }
}

/** Why a download did not start, for the refusals this page can explain better than the server's sentence. */
function downloadProblem(error: unknown): string {
  if (error instanceof ApiRequestError && error.code === 'evidence_request_not_approved')
    return 'This request is no longer approved. Its approval expired or was withdrawn.';
  return errorMessage(error);
}

function DecideDialog({
  projectId,
  deciding,
  onClose,
}: {
  projectId: string;
  deciding: { request: EvidenceRequest; decision: 'approve' | 'reject' } | null;
  onClose: () => void;
}) {
  return (
    <Dialog onOpenChange={(next) => (next ? undefined : onClose())} open={deciding !== null}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{deciding?.decision === 'reject' ? 'Reject request' : 'Approve request'}</DialogTitle>
        </DialogHeader>
        {deciding ? <DecideForm {...deciding} onClose={onClose} projectId={projectId} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function DecideForm({
  projectId,
  request,
  decision,
  onClose,
}: {
  projectId: string;
  request: EvidenceRequest;
  decision: 'approve' | 'reject';
  onClose: () => void;
}) {
  const id = useId();
  const refresh = useRefresh(projectId);
  const [note, setNote] = useState('');
  const decide = useMutation({
    mutationFn: () => evidenceApi.requests.decide(projectId, request.id, decision, note),
    onSuccess: () => {
      toast.success(decision === 'approve' ? 'Request approved' : 'Request rejected');
      onClose();
    },
    onSettled: refresh,
  });
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(submitted) => {
        submitted.preventDefault();
        decide.mutate();
      }}
    >
      <p className="wrap-anywhere text-sm">{request.reason}</p>
      <Field id={id} label="Note (optional)">
        <Textarea id={id} maxLength={500} onChange={(change) => setNote(change.target.value)} value={note} />
      </Field>
      <FormEnd label={decision === 'approve' ? 'Approve request' : 'Reject request'} mutation={decide} onClose={onClose} />
    </form>
  );
}

function FormEnd({ label, mutation, onClose }: { label: string; mutation: { isPending: boolean; error: unknown }; onClose: () => void }) {
  return (
    <>
      {mutation.error ? (
        <p className="text-destructive text-sm" role="alert">
          {errorMessage(mutation.error)}
        </p>
      ) : null}
      <DialogFooter>
        <Button onClick={onClose} type="button" variant="outline">
          Cancel
        </Button>
        <Button loading={mutation.isPending} type="submit">
          {label}
        </Button>
      </DialogFooter>
    </>
  );
}

/** `YYYY-MM-DDTHH:mm` in UTC, the value of a `datetime-local` input. Exports and their manifests are in UTC. */
const utcInput = (at: Date) => at.toISOString().slice(0, 16);
const fromUtcInput = (value: string) => (value ? `${value}:00.000Z` : '');

function ExportFields({
  ids,
  format,
  q,
  reason,
  errors,
  onChange,
  children,
}: {
  ids: string;
  format: ExportFormat;
  q: string;
  reason: string;
  errors: { q?: string; reason?: string };
  onChange: (patch: { format?: ExportFormat; q?: string; reason?: string }) => void;
  children?: ReactNode;
}) {
  return (
    <>
      <TextInput
        error={errors.reason}
        id={`${ids}-reason`}
        label="Reason"
        maxLength={500}
        onChange={(value) => onChange({ reason: value })}
        value={reason}
      />
      {children}
      <Field id={`${ids}-format`} label="Format">
        <NativeSelect
          className="w-full"
          id={`${ids}-format`}
          onChange={(change) => onChange({ format: change.target.value as ExportFormat })}
          value={format}
        >
          {FORMATS.map((value) => (
            <NativeSelectOption key={value} value={value}>
              {EXPORT_FORMAT_LABELS[value]}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      <TextInput error={errors.q} id={`${ids}-q`} label="Query (optional)" mono onChange={(value) => onChange({ q: value })} value={q} />
    </>
  );
}

/** The query's own error goes under the query; anything else under the form. */
const queryError = (error: unknown) => (error instanceof ApiRequestError && error.code === 'invalid_query' ? error.message : undefined);

export function RequestExportDialog({ projectId, open, onClose }: { projectId: string; open: boolean; onClose: () => void }) {
  return (
    <Dialog onOpenChange={(next) => (next ? undefined : onClose())} open={open}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Request export</DialogTitle>
        </DialogHeader>
        {open ? <RequestForm onClose={onClose} projectId={projectId} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function RequestForm({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const ids = useId();
  const refresh = useRefresh(projectId);
  const [form, setForm] = useState(() => {
    const now = new Date();
    return {
      format: 'jsonl-evidence' as ExportFormat,
      q: '',
      reason: '',
      from: utcInput(new Date(now.getTime() - 30 * 86_400_000)),
      to: utcInput(now),
    };
  });
  const [errors, setErrors] = useState<{ reason?: string; range?: string }>({});
  const create = useMutation({
    mutationFn: () =>
      evidenceApi.requests.create(projectId, {
        ...form,
        q: form.q.trim(),
        reason: form.reason.trim(),
        from: fromUtcInput(form.from),
        to: fromUtcInput(form.to),
      }),
    onSuccess: () => {
      toast.success('Export requested');
      refresh();
      onClose();
    },
  });
  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    const next = {
      reason: form.reason.trim().length < 3 ? REASON_ERROR : undefined,
      range: !form.from || !form.to ? 'Enter both times.' : form.from >= form.to ? 'The start must be before the end.' : undefined,
    };
    setErrors(next);
    if (!next.reason && !next.range) create.mutate();
  };
  const q = queryError(create.error);
  return (
    <form className="flex flex-col gap-4" noValidate onSubmit={submit}>
      <ExportFields errors={{ reason: errors.reason, q }} ids={ids} onChange={(patch) => setForm({ ...form, ...patch })} {...form}>
        <div className="flex flex-col gap-1.5">
          <div className="grid gap-3 sm:grid-cols-2">
            <TextInput
              id={`${ids}-from`}
              label="From (UTC)"
              onChange={(from) => setForm({ ...form, from })}
              type="datetime-local"
              value={form.from}
            />
            <TextInput id={`${ids}-to`} label="To (UTC)" onChange={(to) => setForm({ ...form, to })} type="datetime-local" value={form.to} />
          </div>
          {errors.range ? (
            <p className="text-destructive text-xs" role="alert">
              {errors.range}
            </p>
          ) : null}
        </div>
      </ExportFields>
      <FormEnd label="Request export" mutation={{ isPending: create.isPending, error: q ? null : create.error }} onClose={onClose} />
    </form>
  );
}

/** Schedules open a pending request for each period. They never approve, export or send anything. */
function Schedules({ projectId, isAdmin }: { projectId: string; isAdmin: boolean }) {
  const schedules = useQuery(evidenceSchedulesQuery(projectId));
  const refresh = useRefresh(projectId);
  const confirm = useConfirm();
  const [adding, setAdding] = useState(false);
  const remove = useMutation({
    mutationFn: (scheduleId: string) => evidenceApi.schedules.remove(projectId, scheduleId),
    onSuccess: () => toast.success('Schedule deleted'),
    onError: (error) => toast.error('Could not delete the schedule', { description: errorMessage(error) }),
    onSettled: refresh,
  });
  // Nothing to read and nothing this person can add: no section.
  if (!schedules.data || (!schedules.data.length && !isAdmin)) return null;
  return (
    <section className="flex flex-col gap-3" data-testid="evidence-schedules">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-medium text-sm">Scheduled requests</h2>
        {isAdmin ? (
          <Button onClick={() => setAdding(true)} size="sm" variant="outline">
            Add schedule
          </Button>
        ) : null}
      </div>
      {schedules.data.length ? (
        <ul className="divide-y rounded-xl border bg-card shadow-xs">
          {schedules.data.map((schedule) => (
            <li className="flex items-start gap-4 px-4 py-3" key={schedule.id}>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <p className="wrap-anywhere text-sm">{schedule.reason}</p>
                <p className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground text-xs">
                  <span>{CADENCE[schedule.cadence]}</span>
                  <span>{EXPORT_FORMAT_LABELS[schedule.format]}</span>
                  {schedule.q ? <code className="wrap-anywhere font-mono">{schedule.q}</code> : null}
                </p>
                <p className="text-muted-foreground text-xs">
                  {schedule.disabledReason ? (
                    `Stopped: ${schedule.createdBy.name} left the workspace.`
                  ) : (
                    <>
                      Opens a request in the name of {schedule.createdBy.name}, next <Timestamp iso={schedule.nextRunAt} />.
                    </>
                  )}
                </p>
              </div>
              {isAdmin ? (
                <Button
                  disabled={remove.isPending}
                  onClick={async () => {
                    const ok = await confirm({
                      title: 'Delete this schedule?',
                      description: 'The requests it already opened stay.',
                      confirmLabel: 'Delete schedule',
                      destructive: true,
                    });
                    if (ok) remove.mutate(schedule.id);
                  }}
                  size="sm"
                  variant="ghost"
                >
                  Delete
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <Dialog onOpenChange={(next) => (next ? undefined : setAdding(false))} open={adding}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Add schedule</DialogTitle>
          </DialogHeader>
          {adding ? <ScheduleForm onClose={() => setAdding(false)} projectId={projectId} /> : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function ScheduleForm({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const ids = useId();
  const refresh = useRefresh(projectId);
  const [form, setForm] = useState({ cadence: 'weekly' as EvidenceSchedule['cadence'], format: 'jsonl-evidence' as ExportFormat, q: '', reason: '' });
  const [reasonError, setReasonError] = useState<string | undefined>();
  const create = useMutation({
    mutationFn: () => evidenceApi.schedules.create(projectId, { ...form, q: form.q.trim(), reason: form.reason.trim() }),
    onSuccess: () => {
      toast.success('Schedule added');
      refresh();
      onClose();
    },
  });
  const q = queryError(create.error);
  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(submitted) => {
        submitted.preventDefault();
        const invalid = form.reason.trim().length < 3;
        setReasonError(invalid ? REASON_ERROR : undefined);
        if (!invalid) create.mutate();
      }}
    >
      <ExportFields errors={{ reason: reasonError, q }} ids={ids} onChange={(patch) => setForm({ ...form, ...patch })} {...form}>
        <Field id={`${ids}-cadence`} label="Period (UTC)">
          <NativeSelect
            className="w-full"
            id={`${ids}-cadence`}
            onChange={(change) => setForm({ ...form, cadence: change.target.value as EvidenceSchedule['cadence'] })}
            value={form.cadence}
          >
            {Object.entries(CADENCE).map(([value, label]) => (
              <NativeSelectOption key={value} value={value}>
                {label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      </ExportFields>
      <FormEnd label="Add schedule" mutation={{ isPending: create.isPending, error: q ? null : create.error }} onClose={onClose} />
    </form>
  );
}
