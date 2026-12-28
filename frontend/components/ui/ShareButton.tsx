'use client';

import { useEffect, useRef, useState } from 'react';
import Icon from './Icon';
import styles from './ShareButton.module.scss';

type Result = 'copied' | 'failed';

const RESULT_MS = 2000;
const RESULT_LABEL: Record<Result, string> = { copied: 'Copied', failed: 'Copy failed' };

/** Shares the page it sits on, without its query. `compact` is the icon alone. */
export default function ShareButton({ title, compact = false }: { title: string; compact?: boolean }) {
  // A new object per click, so a second copy restarts the timer.
  const [shown, setShown] = useState<{ result: Result } | null>(null);

  useEffect(() => {
    if (!shown) return;
    const timer = window.setTimeout(() => setShown(null), RESULT_MS);
    return () => window.clearTimeout(timer);
  }, [shown]);

  // A second tap while the share menu opens is refused, and must not fall through to copying.
  const sharing = useRef(false);

  const share = async () => {
    if (sharing.current) return;
    const url = window.location.origin + window.location.pathname;
    // Desktop browsers have a share dialog too, but there a copied link is the quicker way.
    if (typeof navigator.share === 'function' && window.matchMedia('(pointer: coarse)').matches) {
      sharing.current = true;
      try {
        await navigator.share({ title, url });
        return;
      } catch (error) {
        // Closing the share menu rejects as well.
        if (error instanceof DOMException && error.name === 'AbortError') return;
      } finally {
        sharing.current = false;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setShown({ result: 'copied' });
    } catch {
      setShown({ result: 'failed' });
    }
  };

  const result = shown?.result;
  return (
    <>
      <button
        type="button"
        className={`${compact ? styles.compact : styles.button} ${result === 'copied' ? styles.copied : ''}`}
        aria-label={`Share ${title}`}
        onClick={share}
      >
        <Icon name={result === 'copied' ? 'check' : result === 'failed' ? 'close' : 'share'} size={17} />
        {!compact && <span>{result ? RESULT_LABEL[result] : 'Share'}</span>}
      </button>
      <span className={styles.status} role="status">
        {result ? RESULT_LABEL[result] : ''}
      </span>
    </>
  );
}
