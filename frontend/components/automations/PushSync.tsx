'use client';

import { useEffect } from 'react';
import { useAutomations } from '@/lib/automations';
import { useFollows } from '@/lib/follows';
import { useFollowAlerts } from '@/lib/followAlerts';
import { pushConcerned, pushStore, pushWants, syncPush } from '@/lib/push';
import { useNotificationPermission } from './useNotificationPermission';

// Picking five teams in a row is one sign-up, not five.
const SETTLE_MS = 2_000;
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 30 * 60_000;

/** Keeps what the Worker holds in step with the follows and alerts, on whatever page they change. */
export default function PushSync() {
  const automations = useAutomations();
  const follows = useFollows();
  const prefs = useFollowAlerts();
  const { on } = pushStore.use();
  const [permission] = useNotificationPermission();

  useEffect(() => {
    if (!permission || !pushConcerned(pushStore.get())) return;
    const wants = pushWants(on, follows, prefs, automations);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retry = RETRY_MS;
    let stopped = false;

    const run = async () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if ((await syncPush(wants)) || stopped) return;
      timer = setTimeout(run, retry);
      retry = Math.min(retry * 2, MAX_RETRY_MS);
    };
    // Whatever is waiting goes at once when the page is being left, or the network is back.
    const flush = () => void (timer && run());
    const onHide = () => document.visibilityState === 'hidden' && flush();

    // Stopping alerts doesn't wait.
    if (wants) timer = setTimeout(run, SETTLE_MS);
    else void run();
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('online', flush);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('online', flush);
    };
  }, [on, follows, prefs, automations, permission]);

  return null;
}
