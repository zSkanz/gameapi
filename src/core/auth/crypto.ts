import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

export const sha256hex = (s: string): string => createHash('sha256').update(s).digest('hex');
export const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();

/** Constant-time string comparison (via fixed-length digests). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function scrypt(password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

const SCRYPT = { N: 16_384, r: 8, p: 1, keylen: 32 };

/** Password hash: `scrypt$N$r$p$saltB64$hashB64` (no extra dependency, memory-hard). */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hashB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** A hash of a random password, used to keep login timing equal when the e-mail is unknown. */
export const DUMMY_PASSWORD_HASH_PROMISE = hashPassword(randomBytes(16).toString('hex'));

const b64url = (n: number): string => randomBytes(n).toString('base64url');

/** Session token for people: gs_<43 chars>. */
export const newSessionToken = (): string => `gs_${b64url(32)}`;

/** API key: gk_<12 hex id>_<43 chars secret>. The id part is public (shown in lists). */
export function newApiKey(): { keyId: string; secret: string; token: string } {
  const keyId = `gk_${randomBytes(6).toString('hex')}`;
  const secret = b64url(32);
  return { keyId, secret, token: `${keyId}_${secret}` };
}

/** Split gk_<id>_<secret>. */
export function parseApiKey(token: string): { keyId: string; secret: string } | null {
  const m = /^(gk_[0-9a-f]{12})_([A-Za-z0-9_-]{20,128})$/.exec(token);
  return m ? { keyId: m[1]!, secret: m[2]! } : null;
}
