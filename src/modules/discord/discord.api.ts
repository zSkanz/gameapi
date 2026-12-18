import { createPublicKey, verify } from 'node:crypto';

/** Discord's REST API. Overridable so tests never reach the internet. */
export const discordApi = { base: 'https://discord.com/api/v10' };

/**
 * Check an interaction's Ed25519 signature: Discord signs timestamp + raw body with the
 * application's key. Discord also sends deliberately bad signatures when the URL is saved in the
 * portal, and refuses an endpoint that accepts them.
 */
export function verifyInteraction(publicKeyHex: string, signatureHex: string, timestamp: string, rawBody: string): boolean {
  if (!/^[0-9a-f]{128}$/i.test(signatureHex) || !/^\d{1,20}$/.test(timestamp)) return false;
  // Replays older than 5 minutes are refused.
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKeyHex, 'hex').toString('base64url') }, format: 'jwk' });
    return verify(null, Buffer.from(timestamp + rawBody), key, Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}

export interface DiscordCallResult {
  ok: boolean;
  status: number;
  body: any;
}

export async function discordCall(method: string, path: string, opts: { botToken?: string; body?: unknown; timeoutMs?: number } = {}): Promise<DiscordCallResult> {
  const headers: Record<string, string> = { 'user-agent': 'GameApi (https://github.com, 1.0)' };
  if (opts.botToken) headers.authorization = `Bot ${opts.botToken}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  try {
    const res = await fetch(`${discordApi.base}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // keep text
    }
    return { ok: res.ok, status: res.status, body };
  } catch (err) {
    return { ok: false, status: 0, body: { message: (err as Error).name === 'TimeoutError' ? 'Discord did not answer in time.' : 'Could not reach Discord.' } };
  }
}

/** Replace the "thinking…" placeholder of a deferred interaction with the real answer. */
export const editOriginal = (applicationId: string, token: string, message: unknown) =>
  discordCall('PATCH', `/webhooks/${applicationId}/${token}/messages/@original`, { body: message });

/** Discord's error bodies nest the useful part; flatten it for the panel. */
export function discordError(r: DiscordCallResult): string {
  if (r.status === 0) return String(r.body?.message ?? 'Could not reach Discord.');
  if (r.status === 401) return 'Discord refused the bot token (401). Copy a fresh token from Bot -> Reset Token.';
  if (r.status === 403) return 'Discord refused (403). For a server-only registration, invite the bot with the applications.commands scope.';
  const msg = typeof r.body?.message === 'string' ? r.body.message : `HTTP ${r.status}`;
  const detail = r.body?.errors ? ` ${JSON.stringify(r.body.errors).slice(0, 300)}` : '';
  return `${msg}${detail}`;
}
