import type { AuditEvent } from '@logbird/contracts';
import { useState } from 'react';
import { EntityLink } from '@/components/entity-link';
import { SupportAgentLink } from '@/components/impersonation';
import { NotRecorded, UnlinkedParty } from '@/components/not-recorded';
import { targetEntityId } from '@/lib/entities';
import { distinctParties, partyKey } from '@/lib/events';
import { formatNumber } from '@/lib/format';

/** How many actors the operation summary names before "and N more". */
const SHOWN_ACTORS = 4;

type Actor = NonNullable<AuditEvent['actor']>;
type Executor = NonNullable<AuditEvent['executor']>;
type Impersonator = NonNullable<AuditEvent['impersonator']>;
/** Who caused a step: the actor, and the support agent acting as them when the step was impersonated. */
type Cause = { actor: Actor | null; agent: Impersonator | null };

/**
 * Each distinct cause once, in the order first seen. The same actor with and without a support agent (or with two
 * different agents) are different causes, so an impersonated step never credits the customer alone. Later records of
 * the same cause win, as in `distinctParties`.
 */
function distinctCauses(events: readonly Pick<AuditEvent, 'actor' | 'impersonator'>[]): Cause[] {
  const byKey = new Map<string, Cause>();
  for (const e of events) {
    const agent = e.impersonator?.id ? e.impersonator : null;
    const [actor] = distinctParties([e.actor]);
    if (!actor && !agent) continue;
    byKey.set(JSON.stringify([actor ? partyKey(actor) : '', agent?.id ?? '']), { actor: actor ?? null, agent });
  }
  return [...byKey.values()];
}

/** The shortest start or end of `id` that no id in `others` shares, at least `min` characters, marked with "…". */
export function distinguishingId(id: string, others: readonly string[], min = 6): string {
  const rest = others.filter((o) => o !== id);
  if (id.length <= min + 4 || rest.length === 0) return id;
  for (let n = min; n < id.length; n++) {
    const head = id.slice(0, n);
    if (!rest.some((o) => o.startsWith(head))) return `${head}…`;
    const tail = id.slice(-n);
    if (!rest.some((o) => o.endsWith(tail))) return `…${tail}`;
  }
  return id;
}

/**
 * For steps whose executors share a name with another executor of the same operation (#407): the part of each id that
 * tells them apart, by id. Executors with a unique name (or no name, labelled by their id) need none.
 */
export function executorIdHints(executors: readonly (AuditEvent['executor'] | null | undefined)[]): Map<string, string> {
  const idsByName = new Map<string, Set<string>>();
  for (const x of executors) {
    if (!x?.name || !x.id) continue;
    const ids = idsByName.get(x.name) ?? new Set<string>();
    ids.add(x.id);
    idsByName.set(x.name, ids);
  }
  const hints = new Map<string, string>();
  for (const ids of idsByName.values()) {
    if (ids.size < 2) continue;
    const all = [...ids];
    for (const id of all) hints.set(id, distinguishingId(id, all));
  }
  return hints;
}

function ActorValue({ actor, projectId }: { actor: Actor; projectId: string }) {
  return actor.id ? (
    <EntityLink id={actor.id} kind="actor" name={actor.name} projectId={projectId} type={actor.type} />
  ) : (
    <UnlinkedParty party={actor} />
  );
}

/**
 * Who caused an operation and who performed it, from all of its events. Both parties always show: one no event named
 * says "Not recorded", as in the event drawer. A party with an id links to its profile; one without reads as text. An
 * impersonated step reads "Sam acting as Lina", as the drawer says it. Render it once the events are in, not while they
 * load (an empty list would read as "Not recorded").
 */
export function OperationParties({ events, projectId }: { events: readonly AuditEvent[]; projectId: string }) {
  const causes = distinctCauses(events);
  // A worker can use the same id across jobs that have different recorded names.
  const executors = new Map<string, Executor>();
  for (const { executor } of events) {
    if (executor && (executor.id || executor.type || executor.name)) {
      executors.set(JSON.stringify([partyKey(executor), executor.name || executor.type]), executor);
    }
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2 text-sm" data-testid="operation-parties">
      {/* A wider gap between causes than inside one ("Sam acting as Lina") keeps each cause together. */}
      <span className="flex min-w-0 max-w-full flex-wrap items-center gap-x-4 gap-y-2" data-testid="operation-actors">
        <span className="text-muted-foreground text-xs">Caused by</span>
        {causes.length === 0 ? <NotRecorded /> : null}
        {causes.slice(0, SHOWN_ACTORS).map(({ actor, agent }) => {
          const key = JSON.stringify([actor ? partyKey(actor) : '', agent?.id ?? '']);
          return (
            <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5" key={key}>
              {agent ? (
                <>
                  <SupportAgentLink agentId={agent.id} className="font-medium text-support-foreground hover:underline" projectId={projectId}>
                    <bdi>{agent.name || agent.id}</bdi>
                  </SupportAgentLink>
                  <span className="text-muted-foreground text-xs">acting as</span>
                </>
              ) : null}
              {actor ? <ActorValue actor={actor} projectId={projectId} /> : <span className="text-muted-foreground">an unknown customer</span>}
            </span>
          );
        })}
        {causes.length > SHOWN_ACTORS ? (
          <span className="text-muted-foreground text-xs">and {formatNumber(causes.length - SHOWN_ACTORS)} more</span>
        ) : null}
      </span>
      <span className="flex min-w-0 max-w-full flex-wrap items-center gap-2" data-testid="operation-executors">
        <span className="text-muted-foreground text-xs">Performed by</span>
        {executors.size === 0 ? <NotRecorded /> : null}
        {[...executors].map(([key, x]) =>
          x.id ? (
            <EntityLink id={x.id} key={key} kind="executor" meta={x.type} name={x.name} projectId={projectId} type={x.type} />
          ) : (
            <UnlinkedParty key={key} party={x} />
          ),
        )}
      </span>
    </div>
  );
}

/** How many records the operation summary lists before "Show more". */
const SHOWN_RECORDS = 6;

/**
 * The records the operation's events name, each once, in the order first named: where to look for what else the
 * operation touched. Nothing when no event names a record. A record past an event's indexed targets is not listed.
 */
export function OperationRecords({ events, projectId }: { events: readonly AuditEvent[]; projectId: string }) {
  const [all, setAll] = useState(false);
  const records = new Map<string, AuditEvent['targets'][number]>();
  for (const { targets } of events) {
    for (const target of targets) {
      const key = JSON.stringify([target.type, target.id]);
      // A later event may carry the name an earlier one left out.
      if (!records.get(key)?.name) records.set(key, target);
    }
  }
  if (records.size === 0) return null;
  const shown = all ? [...records] : [...records].slice(0, SHOWN_RECORDS);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-sm" data-testid="operation-records">
      <span className="text-muted-foreground text-xs">Records</span>
      {shown.map(([key, record]) => (
        <EntityLink
          id={targetEntityId(record.type, record.id)}
          key={key}
          kind="target"
          meta={record.type}
          name={record.name || record.id}
          projectId={projectId}
          type={record.type}
        />
      ))}
      {records.size > shown.length ? (
        <button
          className="text-muted-foreground text-xs underline-offset-2 hover:text-foreground hover:underline"
          onClick={() => setAll(true)}
          type="button"
        >
          Show {formatNumber(records.size - shown.length)} more
        </button>
      ) : null}
    </div>
  );
}
