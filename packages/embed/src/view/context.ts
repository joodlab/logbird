import type { AuditEvent, ReadScope, ViewerClient } from '../client';
import type { HistorySource } from '../history';
import { ar, en, type Messages } from './messages';

/** A history, or one event with all of its changes. */
export type HistoryView = HistorySource | { kind: 'event'; eventId: string };

/** Your own words for the values your product sends. Return undefined to keep the recorded text. */
export interface Labels {
  action?: (action: string) => string | undefined;
  field?: (field: string) => string | undefined;
  recordType?: (type: string) => string | undefined;
}
export interface HistoryOptions {
  client: ViewerClient;
  view: HistoryView;
  /** A language tag such as `en` or `ar`. Other languages format dates and numbers but need `messages`. */
  locale?: string;
  /** Defaults to the direction of the language. */
  dir?: 'ltr' | 'rtl';
  /** An IANA time zone. Defaults to the reader's own. */
  timeZone?: string;
  messages?: Partial<Messages>;
  labels?: Labels;
  /** Choices of the category filter in the activity view. */
  categories?: readonly { label: string; actions: readonly string[] }[];
  /** 1 to 6, or false when the page already has a heading. */
  heading?: 1 | 2 | 3 | 4 | 5 | 6 | false;
  pageSize?: number;
  /** Called when the reader follows a link to another view. Return false to handle it in your page instead. */
  onNavigate?: (view: HistoryView) => boolean | void;
}

export interface Context {
  /** The options in use; callbacks are read when they are needed. */
  options(): HistoryOptions;
  t: Messages;
  locale: string;
  dir: 'ltr' | 'rtl';
  timeZone: string;
  number(value: number): string;
  plural(value: number): Intl.LDMLPluralRule;
  time(iso: string): string;
  fullTime(iso: string): string;
  navigate(view: HistoryView, opener: HTMLElement): void;
}

/** What a rebuild depends on. Callbacks are left out: they are read again each time they are used. */
export const layoutKey = ({ view, locale, dir, timeZone, categories, heading, pageSize }: HistoryOptions) =>
  JSON.stringify([view, locale, dir, timeZone, categories, heading, pageSize]);

const RTL = new Set(['ar', 'fa', 'he', 'ur']);

export function createContext(options: () => HistoryOptions, navigate: Context['navigate']): Context {
  const { locale = 'en', dir, timeZone, messages } = options();
  const language = new Intl.Locale(locale);
  // An audit time must read the same everywhere, so regional calendars are used only when the tag asks for one.
  const dates = language.calendar ? locale : new Intl.Locale(locale, { calendar: 'gregory' }).toString();
  const short = new Intl.DateTimeFormat(dates, { dateStyle: 'medium', timeStyle: 'short', timeZone });
  const full = new Intl.DateTimeFormat(dates, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
    timeZone,
  });
  const numbers = new Intl.NumberFormat(locale);
  const plurals = new Intl.PluralRules(locale);
  return {
    options,
    t: { ...(language.language === 'ar' ? ar : en), ...messages },
    locale,
    dir: dir ?? (RTL.has(language.language) ? 'rtl' : 'ltr'),
    timeZone: short.resolvedOptions().timeZone,
    number: (value) => numbers.format(value),
    plural: (value) => plurals.select(value),
    time: (iso) => short.format(new Date(iso)),
    fullTime: (iso) => full.format(new Date(iso)),
    navigate,
  };
}

export const actionLabel = (context: Context, action: string) => context.options().labels?.action?.(action) ?? action;
export const fieldLabel = (context: Context, field: string) => context.options().labels?.field?.(field) ?? field;
export const recordTypeLabel = (context: Context, type: string) => context.options().labels?.recordType?.(type) ?? type;

/** Your label for the action, else the recorded description, else the action itself. */
export const summaryOf = (context: Context, event: AuditEvent) =>
  context.options().labels?.action?.(event.action) || event.description || event.action;

export const masks = (scope: ReadScope | null, mask: NonNullable<ReadScope['mask']>[number]) => scope?.mask?.includes(mask) ?? false;

const PSEUDONYM = /^masked:([0-9a-f]{24})$/;
/** A name to show. A masked name keeps a short code, so a reader can still tell two hidden people apart. */
export function partyName(context: Context, party: { id: string; name: string; email?: string } | null): string {
  if (!party) return context.t.notRecorded;
  const shown = party.name || party.id || party.email || '';
  const code = masks(context.options().client.scope(), 'actor_email') ? PSEUDONYM.exec(shown)?.[1] : undefined;
  return code ? context.t.hiddenName(code.slice(0, 6)) : shown || context.t.notRecorded;
}
