import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { Errors } from '../errors/app-error';


/**
 * The IPv4 inside a v4-mapped IPv6 address, or null.
 *
 * BOTH spellings are needed. `new URL('https://[::ffff:127.0.0.1]/')` reports its hostname as
 * `[::ffff:7f00:1]` — the WHATWG parser compresses the dotted quad to hex — so a check that
 * only knows the dotted form waves loopback straight through. DNS results arrive in the dotted
 * form, so that one is real too.
 */
function mappedIPv4(v6: string): string | null {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (dotted) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (!hex) return null;
  const hi = parseInt(hex[1]!, 16);
  const lo = parseInt(hex[2]!, 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** Blocks the ranges that make an outbound POST into a door onto our own network. */
function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v6 = ip.toLowerCase();
    if (v6 === '::1' || v6 === '::') return true;
    if (v6.startsWith('fc') || v6.startsWith('fd')) return true; // unique-local
    if (v6.startsWith('fe80')) return true; // link-local
    const mapped = mappedIPv4(v6);
    if (mapped) return isPrivateAddress(mapped);
    return false;
  }
  const p = ip.split('.').map(Number);
  const [a, b] = [p[0] ?? 0, p[1] ?? 0];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // link-local, and every cloud metadata endpoint
  if (a >= 224) return true; // multicast / reserved
  return false;
}

/**
 * Validate a webhook URL at save time.
 *
 * The user chose to allow any https host (Slack, n8n, their own endpoint) rather than pinning
 * to discord.com, so this is what stands between a compromised panel account and our internal
 * network: https only, and the hostname must not resolve into private space. It is not
 * airtight — DNS can be re-pointed after this check, and delivery does not re-resolve — but it
 * closes the direct `http://postgres:5432` / `169.254.169.254` cases, which are the ones a
 * person would actually try.
 */
export async function assertSafeWebhookUrl(raw: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Errors.validation('That is not a valid URL.');
  }
  if (url.protocol !== 'https:') throw Errors.validation('The webhook URL must be https.');
  if (url.username || url.password) throw Errors.validation('The webhook URL must not contain credentials.');

  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw Errors.validation('That address is not reachable from here.');
    return;
  }
  let addrs;
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    throw Errors.validation('That hostname does not resolve.');
  }
  if (addrs.some((a) => isPrivateAddress(a.address))) {
    throw Errors.validation('That address is not reachable from here.');
  }
}


/** Same guard for any outbound fetch to a user-supplied URL (webhooks, image uploads by URL). */
export const assertPublicHttpsUrl = assertSafeWebhookUrl;
