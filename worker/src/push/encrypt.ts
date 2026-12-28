// Web Push by hand on WebCrypto: the message encryption (RFC 8291, aes128gcm) and the
// signature that says who is sending (VAPID, RFC 8292).

export interface PushTarget {
  endpoint: string;
  /** The browser's public key and shared secret, base64url. */
  p256dh: string;
  auth: string;
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

const CURVE = { name: 'ECDH', namedCurve: 'P-256' } as const;
const RECORD_SIZE = 4096;
// Push services refuse a signature good for more than 24 hours.
const TOKEN_SECONDS = 12 * 60 * 60;

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

export function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array {
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function join(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** "<public>.<private>", both base64url, as `scripts/vapid.mjs` writes it. Null when unset or malformed. */
export function parseVapid(raw: string | undefined): VapidKeys | null {
  const [publicKey, privateKey, extra] = (raw ?? '').trim().split('.');
  if (!publicKey || !privateKey || extra !== undefined) return null;
  try {
    if (fromBase64Url(publicKey).length !== 65 || fromBase64Url(privateKey).length !== 32) return null;
  } catch {
    return null;
  }
  return { publicKey, privateKey };
}

async function hkdf(secret: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** The request body only `target` can read. `fixed` exists for the RFC's worked example. */
export async function encrypt(
  target: Pick<PushTarget, 'p256dh' | 'auth'>,
  text: string,
  fixed?: { salt: Uint8Array; keys: CryptoKeyPair }
): Promise<Uint8Array> {
  const theirs = fromBase64Url(target.p256dh);
  const theirKey = await crypto.subtle.importKey('raw', theirs, CURVE, false, []);
  const pair = fixed?.keys ?? ((await crypto.subtle.generateKey(CURVE, true, ['deriveBits'])) as CryptoKeyPair);
  const ours = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirKey } as never, pair.privateKey, 256));

  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const secret = await hkdf(shared, fromBase64Url(target.auth), join(utf8('WebPush: info\0'), theirs, ours), 32);
  const [key, nonce] = await Promise.all([
    hkdf(secret, salt, utf8('Content-Encoding: aes128gcm\0'), 16),
    hkdf(secret, salt, utf8('Content-Encoding: nonce\0'), 12),
  ]);

  const aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  // One record: the text, then 0x02 for "last record".
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, join(utf8(text), Uint8Array.of(2)));
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, RECORD_SIZE);
  return join(salt, size, Uint8Array.of(ours.length), ours, new Uint8Array(sealed));
}

/** Signs for one sender, keeping a token per push service so a batch signs once, not once a message. */
export class Vapid {
  private key: Promise<CryptoKey> | null = null;
  private readonly tokens = new Map<string, { token: Promise<string>; until: number }>();

  constructor(
    private readonly keys: VapidKeys,
    /** A page where a push service can find who runs the sender. */
    private readonly contact: string
  ) {}

  async authorization(endpoint: string, now = Date.now()): Promise<string> {
    const audience = new URL(endpoint).origin;
    let held = this.tokens.get(audience);
    if (!held || held.until < now) {
      const token = this.sign(audience, Math.floor(now / 1000) + TOKEN_SECONDS);
      held = { token, until: now + (TOKEN_SECONDS / 2) * 1000 };
      this.tokens.set(audience, held);
      token.catch(() => this.tokens.delete(audience));
    }
    return `vapid t=${await held.token}, k=${this.keys.publicKey}`;
  }

  private async sign(aud: string, exp: number): Promise<string> {
    this.key ??= this.importKey();
    const part = (v: object) => toBase64Url(utf8(JSON.stringify(v)));
    const head = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud, exp, sub: this.contact })}`;
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await this.key, utf8(head));
    return `${head}.${toBase64Url(signature)}`;
  }

  private importKey(): Promise<CryptoKey> {
    const point = fromBase64Url(this.keys.publicKey);
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: toBase64Url(point.slice(1, 33)),
      y: toBase64Url(point.slice(33, 65)),
      d: this.keys.privateKey,
    };
    return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  }
}
