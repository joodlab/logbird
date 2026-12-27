import { type Theme, useTheme } from '@logbird/ui/theme';
import { Link, rootRouteId, useRouterState } from '@tanstack/react-router';
import { MenuIcon, MonitorIcon, MoonIcon, SunIcon, XIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { shared } from '../content/shared';
import { shell } from '../content/shell';
import { ACCESS_CTA, SIGN_IN_URL } from '../lib/cloud';
import { siteMap } from '../lib/site-map';
import { ButtonLink } from './marketing/button-link';
import { Wordmark } from './marketing/wordmark';

// Words: content/shell.ts (the calls to action, the repository link and the tagline: content/shared.ts).
const themes: { value: Theme; label: string; Icon: typeof SunIcon }[] = [
  { value: 'light', label: shell.header.themes.light, Icon: SunIcon },
  { value: 'dark', label: shell.header.themes.dark, Icon: MoonIcon },
  { value: 'system', label: shell.header.themes.system, Icon: MonitorIcon },
];

function ThemeSwitch() {
  const { theme, setTheme } = useTheme();
  return (
    <fieldset className="inline-flex items-center gap-0.5 rounded-full border bg-background p-0.5">
      <legend className="sr-only">{shell.header.themeLegend}</legend>
      {themes.map(({ value, label, Icon }) => (
        <button
          aria-label={label}
          aria-pressed={theme === value}
          className="inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
          key={value}
          onClick={() => setTheme(value)}
          title={label}
          type="button"
        >
          <Icon aria-hidden="true" className="size-4" />
        </button>
      ))}
    </fieldset>
  );
}

// Only designed pages appear in navigation (site-map `ready`).
const navPages = siteMap.filter((page) => page.inNav && page.ready);
const linkedPages = siteMap.filter((page) => page.ready && (page.inNav || page.inFooter));
/**
 * A link is current on its page and on the pages beneath it, unless one of those has a link of its own: Product is not
 * current on /product/demo, which Demo links to.
 */
const exactLink = (path: string) => path === '/' || linkedPages.some((page) => page.path.startsWith(`${path}/`));

/**
 * True on a not-found page: the router flagged a match as not found. That flag sits on the root even when a fuzzy leaf
 * still matches (`/product/x` keeps the /product match), so the leaf's identity can't tell. Links there match nothing,
 * so none is current: otherwise `/product/x` would mark Product active, while the 404.html it is served, and hydrates,
 * has no active link, which is a hydration mismatch.
 */
function useNotFound() {
  return useRouterState({
    select: (state) =>
      state.matches.some((match) => match._notFound === true || match.status === 'notFound') || state.matches.at(-1)?.routeId === rootRouteId,
  });
}

function HomeLink() {
  return (
    <Link aria-label={shell.header.homeLabel} className="flex shrink-0 items-center rounded-md" to="/">
      <Wordmark className="h-7 w-auto" />
    </Link>
  );
}

export function SiteHeader() {
  const [scrolled, setScrolled] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const notFound = useNotFound();
  const closeMenu = () => {
    if (menu.current) {
      menu.current.open = false;
    }
  };
  return (
    <header className="site-header" data-scrolled={scrolled}>
      <div className="container-site flex h-full items-center gap-6">
        <HomeLink />
        {navPages.length ? (
          <nav aria-label={shell.header.primaryNavLabel} className="hidden items-center lg:flex">
            {navPages.map((page) => (
              <Link activeOptions={{ exact: notFound || exactLink(page.path) }} className="nav-link" key={page.path} to={page.path}>
                {page.title}
              </Link>
            ))}
          </nav>
        ) : null}
        <div className="ms-auto hidden items-center gap-2 lg:flex">
          {/* Below 80rem the row has no room for it; the footer and the open-source page link to the repository. */}
          {shared.githubNav ? (
            <a className="nav-link max-xl:hidden" href={shared.githubNav.href}>
              {shared.githubNav.label}
            </a>
          ) : null}
          <ThemeSwitch />
          {SIGN_IN_URL ? (
            <a className="nav-link" href={SIGN_IN_URL}>
              {shell.header.signIn}
            </a>
          ) : null}
          <ButtonLink to={ACCESS_CTA.to} variant="outline">
            {ACCESS_CTA.label}
          </ButtonLink>
        </div>
        <details className="mobile-menu ms-auto lg:hidden" ref={menu}>
          <summary
            aria-label={shell.header.menuLabel}
            className="inline-flex size-11 items-center justify-center rounded-md border bg-background text-foreground"
          >
            <MenuIcon aria-hidden="true" className="icon-open size-5" />
            <XIcon aria-hidden="true" className="icon-close size-5" />
          </summary>
          <div className="mobile-menu-panel">
            {navPages.length ? (
              <nav aria-label={shell.header.mobileNavLabel} className="container-site flex flex-col py-3">
                {navPages.map((page) => (
                  <Link
                    activeOptions={{ exact: notFound || exactLink(page.path) }}
                    className="flex min-h-12 items-center border-b font-medium text-base last:border-b-0"
                    key={page.path}
                    onClick={closeMenu}
                    to={page.path}
                  >
                    {page.title}
                  </Link>
                ))}
                {shared.githubNav ? (
                  <a className="flex min-h-12 items-center border-b font-medium text-base last:border-b-0" href={shared.githubNav.href}>
                    {shared.githubNav.label}
                  </a>
                ) : null}
              </nav>
            ) : null}
            <div className="container-site flex flex-col gap-3 border-t py-4">
              <ButtonLink className="w-full" onClick={closeMenu} size="lg" to={ACCESS_CTA.to}>
                {ACCESS_CTA.label}
              </ButtonLink>
              {SIGN_IN_URL ? (
                <ButtonLink className="w-full" href={SIGN_IN_URL} size="lg" variant="outline">
                  {shell.header.signIn}
                </ButtonLink>
              ) : null}
              <div className="flex items-center justify-between pt-1">
                <span className="text-muted-foreground text-sm">{shell.header.themeLabel}</span>
                <ThemeSwitch />
              </div>
            </div>
          </div>
        </details>
      </div>
    </header>
  );
}

const footerGroups: { label: string; sections: string[] }[] = [
  { label: shell.footer.groups.product, sections: ['product'] },
  { label: shell.footer.groups.developers, sections: ['developers'] },
  { label: shell.footer.groups.compare, sections: ['compare'] },
  { label: shell.footer.groups.resources, sections: ['resources'] },
  { label: shell.footer.groups.company, sections: ['company', 'legal'] },
];

export function SiteFooter() {
  const notFound = useNotFound();
  return (
    <footer className="mt-24 border-t bg-[var(--surface-sunken)]">
      <div className="container-site grid gap-12 py-14 md:grid-cols-[1.2fr_2fr]">
        <div className="flex flex-col gap-4">
          <p className="self-start">
            <Wordmark className="h-9 w-auto" />
            <span className="sr-only">{shell.footer.brandName}</span>
          </p>
          <p className="max-w-xs text-muted-foreground text-sm leading-relaxed">
            {shell.footer.brandLine}
            <br />
            {shared.footerTagline}
          </p>
        </div>
        <div className="grid grid-cols-2 gap-8 sm:grid-cols-3 lg:grid-cols-5">
          {footerGroups.map((group) => {
            const pages = siteMap.filter((page) => page.inFooter && page.ready && group.sections.includes(page.section));
            if (pages.length === 0) {
              return null;
            }
            return (
              <section key={group.label}>
                <h2 className="font-medium text-sm">{group.label}</h2>
                <ul className="mt-3 flex flex-col">
                  {pages.map((page) => (
                    <li key={page.path}>
                      <Link
                        activeOptions={{ exact: notFound || exactLink(page.path) }}
                        className="inline-flex min-h-9 items-center text-muted-foreground text-sm hover:text-foreground"
                        to={page.path}
                      >
                        {page.footerTitle ?? page.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      </div>
      <div className="container-site flex flex-col gap-2 border-t py-6 text-muted-foreground text-sm sm:flex-row sm:items-center sm:justify-between">
        <p>
          {shell.footer.copyright.before}
          {shell.footer.copyright.holder}
          {shell.footer.copyright.after}
        </p>
        <p>
          {'href' in shell.footer.source ? (
            <a className="hover:text-foreground" href={shell.footer.source.href}>
              {shell.footer.source.label}
            </a>
          ) : (
            shell.footer.source.pending
          )}
        </p>
      </div>
    </footer>
  );
}
