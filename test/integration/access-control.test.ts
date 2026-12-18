import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';

describe.skipIf(!DB_URL)('projects, members, roles and API keys', () => {
  let app: FastifyInstance;
  let adminToken = '';
  let anaId = '';
  let anaToken = '';
  let bobId = '';
  let bobToken = '';
  let gameKey = '';

  const login = async (email: string, password: string) => {
    const r = await call(app, 'POST', '/v1/auth/login', { body: { email, password } });
    expect(r.status).toBe(200);
    return r.body.data.token as string;
  };

  beforeAll(async () => {
    app = await setup();
  });
  afterAll(async () => {
    await app?.close();
  });

  it('root key bootstraps a super admin who can sign in', async () => {
    const u = await call(app, 'POST', '/v1/users', {
      token: ROOT_KEY,
      body: { email: 'Admin@Studio.com', name: 'Admin', password: 'admin-password-1', globalRoleIds: ['global:super_admin'] },
    });
    expect(u.status).toBe(200);
    expect(u.body.data.email).toBe('admin@studio.com');
    adminToken = await login('admin@studio.com', 'admin-password-1');
    const me = await call(app, 'GET', '/v1/me', { token: adminToken });
    expect(me.body.data.globalPermissions).toEqual(['*']);
  });

  it('wrong password and unknown e-mail look the same', async () => {
    const a = await call(app, 'POST', '/v1/auth/login', { body: { email: 'admin@studio.com', password: 'nope-nope-nope' } });
    const b = await call(app, 'POST', '/v1/auth/login', { body: { email: 'ghost@studio.com', password: 'nope-nope-nope' } });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.error.code).toBe(b.body.error.code);
  });

  it('admin creates people and a project with games', async () => {
    const ana = await call(app, 'POST', '/v1/users', { token: adminToken, body: { email: 'ana@studio.com', name: 'Ana', password: 'ana-password-1' } });
    const bob = await call(app, 'POST', '/v1/users', { token: adminToken, body: { email: 'bob@studio.com', name: 'Bob', password: 'bob-password-1' } });
    anaId = ana.body.data.userId;
    bobId = bob.body.data.userId;
    const p = await call(app, 'POST', '/v1/projects', { token: adminToken, body: { projectId: 'studio-x', name: 'Studio X', ownerUserId: anaId } });
    expect(p.status).toBe(200);
    anaToken = await login('ana@studio.com', 'ana-password-1');
    bobToken = await login('bob@studio.com', 'bob-password-1');
    const g = await call(app, 'POST', '/v1/projects/studio-x/games', { token: anaToken, body: { gameId: 'sword-sim', name: 'Sword Sim' } });
    expect(g.status).toBe(200);
    await call(app, 'POST', '/v1/projects', { token: adminToken, body: { projectId: 'other', name: 'Other' } });
    await call(app, 'POST', '/v1/projects/other/games', { token: adminToken, body: { gameId: 'other-game' } });
  });

  it('non-members cannot see the project or its games', async () => {
    const p = await call(app, 'GET', '/v1/projects/studio-x', { token: bobToken });
    expect(p.status).toBe(404);
    expect(p.body.error.code).toBe('PROJECT_NOT_FOUND');
    const s = await call(app, 'POST', '/v1/games/sword-sim/stock/x/get', { token: bobToken, body: { expectedStock: 1 } });
    expect(s.status).toBe(404);
    const list = await call(app, 'GET', '/v1/projects', { token: bobToken });
    expect(list.body.data.items).toEqual([]);
  });

  it('owner adds a viewer: they can read but not write', async () => {
    const add = await call(app, 'POST', '/v1/projects/studio-x/members', { token: anaToken, body: { email: 'bob@studio.com', roleId: 'project:viewer' } });
    expect(add.status).toBe(200);
    await call(app, 'POST', '/v1/games/sword-sim/stock/coins/get', { token: anaToken, body: { expectedStock: 100 } });
    const read = await call(app, 'GET', '/v1/games/sword-sim/stock/coins', { token: bobToken });
    expect(read.status).toBe(200);
    const write = await call(app, 'POST', '/v1/games/sword-sim/stock/coins/decrease', { token: bobToken, body: { amount: 1 }, idem: idem() });
    expect(write.status).toBe(403);
    const other = await call(app, 'GET', '/v1/games/other-game/stock', { token: bobToken });
    expect(other.status).toBe(404);
    const games = await call(app, 'GET', '/v1/games', { token: bobToken });
    expect(games.body.data.items.map((g: { gameId: string }) => g.gameId)).toEqual(['sword-sim']);
  });

  it('blocks privilege escalation through roles, members and keys', async () => {
    // Make Bob an admin: he can manage members but is not an owner.
    expect((await call(app, 'PATCH', `/v1/projects/studio-x/members/${bobId}`, { token: anaToken, body: { roleId: 'project:admin' } })).status).toBe(200);
    // ...so he cannot promote himself to owner ('*')
    const self = await call(app, 'PATCH', `/v1/projects/studio-x/members/${bobId}`, { token: bobToken, body: { roleId: 'project:owner' } });
    expect(self.status).toBe(403);
    expect(self.body.error.code).toBe('PRIVILEGE_ESCALATION');
    // ...nor demote the owner
    const demote = await call(app, 'PATCH', `/v1/projects/studio-x/members/${anaId}`, { token: bobToken, body: { roleId: 'project:viewer' } });
    expect(demote.body.error.code).toBe('PRIVILEGE_ESCALATION');
    // ...nor create a role with a wildcard
    const role = await call(app, 'POST', '/v1/projects/studio-x/roles', { token: bobToken, body: { name: 'god', permissions: ['*'] } });
    expect(role.body.error.code).toBe('PRIVILEGE_ESCALATION');
    // ...nor put global-only permissions in a project role
    const bad = await call(app, 'POST', '/v1/projects/studio-x/roles', { token: anaToken, body: { name: 'bad', permissions: ['users:manage'] } });
    expect(bad.status).toBe(400);
    // ...nor create users or projects (no global permission)
    expect((await call(app, 'POST', '/v1/projects', { token: bobToken, body: { projectId: 'x', name: 'x' } })).status).toBe(403);
  });

  it('custom project roles work and cannot be deleted while in use', async () => {
    const r = await call(app, 'POST', '/v1/projects/studio-x/roles', {
      token: anaToken,
      body: { name: 'live-ops', permissions: ['project:read', 'games:read', 'stock:read', 'stock:write'] },
    });
    expect(r.status).toBe(200);
    const roleId = r.body.data.roleId as string;
    await call(app, 'PATCH', `/v1/projects/studio-x/members/${bobId}`, { token: anaToken, body: { roleId } });
    const dec = await call(app, 'POST', '/v1/games/sword-sim/stock/coins/decrease', { token: bobToken, body: { amount: 1 }, idem: idem() });
    expect(dec.status).toBe(200);
    const members = await call(app, 'POST', '/v1/projects/studio-x/members', { token: bobToken, body: { email: 'admin@studio.com', roleId } });
    expect(members.status).toBe(403);
    const del = await call(app, 'DELETE', `/v1/projects/studio-x/roles/${roleId}`, { token: anaToken });
    expect(del.body.error.code).toBe('ROLE_IN_USE');
    const roles = await call(app, 'GET', '/v1/projects/other/roles', { token: adminToken });
    expect(roles.body.data.items.some((x: { roleId: string }) => x.roleId === roleId)).toBe(false);
  });

  it('the last owner cannot leave or be demoted', async () => {
    const leave = await call(app, 'DELETE', `/v1/projects/studio-x/members/${anaId}`, { token: anaToken });
    expect(leave.body.error.code).toBe('LAST_OWNER');
    const demote = await call(app, 'PATCH', `/v1/projects/studio-x/members/${anaId}`, { token: adminToken, body: { roleId: 'project:admin' } });
    expect(demote.body.error.code).toBe('LAST_OWNER');
  });

  it('project API keys only reach their own project and their own permissions', async () => {
    const k = await call(app, 'POST', '/v1/projects/studio-x/api-keys', {
      token: anaToken,
      body: { name: 'servers', permissions: ['stock:read', 'stock:write', 'games:manage'] },
    });
    expect(k.status).toBe(200);
    gameKey = k.body.data.key;
    expect(gameKey).toMatch(/^gk_[0-9a-f]{12}_/);
    const ok = await app.inject({ method: 'GET', url: '/v1/games/sword-sim/stock/coins', headers: { 'x-api-key': gameKey } });
    expect(ok.statusCode).toBe(200);
    const other = await app.inject({ method: 'GET', url: '/v1/games/other-game/stock', headers: { 'x-api-key': gameKey } });
    expect(other.statusCode).toBe(404);
    const serial = await call(app, 'GET', '/v1/games/sword-sim/serial', { token: gameKey });
    expect(serial.status).toBe(403);
    // auto-provision creates new games inside the key's project
    const auto = await call(app, 'POST', '/v1/games/new-mode/stock/gems/get', { token: gameKey, body: { expectedStock: 5 } });
    expect(auto.status).toBe(200);
    const g = await app.pg.query(`SELECT project_id FROM game WHERE game_id = 'new-mode'`);
    expect(g.rows[0].project_id).toBe('studio-x');
    // listing keys never returns the secret
    const list = await call(app, 'GET', '/v1/projects/studio-x/api-keys', { token: anaToken });
    expect(JSON.stringify(list.body.data)).not.toContain(gameKey.split('_').pop());
  });

  it('a revoked key stops working', async () => {
    const keyId = gameKey.split('_').slice(0, 2).join('_');
    const r = await call(app, 'DELETE', `/v1/projects/studio-x/api-keys/${keyId}`, { token: anaToken });
    expect(r.status).toBe(200);
    const after = await call(app, 'GET', '/v1/games/sword-sim/stock/coins', { token: gameKey });
    expect(after.status).toBe(401);
  });

  it('a disabled project rejects game calls', async () => {
    await call(app, 'PATCH', '/v1/projects/studio-x', { token: anaToken, body: { status: 'disabled' } });
    const r = await call(app, 'GET', '/v1/games/sword-sim/stock/coins', { token: anaToken });
    expect(r.body.error.code).toBe('PROJECT_DISABLED');
    await call(app, 'PATCH', '/v1/projects/studio-x', { token: anaToken, body: { status: 'active' } });
  });

  it('global roles: an auditor reads everything, changes nothing', async () => {
    const set = await call(app, 'PUT', `/v1/users/${bobId}/global-roles`, { token: adminToken, body: { roleIds: ['global:auditor'] } });
    expect(set.status).toBe(200);
    expect((await call(app, 'GET', '/v1/games/other-game/stock', { token: bobToken })).status).toBe(200);
    expect((await call(app, 'GET', '/v1/audit', { token: bobToken })).status).toBe(200);
    const write = await call(app, 'POST', '/v1/projects/other/games', { token: bobToken, body: { gameId: 'nope' } });
    expect(write.status).toBe(403);
    // a non-super-admin can't grant super_admin
    const esc = await call(app, 'PUT', `/v1/users/${bobId}/global-roles`, { token: anaToken, body: { roleIds: ['global:super_admin'] } });
    expect(esc.status).toBe(403);
  });

  it('disabling a user ends their sessions', async () => {
    const r = await call(app, 'PATCH', `/v1/users/${bobId}`, { token: adminToken, body: { status: 'disabled' } });
    expect(r.status).toBe(200);
    expect((await call(app, 'GET', '/v1/me', { token: bobToken })).status).toBe(401);
  });

  it('records an audit trail per project', async () => {
    const a = await call(app, 'GET', '/v1/projects/studio-x/audit?limit=200', { token: anaToken });
    const actions = a.body.data.items.map((i: { action: string }) => i.action);
    expect(actions).toEqual(expect.arrayContaining(['project.create', 'member.add', 'member.role_change', 'role.create', 'api_key.create', 'api_key.revoke']));
  });

  it('password change keeps the current session and ends the others', async () => {
    const other = await login('ana@studio.com', 'ana-password-1');
    const r = await call(app, 'POST', '/v1/me/password', { token: anaToken, body: { currentPassword: 'ana-password-1', newPassword: 'ana-password-2' } });
    expect(r.status).toBe(200);
    expect((await call(app, 'GET', '/v1/me', { token: anaToken })).status).toBe(200);
    expect((await call(app, 'GET', '/v1/me', { token: other })).status).toBe(401);
    expect((await call(app, 'POST', '/v1/auth/logout', { token: anaToken })).status).toBe(200);
    expect((await call(app, 'GET', '/v1/me', { token: anaToken })).status).toBe(401);
  });
});
