import { randomBytes } from 'node:crypto';
import type { Principal } from './principal';

/**
 * Calls the server makes to itself on someone's behalf (a game script calling the API). Each
 * grant is a random 256-bit token mapped to the caller's principal, pinned to one game, and
 * valid only while the script runs. The token never leaves the process (app.inject), and
 * guessing one is not a practical attack, so the header needs no other protection.
 */
export const INTERNAL_HEADER = 'x-gameapi-internal';

const grants = new Map<string, { principal: Principal; expiresAt: number }>();

export function grantInternal(principal: Principal, gameId: string, ttlMs: number): { token: string; revoke: () => void } {
  const token = randomBytes(32).toString('base64url');
  // Pinned: whatever the caller could reach, the script reaches only this game.
  grants.set(token, { principal: { ...principal, gameId }, expiresAt: Date.now() + ttlMs });
  return { token, revoke: () => grants.delete(token) };
}

export function resolveInternal(token: string): Principal | null {
  const g = grants.get(token);
  if (!g) return null;
  if (g.expiresAt < Date.now()) {
    grants.delete(token);
    return null;
  }
  return g.principal;
}
