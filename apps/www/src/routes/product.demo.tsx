import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { DemoHistory } from '../components/demo-history';
import { ButtonLink } from '../components/marketing/button-link';
import { SiteCode } from '../components/marketing/code';
import { CtaBand } from '../components/marketing/cta-band';
import { Rich } from '../components/marketing/rich';
import { Section, SectionHeader } from '../components/marketing/section';
import { demo } from '../content/demo';
import { type DemoSearch, readDemoSearch } from '../lib/demo-view';
import { pageHead } from '../lib/seo';

export const Route = createFileRoute('/product/demo')({
  head: () => pageHead('/product/demo'),
  validateSearch: readDemoSearch,
  component: DemoPage,
});

// Words and sample data: content/demo.ts. This file is layout only (content-modules.test.ts).
function DemoPage() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  // The page stays where it is: only the history changes.
  const onSearch = (next: DemoSearch) => void navigate({ search: next, resetScroll: false });
  const { embed } = demo;
  return (
    <>
      <section aria-labelledby="demo-title" className="border-b">
        <div className="container-site flex flex-col gap-6 py-10 md:py-14">
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2">
            <h1 className="h1" id="demo-title">
              {demo.title}
            </h1>
            <p className="text-muted-foreground text-sm">{demo.sampleLabel}</p>
          </div>
          <DemoHistory onSearch={onSearch} search={search} />
        </div>
      </section>

      <Section compact id="embed" labelledBy="embed-title">
        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] lg:items-start lg:gap-14">
          <div className="flex flex-col gap-6">
            <SectionHeader id="embed-title" lead={embed.body} title={embed.title} />
            <p className="body-copy text-muted-foreground text-sm leading-relaxed">
              <Rich text={embed.limit} />
            </p>
            <div className="site-actions flex flex-wrap gap-3">
              {embed.guide ? (
                <ButtonLink href={embed.guide.href} variant="outline">
                  {embed.guide.label}
                </ButtonLink>
              ) : null}
              <ButtonLink hash={embed.readApi.hash} to={embed.readApi.to} variant="outline">
                {embed.readApi.label}
              </ButtonLink>
            </div>
          </div>
          <SiteCode code={embed.code} language="ts" title={embed.codeTitle} />
        </div>
      </Section>

      <CtaBand />
    </>
  );
}
