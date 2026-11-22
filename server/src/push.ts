import { createCipheriv, createECDH, type ECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/**
 * Web Push without a dependency: VAPID (RFC 8292) to identify this server to
 * the browser's push service, and aes128gcm (RFC 8291) to encrypt the
 * message so only the subscribed browser can read it.
 */

export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url (what the browser's `applicationServerKey` takes). */
  publicKey: string;
  /** The private scalar `d`, base64url. */
  privateKey: string;
}

const b64u = (b: Buffer) => b.toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url');

export function generateVapidKeys(): VapidKeys {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = publicKey.export({ format: 'jwk' });
  const priv = privateKey.export({ format: 'jwk' });
  return { publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(pub.x!), unb64u(pub.y!)])), privateKey: priv.d! };
}

function signingKey(keys: VapidKeys): KeyObject {
  const raw = unb64u(keys.publicKey);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('VAPID public key must be an uncompressed P-256 point');
  return createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) },
  });
}

/**
 * Push services each run on a handful of known hosts. Only those are accepted,
 * so a made-up "subscription" can't make this server send requests elsewhere.
 */
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, // Chrome, Brave, Edge on Android, Samsung Internet, Opera
  /^(updates\.)?push\.services\.mozilla\.com$/, // Firefox
  /^web\.push\.apple\.com$/, /^[\w-]+\.push\.apple\.com$/, // Safari, iPhone home-screen apps
  /^[\w-]+\.notify\.windows\.com$/, // Edge on Windows
];

export function validSubscription(s: unknown): s is PushSubscriptionJson {
  const sub = s as PushSubscriptionJson | null;
  if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 1000) return false;
  if (typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') return false;
  let url: URL;
  try { url = new URL(sub.endpoint); } catch { return false; }
  if (url.protocol !== 'https:' || !PUSH_HOSTS.some((h) => h.test(url.hostname))) return false;
  return unb64u(sub.keys.p256dh).length === 65 && unb64u(sub.keys.auth).length === 16;
}

/** The encrypted body (RFC 8291 + RFC 8188, a single record). */
export function encrypt(payload: Buffer, sub: PushSubscriptionJson, salt = randomBytes(16), ecdh?: ECDH): Buffer {
  const uaPublic = unb64u(sub.keys.p256dh);
  const authSecret = unb64u(sub.keys.auth);
  // A fresh key pair per message (tests pass a fixed one).
  if (!ecdh) { ecdh = createECDH('prime256v1'); ecdh.generateKeys(); }
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02 marks the last (only) record.
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** `Authorization` header for one push service (the JWT's audience is its origin). */
export function vapidHeader(endpoint: string, keys: VapidKeys, contact: string, nowMs = Date.now()): string {
  const enc = (o: object) => b64u(Buffer.from(JSON.stringify(o)));
  const unsigned = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: contact })}`;
  const sig = sign('sha256', Buffer.from(unsigned), { key: signingKey(keys), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${keys.publicKey}`;
}

export type PushResult = 'sent' | 'gone' | 'failed';

export class Pusher {
  constructor(private keys: VapidKeys, private contact: string, private post: typeof fetch = fetch) {}

  get publicKey() { return this.keys.publicKey; }

  /**
   * Send one message. `topic` lets a newer message replace an undelivered older
   * one (a phone that was offline gets "5 min", not "20, 15, 10, 5").
   */
  async send(sub: PushSubscriptionJson, message: object, topic?: string): Promise<PushResult> {
    try {
      const res = await this.post(sub.endpoint, {
        method: 'POST',
        headers: {
          Authorization: vapidHeader(sub.endpoint, this.keys, this.contact),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: '900',
          Urgency: 'high',
          ...(topic ? { Topic: topic.replace(/[^\w-]/g, '').slice(0, 32) } : {}),
        },
        // A plain Uint8Array copy: newer @types/node won't take a Buffer as a fetch body.
        body: new Uint8Array(encrypt(Buffer.from(JSON.stringify(message)), sub)),
        signal: AbortSignal.timeout(10_000),
      });
      // 404/410: the browser unsubscribed (or the app was uninstalled). 403: the
      // subscription was made with other keys (the server's keys changed), so it
      // will never work again; the page notices the alarm's gone and sets it afresh.
      if (res.status === 404 || res.status === 410 || res.status === 403) return 'gone';
      return res.ok ? 'sent' : 'failed';
    } catch {
      return 'failed';
    }
  }
}
