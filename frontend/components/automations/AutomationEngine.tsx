'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { LiveEvent } from '@/types';
import { useApiMatches } from '@/hooks/useApiMatches';
import { getApiEvents } from '@/lib/api';
import { isTopicLive, subscribeLive } from '@/lib/live/socket';
import {
  matchInScope,
  playerInScope,
  recordFire,
  triggerSpec,
  useAutomations,
  type Automation,
  type ScopeContext,
} from '@/lib/automations';
import { claimEvent, pushNotification } from '@/lib/notifications';
import { useFollows } from '@/lib/follows';
import { followRules, isFollowRule, useFollowAlerts } from '@/lib/followAlerts';
import { pushSends, pushStore } from '@/lib/push';
import { useNotificationPermission } from './useNotificationPermission';

const LIST_INTERVAL_MS = 15_000;
// With neither the socket nor the long poll getting through, the same events are asked for instead.
const FALLBACK_MS = 15_000;
const MAX_FEED_MATCHES = 6;
// A tab frozen, asleep or cut off for longer than this hears of it as history, not as an alert.
const NEWS_MS = 5 * 60_000;

/**
 * One engine per browser, however many tabs are open: the Web Locks API hands
 * the lock to a single tab and passes it on when that tab closes. Without the
 * API every tab runs, and the shared fired-event ledger keeps them from doubling up.
 */
function useEngineLock(wanted: boolean): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    if (!navigator.locks) {
      setHeld(true);
      return;
    }
    const controller = new AbortController();
    navigator.locks
      .request('pulsecrease-alert-engine', { signal: controller.signal }, () => {
        setHeld(true);
        return new Promise<void>((release) => controller.signal.addEventListener('abort', () => release()));
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      setHeld(false);
    };
  }, [wanted]);
  return held;
}

/**
 * Checks what the Worker sees happen against the reader's alerts while a tab is open. With the site
 * closed they are the Worker's to send (lib/push.ts), and what it sends is not raised again here.
 */
export default function AutomationEngine() {
  const automations = useAutomations();
  const follows = useFollows();
  const prefs = useFollowAlerts();
  // Following is an alert of its own: the reader's rules plus the ones their follows imply.
  const active = useMemo(
    () =>
      [...automations, ...followRules(follows, prefs)].filter(
        (a) => a.enabled && a.triggers.some((t) => triggerSpec(t).available)
      ),
    [automations, follows, prefs]
  );
  const held = useEngineLock(active.length > 0);

  const [permission] = useNotificationPermission();
  // A hidden tab keeps checking only when a browser notification is waiting on it.
  const background = permission === 'granted' && active.some((a) => a.action.system);

  if (!held) return null;
  return active.length > 0 ? <Runner rules={active} background={background} /> : null;
}

function Runner({ rules, background }: { rules: Automation[]; background: boolean }) {
  const follows = useFollows();
  const { matches } = useApiMatches({ intervalMs: LIST_INTERVAL_MS, background });

  const ctx = useMemo<ScopeContext>(
    () => ({
      followedTeams: new Set(follows.teams.map((t) => t.id)),
      followedSeries: new Set(follows.series.map((s) => s.id)),
    }),
    [follows]
  );

  // One event, one notification: two alerts that both cover a wicket still send it once.
  const deliver = (firing: LiveEvent): boolean => {
    const m = matches.find((x) => x.id === firing.matchId);
    if (!m) return false;
    const matched = rules.filter(
      (rule) =>
        rule.triggers.includes(firing.trigger) &&
        matchInScope(rule.scope, m, ctx) &&
        playerInScope(rule.scope, firing)
    );
    if (!matched.length || !claimEvent(`event:${firing.key}`)) return true;
    matched.forEach((rule) => !isFollowRule(rule.id) && recordFire(rule.id));
    pushNotification({
      kind: triggerSpec(firing.trigger).notification,
      title: firing.title,
      body: firing.body,
      href: firing.href,
      automationId: matched[0].id,
      eventKey: firing.key,
      system:
        matched.some((rule) => rule.action.system) &&
        !pushSends(pushStore.get(), firing, m),
    });
    return true;
  };

  const feedRules = rules.filter((r) => r.triggers.some((t) => triggerSpec(t).feed));
  // Keyed on the scopes, not the count: editing an alert's team must move its watchers.
  const feedScopes = feedRules.map((r) => `${r.scope.kind}:${(r.scope.picks ?? []).map((p) => p.id).join(',')}`).join('|');
  const feedTargets = useMemo(
    () =>
      feedRules.length
        ? matches
            .filter((m) => m.status === 'LIVE' && feedRules.some((r) => matchInScope(r.scope, m, ctx)))
            .slice(0, MAX_FEED_MATCHES)
        : [],
    // `feedRules` is rebuilt every render; `feedScopes` is what it contributes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [matches, ctx, feedScopes]
  );

  return (
    <>
      <EventWatcher onEvent={deliver} background={background} />
      {feedTargets.map((m) => (
        <EventWatcher key={m.id} matchId={m.id} onEvent={deliver} background={background} />
      ))}
    </>
  );
}

/**
 * Every match's events, or one match's balls. The first answer is what had already happened when this
 * tab began to listen.
 */
function EventWatcher({
  matchId = null,
  onEvent,
  background,
}: {
  matchId?: string | null;
  /** False when the event's match isn't known here yet, to be offered it again. */
  onEvent: (e: LiveEvent) => boolean;
  background: boolean;
}) {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const waiting = useRef<Array<{ event: LiveEvent; until: number }>>([]);

  useEffect(() => {
    const topic = matchId ? `balls:${matchId}` : 'events';
    const seen = new Set<string>();
    let learned = false;
    // `ts` is the Worker's clock: this device's can be minutes out.
    const take = (events: LiveEvent[], ts: number) => {
      const fresh = events.filter((e) => !seen.has(e.key)).sort((a, b) => a.at - b.at);
      for (const event of fresh) {
        seen.add(event.key);
        if (!learned || ts - event.at >= NEWS_MS || onEventRef.current(event)) continue;
        waiting.current.push({ event, until: Date.now() + NEWS_MS });
      }
      learned = true;
    };

    const controller = new AbortController();
    const timer = setInterval(() => {
      if (isTopicLive(topic) || (!background && document.visibilityState === 'hidden')) return;
      getApiEvents(matchId, { signal: controller.signal })
        .then((answer) => {
          if (!controller.signal.aborted && Array.isArray(answer?.events)) take(answer.events, answer.ts);
        })
        .catch(() => undefined);
    }, FALLBACK_MS);

    const off = subscribeLive(topic, (frame) => Array.isArray(frame.data) && take(frame.data as LiveEvent[], frame.ts), { background });
    return () => {
      off();
      clearInterval(timer);
      controller.abort();
    };
  }, [matchId, background]);

  // The match list renders this again as it arrives.
  useEffect(() => {
    if (waiting.current.length) waiting.current = waiting.current.filter((w) => w.until > Date.now() && !onEvent(w.event));
  });

  return null;
}
