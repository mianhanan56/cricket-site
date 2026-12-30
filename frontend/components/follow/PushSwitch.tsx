'use client';

import { useEffect, useId, useRef } from 'react';
import { useAutomations } from '@/lib/automations';
import { useFollowAlerts } from '@/lib/followAlerts';
import { useFollows } from '@/lib/follows';
import { pushWants, setPush, usePush } from '@/lib/push';
import { useNotificationPermission } from '../automations/useNotificationPermission';
import Icon from '../ui/Icon';
import styles from './FollowAlertsPanel.module.scss';

const FAULTS = {
  full: 'Alerts are full right now. Try again another day.',
  failed: 'That didn’t work. Check your connection and try again.',
};

const STEPS = [
  'Open PulseCrease in Safari and tap Share.',
  'Tap Add to Home Screen, then Add.',
  'Open PulseCrease from your Home Screen.',
  'Follow your teams there and turn on Alerts when closed.',
];

/** Alerts that arrive with the site closed: a switch, or on iPhone the steps that come before it. */
export default function PushSwitch() {
  const { support, on, busy, fault } = usePush();
  const follows = useFollows();
  const prefs = useFollowAlerts();
  const automations = useAutomations();
  const [permission, requestPermission] = useNotificationPermission();
  const id = useId();
  const active = on && permission === 'granted';

  if (support === 'install') return <InstallSteps />;
  if (support !== 'yes') return null;

  return (
    <div className={styles.push}>
      <div className={styles.titles}>
        <h3 className={styles.pushTitle} id={id}>
          Alerts when closed
        </h3>
        <p className={styles.sub}>Match start, wickets, 50s, 100s and results</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={active}
        aria-labelledby={id}
        aria-busy={busy}
        className={styles.switch}
        aria-disabled={busy}
        disabled={!active && (permission === 'denied' || !pushWants(true, follows, prefs, automations))}
        onClick={() => void setPush(!active, follows, prefs, automations, requestPermission)}
      >
        <span className={styles.track} aria-hidden="true" />
        {active ? 'On' : 'Off'}
      </button>
      <p className={styles.pushFault} role="status">
        {fault && FAULTS[fault]}
      </p>
    </div>
  );
}

function InstallSteps() {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();

  // A dialog left open would keep the page behind it inert after the panel goes.
  useEffect(() => {
    const dialog = ref.current;
    return () => dialog?.close();
  }, []);

  return (
    <div className={styles.browser}>
      <button type="button" className={styles.allow} onClick={() => ref.current?.showModal()}>
        <Icon name="bell" size={16} />
        Get alerts when closed
      </button>
      <dialog
        ref={ref}
        className={styles.dialog}
        aria-labelledby={id}
        onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
      >
        <div className={styles.dialogPanel}>
          <h2 className={styles.title} id={id}>
            Alerts on iPhone and iPad
          </h2>
          <ol className={styles.steps}>
            {STEPS.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <button type="button" className={styles.allow} onClick={() => ref.current?.close()}>
            Done
          </button>
        </div>
      </dialog>
    </div>
  );
}
