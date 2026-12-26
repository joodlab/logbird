import type { UsageFigure, WorkspaceUsage } from '@logbird/contracts';
import { formatNumber } from '@/lib/format';

const BYTE_UNITS = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
/** "512 bytes", "4.2 MB", in powers of 1,000. */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${unit === 0 ? formatNumber(value) : value.toFixed(value < 10 ? 1 : 0)} ${BYTE_UNITS[unit]}`;
}

/** A figure as far as it is known: one without evidence is never shown as 0. */
export function figureText(figure: UsageFigure, format: (value: number) => string = formatNumber): string {
  if (figure.value === null) return 'Not known';
  const value = format(figure.value);
  if (figure.basis === 'at_least') return `At least ${value}`;
  return figure.basis === 'estimated' ? `About ${value}` : value;
}

const DAY_MS = 86_400_000;
const monthFmt = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
/** Usage follows UTC days and months, whichever zone the console shows. */
export const utcMonth = (month: string): string => monthFmt.format(new Date(`${month}-01T00:00:00Z`));
export const utcDay = (at: string | number): string => dayFmt.format(new Date(at));
export const currentMonth = (now = Date.now()): string => new Date(now).toISOString().slice(0, 7);

const MONTHS_LISTED = 12;
/** The months to choose from, newest first: up to a year, back to when counting began, and always the one shown. */
export function monthChoices(shown: string | undefined, meteredSince: string | null | undefined, now = Date.now()): string[] {
  const current = currentMonth(now);
  const first = meteredSince?.slice(0, 7) ?? current;
  const [year = 0, month = 1] = current.split('-').map(Number);
  const listed = Array.from({ length: MONTHS_LISTED }, (_, back) => new Date(Date.UTC(year, month - 1 - back, 1)).toISOString().slice(0, 7));
  const choices = new Set([current, ...listed.filter((m) => m >= first), ...(shown ? [shown] : [])]);
  return [...choices].sort().reverse();
}

/** Events per UTC day over the whole month, all projects together. Null: the day was over before counting began. */
export function dailyEvents({ period, meteredSince, projects }: Pick<WorkspaceUsage, 'period' | 'meteredSince' | 'projects'>) {
  const totals = new Map<string, number>();
  for (const project of projects)
    for (const { day, events } of project.days) totals.set(day.slice(0, 10), (totals.get(day.slice(0, 10)) ?? 0) + events);
  const rows: { day: string; events: number | null }[] = [];
  for (let at = Date.parse(period.from); at < Date.parse(period.to); at += DAY_MS) {
    const day = new Date(at).toISOString().slice(0, 10);
    const counted = meteredSince !== null && day >= meteredSince.slice(0, 10);
    rows.push({ day, events: totals.get(day) ?? (counted ? 0 : null) });
  }
  return rows;
}
