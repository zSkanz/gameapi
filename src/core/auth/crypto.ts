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

import { hashPassword as hashPasswordV2, verifyPassword as verifyPasswordV2 } from './password';

/** Legacy hashes from before the panel merge: `scrypt$N$r$p$saltB64$hashB64` (6 parts). */
async function verifyLegacy(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hashB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** One password format for people (see ./password.ts): scrypt, bounded concurrency, NFKC. */
export const hashPassword = hashPasswordV2;

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (stored.split('$').length === 6) return verifyLegacy(password, stored);
  return verifyPasswordV2(password, stored);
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
