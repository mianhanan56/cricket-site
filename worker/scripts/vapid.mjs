// Prints a new key pair for push alerts as "<public>.<private>". Pipe it, so it never shows on screen:
//   node scripts/vapid.mjs | npx wrangler secret put VAPID_KEY
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const { d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
const point = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url');
process.stdout.write(`${point}.${d}`);
