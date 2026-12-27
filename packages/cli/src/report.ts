import type { AppCoverage, CoverageReport, Failure, Item, Status } from './coverage.ts';
import type { AppPlan, InitReport } from './init.ts';

const LABELS: Record<Status, string> = {
  instrumented: 'Records an event in code',
  missing: 'Missing',
  unknown: 'Unknown',
  excluded: 'Excluded',
  'no-writes': 'No write found in the scanned source',
};
/** Reasons printed per item. A long handler can have dozens, and the first ones usually explain the rest. */
const SHOWN = 3;
const place = (item: { place?: { file: string; line: number } }): string => (item.place ? `  ${item.place.file}:${item.place.line}` : '');
const frameworks = (list: AppCoverage['frameworks']): string =>
  list.map(({ name, inventory }) => (inventory ? name : `${name} (not inventoried)`)).join(', ') || 'none';

function itemLines(item: Item): string[] {
  const actions = [...new Set(item.captures.flatMap((capture) => capture.action ?? []))];
  return [
    `    ${item.id}${place(item)}`,
    ...(item.reason === undefined ? [] : [`      ${item.reason}`]),
    ...(item.status === 'missing' || item.status === 'unknown' ? item.notes.slice(0, SHOWN).map((note) => `      ${note}`) : []),
    ...(item.status === 'unknown' && item.notes.length > SHOWN ? [`      And ${item.notes.length - SHOWN} more, listed with --json.`] : []),
    ...(item.status === 'instrumented' && actions.length ? [`      ${actions.join(', ')}`] : []),
  ];
}
/** `Booking.status` and `Booking.notes` as one line per model. */
function fieldLines(fields: string[]): string[] {
  const models = Map.groupBy(fields, (field) => field.split('.')[0]);
  return [...models].map(
    ([model, list]) => `    ${model}: ${list.map((field) => field.slice(field.indexOf('.') + 1).replace('*', 'the whole model')).join(', ')}`,
  );
}
const failureLines = ({ code, item, message, ...rest }: Failure): string[] => [`    ${code}  ${item}${place(rest)}`, `      ${message}`];

function appLines(app: AppCoverage): string[] {
  const lines = [`${app.app}  ${app.dir}`, `  Frameworks: ${frameworks(app.frameworks)}`];
  if (app.configured) {
    lines.push(`  Files read: ${app.files}`);
    for (const status of ['missing', 'unknown', 'instrumented', 'excluded', 'no-writes'] as const) {
      const items = app.items.filter((item) => item.status === status);
      if (items.length) lines.push('', `  ${LABELS[status]}: ${items.length}`, ...items.flatMap(itemLines));
    }
    const { safe, personal, secret, unclassified } = app.fields;
    if (safe + personal + secret + unclassified > 0)
      lines.push('', `  Fields: ${safe} safe, ${personal} personal, ${secret} secret, ${unclassified} unclassified`, ...fieldLines(app.unclassified));
  }
  if (app.warnings.length) lines.push('', '  Warnings', ...app.warnings.map((warning) => `    ${warning}`));
  if (app.diff) {
    const { failures, notices, resolved } = app.diff;
    lines.push(
      '',
      `  Compared with the baseline: ${failures.length === 0 ? 'nothing got worse' : `${failures.length} to fix`}`,
      ...failures.flatMap(failureLines),
    );
    if (notices.length) lines.push('', '  New and not followed (fails with --strict)', ...notices.flatMap(failureLines));
    if (resolved.length) lines.push('', '  Better than the baseline. Update it with --write-baseline', ...resolved.map((item) => `    ${item}`));
  }
  return lines;
}

export function coverageText(report: CoverageReport): string {
  const lines = report.apps.flatMap((app) => [...appLines(app), '']);
  for (const file of report.written) lines.push(`Wrote ${file}`);
  lines.push('This is an inventory of the code. It sent no event and did not check whether any event was delivered.');
  return `${lines.join('\n')}\n`;
}

function planLines(plan: AppPlan, written: boolean, show: boolean): string[] {
  const state = ({ action, same }: AppPlan['files'][number]) =>
    action === 'create' ? (written ? 'created' : 'create ') : same ? 'kept, unchanged' : 'kept, differs from what init would write';
  return [
    `${plan.app}  ${plan.dir}`,
    `  Frameworks: ${frameworks(plan.frameworks)}`,
    '',
    '  Files',
    ...plan.files.flatMap((file) => [
      `    ${state(file)}  ${file.path}`,
      ...(show
        ? [
            '',
            ...file.content
              .trimEnd()
              .split('\n')
              .map((line) => `      ${line}`.trimEnd()),
            '',
          ]
        : []),
    ]),
    ...(plan.exclusions.length ? ['', '  Excluded', ...plan.exclusions.flatMap(({ item, reason }) => [`    ${item}`, `      ${reason}`])] : []),
    ...(plan.decisions.length ? ['', `  Fields to classify: ${plan.decisions.length}`, ...fieldLines(plan.decisions)] : []),
    '',
    '  Next, by hand',
    ...plan.steps.map((step, index) => `    ${index + 1}. ${step}`),
  ];
}

export function initText(report: InitReport, show: boolean): string {
  const lines = report.apps.flatMap((plan) => [...planLines(plan, report.written, show), '']);
  lines.push(
    report.written ? 'Existing files were left as they are.' : 'Nothing was written. Add --show to read the files, and --write to create them.',
  );
  return `${lines.join('\n')}\n`;
}
