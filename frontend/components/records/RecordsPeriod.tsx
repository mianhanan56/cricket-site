'use client';

import { useRouter } from 'next/navigation';
import FilterMenu from '@/components/ui/FilterMenu';
import { periodLabel, recordsPath } from '@/lib/records';

/** All-time or one of the finished years; each is its own page. */
export default function RecordsPeriod({ format, kind, period, years }: { format: string; kind: string; period: string; years: number[] }) {
  const router = useRouter();
  const options = [{ value: 'all-time', label: periodLabel('all-time') }, ...years.map((y) => ({ value: String(y), label: periodLabel(y) }))];
  return <FilterMenu label="Period" value={period} options={options} onChange={(v) => router.push(recordsPath(format, kind, v))} />;
}
