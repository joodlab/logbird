import type { ReadScope } from '@logbird/contracts';
import { CodeBlock } from '@logbird/ui/components/code-block';
import type { ReactNode } from 'react';
import { Timestamp } from '@/components/timestamp';
import { MASK_LABEL } from '@/lib/api-keys';
import { viewerTokenSnippet } from '@/lib/snippets';

const SCOPED_READ_DOCS = 'https://github.com/joodlab/logbird/blob/master/docs/scoped-read-access.md';

const Mono = ({ children }: { children: ReactNode }) => <span className="font-mono text-foreground [overflow-wrap:anywhere]">{children}</span>;

/** "booking. or auth." */
function prefixList(prefixes: readonly string[]): ReactNode {
  return prefixes.map((p, i) => (
    <span key={p}>
      {i === 0 ? '' : i === prefixes.length - 1 ? ' or ' : ', '}
      <Mono>{p}</Mono>
    </span>
  ));
}

const maskList = (scope: ReadScope) => (scope.mask ?? []).map((m) => MASK_LABEL[m]).join(', ');

/**
 * What a scoped read key can do: the live preview in the create form, and what the server returned after create or roll.
 */
export function KeyGrantSummary({
  scope,
  embedOrigins,
  expiresAt,
}: {
  scope: ReadScope | null | undefined;
  embedOrigins: readonly string[];
  /** ISO instant, or null for a key that never expires. */
  expiresAt: string | null;
}) {
  if (!scope) return null;
  const rows: { label: string; value: ReactNode }[] = [
    { label: 'Tenant', value: scope.tenantId ? <Mono>{scope.tenantId}</Mono> : 'Not set' },
    {
      label: 'Target',
      value: scope.target ? (
        <>
          <Mono>{scope.target.type}</Mono> <Mono>{scope.target.id}</Mono>
        </>
      ) : (
        'Any'
      ),
    },
    { label: 'Actions', value: scope.actionPrefixes?.length ? <>Starting with {prefixList(scope.actionPrefixes)}</> : 'All' },
    { label: 'Hidden', value: scope.mask?.length ? `${maskList(scope)}, raw payload` : 'Nothing' },
    {
      label: 'Viewer tokens',
      value: embedOrigins.length ? (
        <span className="flex flex-col">
          {embedOrigins.map((o) => (
            <Mono key={o}>{o}</Mono>
          ))}
        </span>
      ) : (
        'Work from servers only'
      ),
    },
    { label: 'Expires', value: expiresAt ? <Timestamp className="text-foreground" format="full" iso={expiresAt} /> : 'Never' },
  ];
  return (
    <section aria-label="What this key can read" className="flex flex-col gap-2 rounded-lg bg-muted/50 p-3" data-testid="key-grant-summary">
      <h3 className="font-medium text-xs">What this key can read</h3>
      <dl className="grid grid-cols-1 gap-x-3 gap-y-1 text-muted-foreground text-xs sm:grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)]">
        {rows.map(({ label, value }) => (
          <div className="contents" key={label}>
            {/* Phones stack each label above its value, so long ids keep whole words. */}
            <dt className="max-sm:mt-1 max-sm:font-medium max-sm:text-foreground/70">{label}</dt>
            <dd className="min-w-0">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** One line under a scoped key in the list: "Tenant biz_5  Target website site_42  Actions booking., auth.  Hides IP address". */
export function KeyScopeLine({ scope }: { scope: ReadScope }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3" data-testid="key-scope-line">
      <span>
        Tenant <Mono>{scope.tenantId}</Mono>
      </span>
      {scope.target ? (
        <span>
          Target <Mono>{scope.target.type}</Mono> <Mono>{scope.target.id}</Mono>
        </span>
      ) : null}
      {scope.actionPrefixes?.length ? (
        <span>
          Actions <Mono>{scope.actionPrefixes.join(', ')}</Mono>
        </span>
      ) : null}
      {scope.mask?.length ? <span>Hides {maskList(scope).toLowerCase()}</span> : null}
    </span>
  );
}

/** Viewer tokens: what they are and how a server mints one with this key (the console does not mint them). */
export function ViewerTokenHelp({ secret, scope, onCopied }: { secret?: string; scope?: ReadScope | null; onCopied?: () => void }) {
  return (
    <section aria-label="Viewer tokens" className="flex min-w-0 flex-col gap-2">
      <h3 className="font-medium text-sm">Showing events in a browser</h3>
      <p className="text-muted-foreground text-xs">
        Keep this key on your server. For each page view, your server requests a viewer token (valid for 15 minutes by default) and sends only the
        token to the browser.{' '}
        <a className="underline underline-offset-2 hover:text-foreground" href={SCOPED_READ_DOCS} rel="noreferrer" target="_blank">
          Scoped read access guide
        </a>
      </p>
      <CodeBlock code={viewerTokenSnippet(secret, scope)} language="bash" maxHeight={220} onCopied={onCopied} />
    </section>
  );
}
