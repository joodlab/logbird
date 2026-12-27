type CheckStatus = 'pass' | 'warn' | 'fail' | 'skipped';
export interface Check {
  id: string;
  status: CheckStatus;
  detail: string;
  /** What to do about it. */
  fix?: string;
}
export interface OpsReport {
  schemaVersion: 1;
  command: string;
  /** False for a plan: nothing was created, changed or sent. */
  executed: boolean;
  /** No check failed. A skipped check proves nothing, so read those too. */
  ok: boolean;
  plan: string[];
  checks: Check[];
  next: string[];
  data?: unknown;
}

export const pass = (id: string, detail: string): Check => ({ id, status: 'pass', detail });
export const skipped = (id: string, detail: string, fix?: string): Check => ({ id, status: 'skipped', detail, ...(fix ? { fix } : {}) });
export const warn = (id: string, detail: string, fix?: string): Check => ({ id, status: 'warn', detail, ...(fix ? { fix } : {}) });
export const fail = (id: string, detail: string, fix?: string): Check => ({ id, status: 'fail', detail, ...(fix ? { fix } : {}) });

export function report(command: string, parts: Partial<Omit<OpsReport, 'schemaVersion' | 'command' | 'ok'>>): OpsReport {
  const checks = parts.checks ?? [];
  return {
    schemaVersion: 1,
    command,
    executed: false,
    plan: [],
    next: [],
    ...parts,
    checks,
    ok: checks.every((check) => check.status !== 'fail'),
  };
}

const LABEL: Record<CheckStatus, string> = { pass: 'PASS   ', warn: 'WARN   ', fail: 'FAIL   ', skipped: 'SKIPPED' };
export function reportText({ command, executed, ok, plan, checks, next }: OpsReport): string {
  const lines = [
    ...(plan.length ? [executed ? 'Done' : 'Plan', ...plan.map((step, index) => `  ${index + 1}. ${step}`), ''] : []),
    ...(checks.length
      ? [
          'Checks',
          ...checks.flatMap(({ id, status, detail, fix }) => [`  ${LABEL[status]}  ${id}: ${detail}`, ...(fix ? [`           ${fix}`] : [])]),
          '',
        ]
      : []),
    ...(next.length ? ['Next', ...next.map((step) => `  ${step}`), ''] : []),
  ];
  const count = (status: CheckStatus) => checks.filter((check) => check.status === status).length;
  const open = count('skipped') ? ` ${count('skipped')} not checked.` : '';
  if (!executed && plan.length)
    lines.push(ok ? 'Nothing was changed. Add --execute to run the plan.' : `${count('fail')} failed. Nothing was changed.`);
  else lines.push(ok ? `logbird ${command}: no check failed.${open}` : `logbird ${command}: ${count('fail')} failed.${open}`);
  return `${lines.join('\n')}\n`;
}
