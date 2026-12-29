// Who a request is counted against, for every per-address limit.

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-f:]{2,39}$/;
const MAPPED = /^::ffff:(?=\d+\.)/;

/** An IPv4 address, or an IPv6 one's /64: one connection is given a whole /64 to pick addresses from. */
export function addressBucket(raw: string | null | undefined): string {
  const ip = (raw ?? '').trim().toLowerCase().replace(MAPPED, '');
  if (IPV4.test(ip)) return ip;
  if (!IPV6.test(ip)) return 'unknown';
  const [head, tail, extra] = ip.split('::');
  if (extra !== undefined) return 'unknown';
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return 'unknown';
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return 'unknown';
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/** A stand-in for an address that can be stored: made with a secret held elsewhere, and different every day. */
export async function addressCode(address: string, day: number, secret: string): Promise<string> {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const key = await crypto.subtle.importKey('raw', bytes(`push-limits:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(`${day}:${address}`)));
  return Array.from(mac.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}
