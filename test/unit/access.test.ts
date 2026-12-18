import { describe, it, expect } from 'vitest';
import { can, hasWildcard, ungrantable, visibleProjects, type Principal } from '../../src/core/auth/principal';
import { invalidPermissions } from '../../src/core/access/permissions';
import { AuthService } from '../../src/core/auth/auth-service';
import { hashPassword, newApiKey, parseApiKey, verifyPassword } from '../../src/core/auth/crypto';

const user = (global: string[], projects: Record<string, string[]>): Principal => ({
  kind: 'user',
  id: 'u1',
  label: 'u@x.com',
  global: new Set(global),
  projects: new Map(Object.entries(projects).map(([k, v]) => [k, new Set(v)])),
});

describe('permission checks', () => {
  it('project permissions apply only in their project', () => {
    const p = user([], { a: ['stock:read'] });
    expect(can(p, 'stock:read', 'a')).toBe(true);
    expect(can(p, 'stock:read', 'b')).toBe(false);
    expect(can(p, 'stock:write', 'a')).toBe(false);
  });

  it('a project wildcard covers every permission of that project only', () => {
    const p = user([], { a: ['*'] });
    expect(can(p, 'members:manage', 'a')).toBe(true);
    expect(can(p, 'members:manage', 'b')).toBe(false);
    expect(can(p, 'projects:create')).toBe(false);
    expect(hasWildcard(p, 'a')).toBe(true);
  });

  it('global permissions apply to every project', () => {
    const p = user(['stock:read'], {});
    expect(can(p, 'stock:read', 'anything')).toBe(true);
    expect(visibleProjects(p)).toEqual([]);
    expect(visibleProjects(user(['project:read'], {}))).toBe('all');
    expect(can(user(['*'], {}), 'users:manage')).toBe(true);
  });

  it('blocks privilege escalation', () => {
    const admin = user([], { a: ['members:manage', 'stock:read'] });
    expect(ungrantable(admin, 'a', ['stock:read'])).toEqual([]);
    expect(ungrantable(admin, 'a', ['stock:write'])).toEqual(['stock:write']);
    expect(ungrantable(admin, 'a', ['*'])).toEqual(['*']);
    expect(ungrantable(user([], { a: ['*'] }), 'a', ['*'])).toEqual([]);
    expect(ungrantable(admin, null, ['stock:read'])).toEqual(['stock:read']);
    expect(ungrantable(user(['*'], {}), null, ['*'])).toEqual([]);
  });

  it('validates permission names per scope', () => {
    expect(invalidPermissions('project', ['stock:read', '*'])).toEqual([]);
    expect(invalidPermissions('project', ['users:manage', 'nope'])).toEqual(['users:manage', 'nope']);
    expect(invalidPermissions('global', ['users:manage', 'stock:write'])).toEqual([]);
  });
});

describe('root keys', () => {
  const svc = new AuthService({} as never, ['primary_key_abcdefghijklmnop', 'secondary_key_qrstuvwxyz012345'], 0);

  it('resolve to a global wildcard principal', async () => {
    const p = await svc.resolve('primary_key_abcdefghijklmnop');
    expect(p?.kind).toBe('root');
    expect(p?.id).toBe('env:primary');
    expect(p && can(p, 'anything', 'any-project')).toBe(true);
  });

  it('support rotation (second key)', async () => {
    expect((await svc.resolve('secondary_key_qrstuvwxyz012345'))?.id).toBe('env:1');
  });

  it('reject unknown keys', async () => {
    expect(await svc.resolve('nope')).toBeNull();
  });
});

describe('credentials', () => {
  it('hashes and verifies passwords', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('wrong password', h)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });

  it('creates parseable API keys', () => {
    const k = newApiKey();
    expect(parseApiKey(k.token)).toEqual({ keyId: k.keyId, secret: k.secret });
    expect(parseApiKey('gk_nothex_abc')).toBeNull();
  });
});
