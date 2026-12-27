import { createFileRoute } from '@tanstack/react-router';
import { ScreenshotFrame } from '../components/marketing/frame';
import { Rich } from '../components/marketing/rich';
import { Section, SectionHeader } from '../components/marketing/section';
import { changelog } from '../content/changelog';
import { GITHUB_PUBLIC, GITHUB_URL } from '../env';
import { buildLog, publicationDate as longDate, newestFirst } from '../lib/publications';
import { byVersionDesc, type Release, releases, releaseUrl } from '../lib/releases';
import { pageHead } from '../lib/seo';

export const Route = createFileRoute('/changelog')({ head: () => pageHead('/changelog'), component: ChangelogPage });

// Words: content/changelog.ts. Releases: src/lib/releases.ts; build log: src/lib/publications.ts. Layout only.
const releaseNotesHref = (release: Release) => (GITHUB_PUBLIC && GITHUB_URL ? releaseUrl(GITHUB_URL, release) : undefined);

function Empty({ children }: { children: string }) {
  return <p className="panel mt-8 p-6 text-muted-foreground">{children}</p>;
}

function ChangelogPage() {
  const { releases: releaseWords, buildLog: logWords } = changelog;
  return (
    <>
      <Section compact labelledBy="releases-title">
        <h1 className="h1" id="releases-title">
          {releaseWords.title}
        </h1>
        {releases.length ? (
          <ol className="mt-8 flex flex-col gap-6">
            {[...releases].sort(byVersionDesc).map((release) => {
              const href = releaseNotesHref(release);
              return (
                <li className="panel flex flex-col gap-4 p-5 md:p-6" key={release.version}>
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <h2 className="font-semibold text-xl">
                      <span className="sr-only">{releaseWords.versionPrefix}</span>
                      {release.version}
                    </h2>
                    <time className="text-base text-muted-foreground" dateTime={release.date}>
                      {longDate(release.date)}
                    </time>
                  </div>
                  {release.highlights.length ? (
                    <ul className="flex list-disc flex-col gap-1 ps-5 wrap-anywhere text-muted-foreground">
                      {release.highlights.map((item) => (
                        <li key={item}>
                          <Rich text={item} />
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {href ? (
                    <p className="text-sm">
                      <a aria-label={releaseWords.notesLabel(release.version)} className="text-link" href={href}>
                        {releaseWords.notesLink}
                      </a>
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ol>
        ) : (
          <Empty>{releaseWords.empty}</Empty>
        )}
      </Section>

      {buildLog.length ? (
        <Section labelledBy="build-log-title" tone="sunken">
          <SectionHeader id="build-log-title" title={logWords.title} />
          <ol className="mt-10 flex flex-col gap-12">
            {newestFirst(buildLog).map((entry, index) => (
              // entries are sorted once at build time; two may share a date and title
              <li className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] lg:items-start" key={index}>
                <article className="flex flex-col gap-2">
                  <time className="text-muted-foreground text-sm" dateTime={entry.date}>
                    {longDate(entry.date)}
                  </time>
                  <h3 className="h3">{entry.title}</h3>
                  <p className="body-copy text-muted-foreground leading-relaxed">
                    <Rich text={entry.summary} />
                  </p>
                </article>
                {entry.media ? <ScreenshotFrame id={entry.media} sizes="(min-width: 1024px) 600px, calc(100vw - 2rem)" /> : null}
              </li>
            ))}
          </ol>
        </Section>
      ) : null}
    </>
  );
}
