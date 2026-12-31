// Added to the generated service worker by next-pwa: shows push alerts and opens what they are about.
import { readPushMessage, safePath } from '../lib/pushMessage';

// The app compiles against the DOM library, which has none of the service worker's own types.
interface WindowClient {
  url: string;
  focus(): Promise<WindowClient>;
  navigate(url: string): Promise<WindowClient | null>;
}
interface WorkerEvent extends Event {
  waitUntil(work: Promise<unknown>): void;
}
interface PushEvent extends WorkerEvent {
  data: { text(): string } | null;
}
interface NotificationEvent extends WorkerEvent {
  notification: Notification;
}
interface SubscriptionChangeEvent extends WorkerEvent {
  oldSubscription?: PushSubscription | null;
  newSubscription?: PushSubscription | null;
}
interface WorkerScope {
  registration: ServiceWorkerRegistration;
  clients: {
    matchAll(options: { type: 'window' }): Promise<WindowClient[]>;
    openWindow(url: string): Promise<WindowClient | null>;
  };
  addEventListener(type: 'push', listener: (event: PushEvent) => void): void;
  addEventListener(type: 'notificationclick', listener: (event: NotificationEvent) => void): void;
  addEventListener(type: 'pushsubscriptionchange', listener: (event: SubscriptionChangeEvent) => void): void;
}

const sw = self as unknown as WorkerScope;

sw.addEventListener('push', (event) => {
  const { title, body, tag, href } = readPushMessage(event.data?.text());
  event.waitUntil(sw.registration.showNotification(title, { body, tag, icon: '/icons/192', data: { href } }));
});

sw.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const href = safePath((event.notification.data as { href?: unknown } | null)?.href);
  event.waitUntil(open(href));
});

async function open(href: string): Promise<void> {
  // Only a tab this worker controls can be moved to the page.
  const [tab] = await sw.clients.matchAll({ type: 'window' });
  try {
    if (tab) {
      await tab.focus();
      await tab.navigate(href);
      return;
    }
  } catch {
    // It closed meanwhile.
  }
  await sw.clients.openWindow(href);
}

// The browser changed this device's address by itself: pass the new one on, or alerts stop.
sw.addEventListener('pushsubscriptionchange', (event) => event.waitUntil(renew(event)));

async function renew({ oldSubscription, newSubscription }: SubscriptionChangeEvent): Promise<void> {
  if (!oldSubscription) return;
  const next = newSubscription ?? (await sw.registration.pushManager.subscribe(oldSubscription.options as PushSubscriptionOptionsInit));
  const swap = () =>
    fetch('/api/worker/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...next.toJSON(), replaces: oldSubscription.endpoint }),
    }).then((res) => res.status, () => 0);
  // The push service was busy, or the network was away. Nothing else tries again until the site is next opened.
  const status = await swap();
  if (status !== 0 && status !== 429 && status < 500) return;
  await new Promise((resolve) => setTimeout(resolve, 10_000));
  await swap();
}
