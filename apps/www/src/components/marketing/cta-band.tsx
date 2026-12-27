import type { ReactNode } from 'react';
import { shared } from '../../content/shared';
import { ButtonLink } from './button-link';
import { LogStack } from './log-stack';
import { SelfHostCta } from './self-host-cta';

/** The closing call to action used at the bottom of most pages. Words: content/shared.ts (ctaBand). */
export function CtaBand({ title = shared.ctaBand.title, body = shared.ctaBand.body, note }: { title?: string; body?: ReactNode; note?: ReactNode }) {
  return (
    <section aria-labelledby="cta-title" className="py-20 md:py-24">
      <div className="container-site">
        <div className="panel grid gap-10 overflow-hidden p-5 sm:p-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] lg:items-center lg:p-12">
          <div className="flex flex-col gap-4">
            <h2 className="h2" id="cta-title">
              {title}
            </h2>
            <p className="lead">{body}</p>
            <div className="site-actions flex flex-wrap gap-3 pt-2">
              <ButtonLink size="lg" to={shared.accessCta.to}>
                {shared.accessCta.label}
              </ButtonLink>
              <SelfHostCta />
            </div>
            {note ? <p className="text-muted-foreground text-sm">{note}</p> : null}
          </div>
          <LogStack animate={false} className="hidden lg:flex" limit={3} />
        </div>
      </div>
    </section>
  );
}
