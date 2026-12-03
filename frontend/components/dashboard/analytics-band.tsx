'use client';

import { AreaChartCard } from '@/components/application/charts/area-chart-card';
import { ComboChartCard } from '@/components/application/charts/combo-chart-card';
import type { DayBucket, WeekComboPoint } from './dashboard-data';

const count = (n: number) => String(Math.round(n));

export function formatRecordedSince(value: string, timezone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    month: 'short',
    day: 'numeric',
    timeZone: timezone,
  };
  try {
    return `Recorded since ${new Intl.DateTimeFormat('en', options).format(new Date(value))}`;
  } catch {
    return `Recorded since ${new Intl.DateTimeFormat('en', { ...options, timeZone: 'UTC' }).format(new Date(value))}`;
  }
}

/**
 * The dashboard charts row: two friendly BoardUI cards on real run aggregates
 * derived server-side in dashboard-data.ts. Client component because the
 * cards are interactive and format functions cannot cross the RSC boundary.
 */
export function AnalyticsBand({
  daily,
  combo,
  settlementHistoryFrom,
  timezone,
}: {
  daily: DayBucket[];
  combo: WeekComboPoint[];
  settlementHistoryFrom: string | null;
  timezone: string;
}) {
  const points = daily.map((d) => ({
    label: d.label,
    completed: d.completed,
    failed: d.failed,
  }));
  return (
    <div className='grid grid-cols-1 gap-4 lg:grid-cols-2'>
      <AreaChartCard
        title='Runs finished'
        data={points}
        series={[
          {
            key: 'completed',
            label: 'Completed',
            color: 'var(--color-chart-7)',
            activeColor: 'var(--color-chart-7-active)',
          },
          {
            key: 'failed',
            label: 'Failed',
            color: 'var(--color-chart-3)',
            activeColor: 'var(--color-chart-3-active)',
          },
        ]}
        range={settlementHistoryFrom
          ? formatRecordedSince(settlementHistoryFrom, timezone)
          : 'No exact settlement history yet'}
        format={count}
        tiles
      />
      <ComboChartCard
        title='Runs per week'
        data={combo}
        bar={{
          key: 'runs',
          label: 'Runs',
          color: 'var(--color-chart-6)',
          activeColor: 'var(--color-chart-6-active)',
          format: count,
        }}
        line={null}
        range='Last 8 weeks'
      />
      <div className='sr-only'>
        <table>
          <caption>{timezone === 'UTC' ? 'Runs finished by UTC day' : `Runs finished by day (${timezone})`}</caption>
          <thead><tr><th>Day</th><th>Completed</th><th>Failed</th></tr></thead>
          <tbody>{daily.map((row) => <tr key={row.key}><th>{row.label}</th><td>{row.completed}</td><td>{row.failed}</td></tr>)}</tbody>
        </table>
        <table>
          <caption>{timezone === 'UTC' ? 'Runs created by UTC week' : `Runs created by week (${timezone})`}</caption>
          <thead><tr><th>Week</th><th>Runs</th></tr></thead>
          <tbody>{combo.map((row) => <tr key={row.label}><th>{row.label}</th><td>{row.runs}</td></tr>)}</tbody>
        </table>
      </div>
    </div>
  );
}
