import { type ChartConfig, ChartContainer, ChartTooltip } from '@logbird/ui/components/ui/chart';
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts';
import { formatAxis, pluralize } from '@/lib/format';
import { utcDay } from './usage-format';

const config = { events: { label: 'Events', color: 'var(--chart-1)' } } satisfies ChartConfig;

/** One bar per UTC day of the month. */
export function DailyEventsChart({ rows, month }: { rows: { day: string; events: number | null }[]; month: string }) {
  return (
    <ChartContainer className="aspect-auto h-36 w-full" config={config}>
      <BarChart
        aria-label={`Events per day in ${month}. Arrow keys move between days.`}
        barCategoryGap={2}
        data={rows}
        margin={{ top: 4, right: 0, bottom: 0, left: 0 }}
      >
        <CartesianGrid stroke="var(--border)" vertical={false} />
        <XAxis axisLine={false} dataKey="day" minTickGap={32} tickFormatter={utcDay} tickLine={false} tickMargin={8} />
        <YAxis allowDecimals={false} axisLine={false} interval={0} tickFormatter={formatAxis} tickLine={false} width={40} />
        <ChartTooltip
          content={({ active, payload }) => {
            const row = active ? (payload?.[0]?.payload as (typeof rows)[number] | undefined) : undefined;
            return row ? (
              <div className="rounded-lg border bg-popover px-3 py-2 text-xs shadow-lg">
                <span className="font-medium">{utcDay(row.day)}</span>{' '}
                <span className="tabular-nums">{row.events === null ? 'Not known' : pluralize(row.events, 'event')}</span>
              </div>
            ) : null;
          }}
          cursor={{ fill: 'var(--muted)' }}
        />
        <Bar dataKey="events" fill="var(--color-events)" isAnimationActive={false} minPointSize={(value) => (value ? 2 : 0)} />
      </BarChart>
    </ChartContainer>
  );
}
