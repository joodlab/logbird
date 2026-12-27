import type { HistogramResponse } from '@logbird/contracts';
import { ChartContainer, ChartTooltip } from '@logbird/ui/components/ui/chart';
import { cn } from '@logbird/ui/lib/utils';
import { useMemo, useState } from 'react';
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from 'recharts';
import { formatAxis } from '@/lib/format';
import { useConsoleZone } from '@/lib/time-zone';
import { OutcomeTooltip } from './chart-tooltip';
import { isIsolated, outcomeChartConfig, SERIES, type SeriesKey, timeTicks, toSeries } from './outcome-series';

/** Side of the square that marks an isolated point. */
const DOT = 6;

interface OutcomeAreaChartProps {
  data: HistogramResponse | undefined;
  height?: number;
  /** Click a band (or a legend chip) → filter by that outcome. */
  onSelectOutcome?: (outcome: SeriesKey) => void;
  className?: string;
}

/** Stacked area of events by outcome. Bands and legend chips are clickable. */
export function OutcomeAreaChart({ data, height = 240, onSelectOutcome, className }: OutcomeAreaChartProps) {
  const rows = useMemo(() => toSeries(data), [data]);
  const [hover, setHover] = useState<SeriesKey | null>(null);
  const present = SERIES.filter((k) => rows.some((r) => r[k] > 0));
  const interval = data?.interval ?? 60;
  const zone = useConsoleZone();
  // the formatters read the console zone; recompute when it changes.
  const axis = useMemo(() => timeTicks(rows, interval), [rows, interval, zone]);

  return (
    <div className={cn('flex flex-col gap-3', className)}>
      <ChartContainer className="aspect-auto w-full" config={outcomeChartConfig} style={{ height }}>
        <AreaChart
          aria-label="Events by outcome over time. Arrow keys move between points."
          data={rows}
          margin={{ top: 8, right: 16, bottom: 0, left: 0 }}
        >
          <CartesianGrid stroke="var(--border)" strokeDasharray="0" vertical={false} />
          <XAxis
            axisLine={false}
            dataKey="ts"
            interval={0}
            scale="time"
            tickFormatter={axis.format}
            ticks={axis.ticks}
            tickLine={false}
            tickMargin={8}
            type="number"
            domain={['dataMin', 'dataMax']}
          />
          <YAxis allowDecimals={false} axisLine={false} tickFormatter={formatAxis} tickLine={false} width={40} />
          <ChartTooltip
            content={({ active, payload }) =>
              active ? (
                <OutcomeTooltip
                  hint={onSelectOutcome ? 'Click a band to open these events' : undefined}
                  interval={interval}
                  row={payload?.[0]?.payload}
                />
              ) : null
            }
            cursor={{ stroke: 'var(--foreground)', strokeOpacity: 0.15 }}
          />
          {SERIES.map((k) => (
            <Area
              activeDot={false}
              className={onSelectOutcome ? 'cursor-pointer' : undefined}
              dataKey={k}
              dot={({ cx = 0, cy = 0, index }) =>
                isIsolated(rows, index, k) ? (
                  <rect data-outcome={k} fill={`var(--color-${k})`} height={DOT} key={index} width={DOT} x={cx - DOT / 2} y={cy - DOT / 2} />
                ) : (
                  <g key={index} />
                )
              }
              fill={`var(--color-${k})`}
              fillOpacity={(k === 'success' ? 0.2 : 0.7) * (hover && hover !== k ? 0.35 : 1)}
              isAnimationActive={false}
              key={k}
              onClick={() => onSelectOutcome?.(k)}
              onMouseEnter={() => setHover(k)}
              onMouseLeave={() => setHover(null)}
              stackId="1"
              // Only the base series draws a line: stacked zero-height series would otherwise trace colored
              // strokes along the top edge of the success band.
              stroke={k === 'success' ? `var(--color-${k})` : 'none'}
              strokeOpacity={hover && hover !== k ? 0.4 : 1}
              strokeWidth={1.5}
              type="linear"
            />
          ))}
        </AreaChart>
      </ChartContainer>
      <div className="flex flex-wrap items-center gap-1.5">
        {(present.length ? present : SERIES.slice(0, 1)).map((k) => (
          <button
            className="flex h-6 items-center gap-1.5 rounded-md px-1.5 text-muted-foreground text-xs outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            disabled={!onSelectOutcome}
            key={k}
            onClick={() => onSelectOutcome?.(k)}
            onMouseEnter={() => setHover(k)}
            onMouseLeave={() => setHover(null)}
            type="button"
          >
            <span className="size-2" style={{ background: outcomeChartConfig[k].color }} />
            {outcomeChartConfig[k].label}
          </button>
        ))}
      </div>
    </div>
  );
}
