import type { AlertRule } from '@logbird/contracts';
import { TypePill } from '@logbird/ui/components/badges';
import { Link } from '@tanstack/react-router';
import { ChevronRightIcon } from 'lucide-react';
import { useState } from 'react';
import { conditionText, ruleNotices } from './alert-text';
import { ShowMore } from './open-alerts';

const SUMMARY = 10;

export function RuleList({ projectId, rules }: { projectId: string; rules: AlertRule[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? rules : rules.slice(0, SUMMARY);
  return (
    <>
      <ul className="divide-y" data-testid="alert-rules">
        {shown.map((rule) => {
          const [notice] = ruleNotices(rule);
          return (
            <li key={rule.id}>
              <Link
                className="flex items-center gap-3 px-4 py-2.5 outline-none transition-colors hover:bg-muted/50 focus-visible:bg-muted/50"
                params={{ projectId }}
                search={(prev) => ({ ...prev, rule: rule.id })}
                to="/p/$projectId/alerts"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate font-medium text-sm">{rule.name}</span>
                  <span className="truncate text-muted-foreground text-sm">{conditionText(rule)}</span>
                </span>
                {notice ? <TypePill tone={notice.problem ? 'warning' : 'neutral'}>{notice.label}</TypePill> : null}
                <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
              </Link>
            </li>
          );
        })}
      </ul>
      {shown.length < rules.length ? <ShowMore onClick={() => setAll(true)}>Show {rules.length - shown.length} more</ShowMore> : null}
    </>
  );
}
