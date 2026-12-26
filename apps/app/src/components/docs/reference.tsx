import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@logbird/ui/components/ui/collapsible';
import { Kbd } from '@logbird/ui/components/ui/kbd';
import { Link } from '@tanstack/react-router';
import { ArrowUpRightIcon, ChevronDownIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { HighlightedQuery } from '@/components/query-input/highlighted';
import { modKeyLabel, useIsMac } from '@/lib/platform';

/* Reference material that used to live on the Quickstart page; the Setup page renders it below the checklist. */

const INGEST_CODES: [string, string, string][] = [
  ['invalid_event', 'Invalid event fields.', 'Fix the reported event. Healthy siblings in the batch are still stored.'],
  ['invalid_event_id', 'Unsafe or oversized string id.', 'Use valid Unicode without NUL, at most 256 UTF-16 units after trimming.'],
  ['duplicate_id_conflict', 'The id belongs to different content.', 'Keep the original; send corrections with a new id and context.parentEventId.'],
  [
    'stored_event_unreadable',
    'Retained evidence cannot be compared.',
    'Keep the evidence. Send a correction with a new id; ask the operator to inspect storage.',
  ],
  [
    'unverified_after_parse_failure',
    'A storage parse failure hit the isolation limit before this event was checked. It is not proven invalid.',
    'Only for clients without Logbird-Retry: subset. Resend the event on its own if needed.',
  ],
  [
    'ingest_pending (503)',
    'Some writes remain unresolved.',
    'Retry with Retry-After (about 70 seconds for ambiguity, up to 10 minutes for a ready claim): the unsettled events, or the identical batch.',
  ],
  [
    'ingest_unavailable (503)',
    'Identity lookup or storage is unavailable.',
    'Retry with Retry-After: the unsettled events, or the identical batch. The operator may need to restore service.',
  ],
  ['project_busy (503)', 'A project maintenance lock is held.', 'Retry with Retry-After after the current operation releases its lock.'],
  [
    'retention_unavailable (503)',
    'Project data is being rebuilt.',
    'Retry reads with Retry-After. Interrupted repairs resume through the worker; the hourly sweep is the fallback.',
  ],
];

export function EventIdsAndRetries() {
  return (
    <div className="flex scroll-mt-20 flex-col gap-3 text-muted-foreground text-sm" id="event-ids-and-retries">
      <h3 className="font-medium text-foreground">Event ids and retries</h3>
      <p>
        Each id names one immutable event in a project. Exact retries are accepted without storing or counting the event again. Object key order may
        change; array order and string contents must stay identical.
      </p>
      <Collapsible>
        <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded-sm text-foreground text-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
          <ChevronDownIcon className="size-3.5 transition-transform group-data-[open]:rotate-180" />
          Retry and id rules
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col gap-3 pt-3">
          <p>
            The TypeScript SDK creates an id and timestamp once per queued event. Deterministic ids need identical content across calls, including
            occurredAt and executor.attempt. Omitted or invalid occurredAt keeps the first receipt clock.
          </p>
          <p>
            <code>duplicate_id_conflict</code> reports: id conflicts with different content in this request or stored history. Send corrections with a
            new id and <code>context.parentEventId</code>. The original is kept; the reason includes difference details.
          </p>
          <p>
            <code>503 ingest_pending</code> or <code>ingest_unavailable</code> means retry with Retry-After. Healthy siblings commit before a pending
            response. Pending details include accepted, ids, rejected, warnings, indices and eventIds. Every index outside indices is settled.
            Rejected entries include a code and explanation.
          </p>
          <p>
            The TypeScript SDK sends <code>Logbird-Retry: subset</code> and, after complete details, resends only the unsettled events with
            byte-identical JSON. If its retry budget or five-minute send limit runs out, flush rejects and keeps only the unsettled events for a later
            flush. Raw HTTP clients can send the same header if they resend only <code>details.indices</code> with each event's JSON unchanged.
            Clients without it get a final 202 instead when parse isolation runs out of budget: events it could not check are rejected as{' '}
            <code>unverified_after_parse_failure</code>; resend those on their own. Allow the header through proxies.
          </p>
          <p>
            Use string ids. Numeric ids generate a fresh UUID and a warning; convert with String(id) first. Ids over 256 UTF-16 code units after
            trimming, containing NUL or invalid Unicode are rejected individually as <code>invalid_event_id</code>.
          </p>
          <p>
            Rejection codes appear in rejected[].code; HTTP errors use error.code. Automatic recovery also runs hourly. Persistent service errors need
            an operator fix.
          </p>
        </CollapsibleContent>
      </Collapsible>
      <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
        <table className="w-full text-left text-sm max-sm:block">
          <thead className="border-b max-sm:sr-only">
            <tr>
              <th className="px-4 py-2 font-medium">Code</th>
              <th className="px-4 py-2 font-medium">Meaning</th>
              <th className="px-4 py-2 font-medium">What to do / timing</th>
            </tr>
          </thead>
          <tbody className="divide-y max-sm:block">
            {INGEST_CODES.map(([code, meaning, action]) => (
              <tr className="max-sm:flex max-sm:flex-col max-sm:gap-1 max-sm:py-2.5" key={code}>
                <td className="px-4 py-2 align-top font-mono text-xs [overflow-wrap:anywhere] max-sm:py-0">{code}</td>
                <td className="px-4 py-2 align-top max-sm:py-0">{meaning}</td>
                <td className="px-4 py-2 align-top max-sm:py-0">{action}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const QUERY_SYNTAX: [string, string][] = [
  ['action:hotel.policy.updated', 'Exact action'],
  ['action:hotel.*', 'Prefix wildcard'],
  ['outcome:failure', 'Outcome: success, failure, denied, partial or unknown'],
  ['-env:staging', 'Negate any term with a leading -'],
  ['(outcome:failure OR outcome:denied) action:booking.*', 'OR and parentheses; adjacent terms are ANDed'],
  ['actor:usr_42', 'Actor id (also actor.type, actor.email)'],
  ['actor.name:"Lina Haddad"', 'Quote values with spaces'],
  ['impersonator:usr_1', 'Actions a support user took while impersonating'],
  ['impersonator:*   -impersonator:*', 'field:* = the field is present (non-empty); -field:* = missing'],
  ['tenant:biz_7   tenant.name:"Azure Hotels"', 'Tenant by id or by name'],
  ['executor:crm-worker   executor.name:"CRM worker"', 'Who performed it (also executor.type:worker)'],
  ['job:456', 'Everything one job run did'],
  ['target:hotel_123', 'Any target id (also target.type:hotel)'],
  ['operation:op_101', 'Everything in one operation'],
  ['parent:evt_123', 'Direct children of an event in the causation tree'],
  ['request:req_abc   trace:4bf92f…', 'Request and trace ids'],
  ['source:channel-manager', 'External system that supplied the change'],
  ['attr.metadata.plan:pro', 'Any attribute; unknown fields are treated as attr.<field>'],
  ['severity:critical  category:booking', 'Severity and first action segment'],
  ['"cancellation policy"', 'Free text over description, actor, tenant and target names'],
];

/** Keyboard shortcuts with the modifier names of the viewer's platform (⌘/⌥ on Mac, Ctrl/Alt elsewhere). */
function shortcuts(isMac: boolean): [ReactNode, string][] {
  return [
    [<Kbd key="k">{modKeyLabel(isMac, 'K')}</Kbd>, 'Command palette: pages, entities, event and operation ids, projects, theme'],
    [<Kbd key="s">/</Kbd>, 'Focus the query bar in the explorer'],
    [
      <span className="flex gap-1" key="jk">
        <Kbd>j</Kbd>
        <Kbd>k</Kbd>
      </span>,
      'Move down / up through events (also inside the event panel)',
    ],
    [<Kbd key="e">Enter</Kbd>, 'Open the highlighted event'],
    [<Kbd key="esc">Esc</Kbd>, 'Close the event panel or autocomplete'],
    [<Kbd key="alt">{isMac ? '⌥ click' : 'Alt click'}</Kbd>, 'Exclude a facet value instead of including it'],
    [<Kbd key="b">{modKeyLabel(isMac, 'B')}</Kbd>, 'Collapse or expand the sidebar'],
  ];
}

/** Actor vs executor vs operation: the semantics people get wrong first. */
export function EnvelopeSemantics() {
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {[
        ['actor', 'Who caused it: a person, API key, integration or the system (scheduled runs use actor.type = system).'],
        [
          'executor',
          'Who performed it (api, worker, scheduler, webhook), with jobId and attempt. A worker doing Lina’s work has actor = Lina, executor = crm-worker.',
        ],
        ['impersonator', 'Who was at the keyboard when support acted as a customer. The actor stays the customer.'],
        ['context.operationId', 'Groups a request, the jobs it spawned and every record they changed. parentEventId forms the causation tree.'],
        ['changes', 'Before/after values you are allowed to keep. Never send secrets: send “[redacted]” to record that a secret changed.'],
        ['targets', 'Every record the event touched. Each one gets its own history page under Records.'],
      ].map(([k, v]) => (
        <div className="flex flex-col gap-1 rounded-xl border bg-card p-4 shadow-xs" key={k}>
          <span className="font-mono text-[13px]">{k}</span>
          <span className="text-muted-foreground text-sm">{v}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * Query language cheatsheet; each example opens in the explorer. Below `sm` each row stacks (example over meaning) and
 * long examples wrap, so nothing is clipped on a phone. The example renders inline: a flex container would split the
 * highlighted tokens into flex items (spacing out "action : hotel") and stop them wrapping.
 */
export function QueryCheatsheet({ projectId }: { projectId: string }) {
  return (
    <div className="overflow-hidden rounded-xl border bg-card shadow-xs" data-testid="query-cheatsheet">
      <p className="border-b px-4 py-3 text-muted-foreground text-sm">
        <a className="underline" href="https://github.com/joodlab/logbird/blob/master/docs/exports.md" rel="noreferrer" target="_blank">
          Export formats and verification
        </a>
      </p>

      <table className="w-full text-sm max-sm:block">
        <tbody className="divide-y max-sm:block">
          {QUERY_SYNTAX.map(([q, meaning]) => (
            <tr className="group max-sm:flex max-sm:flex-col max-sm:gap-1 max-sm:py-2.5" key={q}>
              <td className="px-4 py-2 align-top max-sm:py-0 sm:w-[46%]">
                <Link
                  className="font-mono text-[12.5px] [overflow-wrap:anywhere]"
                  params={{ projectId }}
                  search={(prev) => ({ range: prev.range ?? '7d', q: q.split('   ')[0] })}
                  to="/p/$projectId/events"
                >
                  <HighlightedQuery value={q} />
                  <ArrowUpRightIcon className="ms-1 inline size-3 align-[-1px] text-muted-foreground opacity-0 group-hover:opacity-100" />
                </Link>
              </td>
              <td className="px-4 py-2 text-muted-foreground max-sm:py-0 max-sm:text-[13px]">{meaning}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ShortcutList() {
  const isMac = useIsMac();
  return (
    <ul className="divide-y rounded-xl border bg-card shadow-xs" data-testid="shortcut-list">
      {shortcuts(isMac).map(([key, label]) => (
        <li className="flex items-center gap-4 px-4 py-2 text-sm" key={label}>
          <span className="w-24 shrink-0">{key}</span>
          <span className="text-muted-foreground">{label}</span>
        </li>
      ))}
    </ul>
  );
}
