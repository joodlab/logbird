import type { HistogramResponse } from '@logbird/contracts';
import { ChartContainer, ChartTooltip } from '@logbird/ui/components/ui/chart';
import { cn } from '@logbird/ui/lib/utils';
import { useMemo, useRef, useState } from 'react';
import { Bar, BarChart, CartesianGrid, ReferenceArea, XAxis, YAxis } from 'recharts';
import { formatAxis } from '@/lib/format';
import { useConsoleZone } from '@/lib/time-zone';
import { OutcomeTooltip } from './chart-tooltip';
import { outcomeChartConfig, SERIES, timeTicks, toSeries } from './outcome-series';

interface EventHistogramProps {
  data: HistogramResponse | undefined;
  height?: number;
  /** Called with the selected window after a drag (or a single bucket click). */
  onZoom?: (fromMs: number, toMs: number) => void;
  className?: string;
  loading?: boolean;
  /**
   * The bars belong to an earlier query (the current one was rejected): dim them, say so, and turn zoom off, which
   * would otherwise apply a new range to the broken query.
   */
  stale?: boolean;
}

interface ChartPointerState {
  activeLabel?: string | number;
  activeTooltipIndex?: number | string | null;
}

/** Stacked outcome bars. Drag across bars to zoom the time range; click one bar to zoom into it. */
export function EventHistogram({ data, height = 120, onZoom: onZoomProp, className, loading, stale = false }: EventHistogramProps) {
  const onZoom = stale ? undefined : onZoomProp;
  const rows = useMemo(() => toSeries(data), [data]);
  const interval = data?.interval ?? 60;
  const zone = useConsoleZone();
  // the formatters read the console zone; recompute when it changes.
  const axis = useMemo(() => timeTicks(rows, interval), [rows, interval, zone]);
  const [drag, setDrag] = useState<{ start: number; end: number } | null>(null);
  // The bar the keyboard (arrow keys) last moved to, read from the tooltip: Enter or Space zooms to it.
  const active = useRef<number | null>(null);

  const pointTs = (state: ChartPointerState | null | undefined): number | null => {
    if (!state) return null;
    if (typeof state.activeLabel === 'number') return state.activeLabel;
    const index = Number(state.activeTooltipIndex);
    return Number.isFinite(index) ? (rows[index]?.ts ?? null) : null;
  };

  const finish = () => {
    if (drag && onZoom) {
      const from = Math.min(drag.start, drag.end);
      const to = Math.max(drag.start, drag.end) + interval * 1000;
      onZoom(from, to);
    }
    setDrag(null);
  };

  return (
    <div className={cn('relative select-none', className)} data-stale={stale || undefined}>
      {stale ? (
        <span
          className="absolute end-4 top-1 z-10 rounded-md border bg-background/90 px-1.5 py-0.5 text-[11px] text-muted-foreground shadow-xs"
          data-testid="histogram-stale"
        >
          From the last query that ran
        </span>
      ) : null}
      <ChartContainer
        className={cn('aspect-auto w-full transition-opacity', stale ? 'opacity-45' : loading && 'opacity-60')}
        onKeyDown={(event) => {
          if (!onZoom || (event.key !== 'Enter' && event.key !== ' ') || active.current === null) return;
          event.preventDefault();
          onZoom(active.current, active.current + interval * 1000);
        }}
        config={outcomeChartConfig}
        style={{ height }}
      >
        <BarChart
          aria-label={`Events per interval by outcome. Arrow keys move between bars.${onZoom ? ' Enter zooms to the bar.' : ''}`}
          barCategoryGap={1}
          className={onZoom ? 'cursor-crosshair' : undefined}
          data={rows}
          margin={{ top: 4, right: 16, bottom: 0, left: 0 }}
          onMouseDown={(state) => {
            if (!onZoom) return;
            const ts = pointTs(state as ChartPointerState);
            if (ts !== null) setDrag({ start: ts, end: ts });
          }}
          onMouseLeave={() => setDrag(null)}
          onMouseMove={(state) => {
            if (!drag) return;
            const ts = pointTs(state as ChartPointerState);
            if (ts !== null) setDrag((d) => (d ? { ...d, end: ts } : d));
          }}
          onMouseUp={finish}
        >
          <CartesianGrid stroke="var(--border)" vertical={false} />
          <XAxis axisLine={false} dataKey="ts" interval={0} tickFormatter={axis.format} tickLine={false} tickMargin={6} ticks={axis.ticks} />
          <YAxis allowDecimals={false} axisLine={false} tickCount={3} tickFormatter={formatAxis} tickLine={false} width={40} />
          <ChartTooltip
            content={({ active: isActive, payload }) => {
              active.current = isActive ? ((payload?.[0]?.payload as { ts?: number } | undefined)?.ts ?? null) : null;
              return isActive && !drag ? (
                <OutcomeTooltip
                  hint={onZoom ? 'Drag to zoom. Click or press Enter to zoom to this bar.' : undefined}
                  interval={interval}
                  row={payload?.[0]?.payload}
                />
              ) : null;
            }}
            cursor={{ fill: 'var(--foreground)', fillOpacity: 0.05 }}
            isAnimationActive={false}
          />
          {SERIES.map((k) => (
            <Bar
              dataKey={k}
              fill={`var(--color-${k})`}
              fillOpacity={k === 'success' ? 0.75 : 0.95}
              isAnimationActive={false}
              key={k}
              // One event beside a very tall bar still shows. By index: the value given here is the top of the stack.
              minPointSize={(_, index) => (rows[index]?.[k] ? 2 : 0)}
              stackId="o"
            />
          ))}
          {drag && drag.start !== drag.end ? (
            <ReferenceArea
              fill="var(--brand)"
              fillOpacity={0.12}
              stroke="var(--brand)"
              strokeOpacity={0.5}
              x1={Math.min(drag.start, drag.end)}
              x2={Math.max(drag.start, drag.end)}
            />
          ) : null}
        </BarChart>
      </ChartContainer>
    </div>
  );
}
