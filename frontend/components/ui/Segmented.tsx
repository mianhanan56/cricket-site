'use client';

import { useEffect, useRef } from 'react';
import { useActiveInView, useScrollFade } from '@/hooks/useScrollFade';
import styles from './Segmented.module.scss';

const HOVER_INTENT_MS = 80;

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  count?: number;
  /** Marks the live option with a signal. */
  live?: boolean;
}

/**
 * A row of mutually exclusive options. Arrow keys move between them, as a
 * radio group should.
 */
export default function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  onIntent,
  size = 'md',
  fill = false,
  className,
}: {
  label: string;
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (value: T) => void;
  /** An option hovered or focused, before it is picked: a chance to prefetch its page. */
  onIntent?: (value: T) => void;
  size?: 'sm' | 'md';
  /** On phones, share the row between the options instead of scrolling it. */
  fill?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useScrollFade(ref);
  // A pointer passing over the row isn't intent: only one that rests on an option.
  const timer = useRef<number | undefined>(undefined);
  const unhover = () => window.clearTimeout(timer.current);
  const hover = (v: T) => {
    unhover();
    timer.current = window.setTimeout(() => onIntent?.(v), HOVER_INTENT_MS);
  };
  useEffect(() => unhover, []);

  // Counts arriving later widen the row, so they re-check too.
  useActiveInView(ref, `${value}|${options.map((o) => `${o.label}${o.count ?? ''}`).join()}`);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const i = options.findIndex((o) => o.value === value);
    const next = options[(i + (e.key === 'ArrowRight' ? 1 : -1) + options.length) % options.length];
    onChange(next.value);
    requestAnimationFrame(() =>
      ref.current?.querySelector<HTMLButtonElement>(`[data-value="${next.value}"]`)?.focus()
    );
  };

  return (
    <div
      ref={ref}
      className={`${styles.group} ${size === 'sm' ? styles.sm : ''} ${fill ? styles.fill : ''} ${className ?? ''}`}
      role="radiogroup"
      aria-label={label}
      onKeyDown={onKeyDown}
    >
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            data-value={o.value}
            className={`${styles.option} ${on ? styles.on : ''}`}
            onClick={() => onChange(o.value)}
            onPointerEnter={onIntent && !on ? () => hover(o.value) : undefined}
            onPointerLeave={onIntent ? unhover : undefined}
            onFocus={onIntent && !on ? () => onIntent(o.value) : undefined}
          >
            {o.live && <span className={styles.live} aria-hidden="true" />}
            <span>{o.label}</span>
            {o.count !== undefined && <span className={styles.count}>{o.count}</span>}
          </button>
        );
      })}
    </div>
  );
}
