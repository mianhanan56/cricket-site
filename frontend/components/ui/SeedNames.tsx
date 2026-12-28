'use client';

import { useMemo } from 'react';
import { seedNames, type NameSeed } from '@/lib/api';

/** Names a server render resolved, held in the browser before any refresh asks for them. */
export default function SeedNames({ names }: { names: (NameSeed | undefined)[] }) {
  // In render, not an effect: every refresh starts in an effect, and this must land first.
  useMemo(() => names.forEach((seed) => seedNames(seed)), [names]);
  return null;
}
