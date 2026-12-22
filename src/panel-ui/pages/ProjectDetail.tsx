import { useState } from 'react';
import { Link, Navigate, NavLink, Outlet, useOutletContext, useParams } from 'react-router-dom';
import { ChevronRight, KeyRound, Pencil, Plus, Trash2, UserMinus, UserPlus } from 'lucide-react';
import { api, type AccessRole, type Member, type Project, type ProjectKey } from '../api';
import { useAuth } from '../auth';
import { useAsync } from '../useAsync';
import { SortTh, at, sortRows, useSort, useSortedRows } from '../sort';
import {
  Alert,
  ConfirmModal,
  EmptyState,
  ErrorState,
  FormDialog,
  IconBtn,
  LoadingState,
  PageHeader,
  Pager,
  PermChip,
  SecretModal,
  SettingsSection,
  CopyButton,
  TimeCell,
  num,
  useSubmit,
  useToast,
  TableWrap,
} from '../ui';
import { AuditTable } from './AuditLog';

interface ProjectContext {
  project: Project;
  reload: () => void;
}

export function ProjectDetail() {
  const { projectId = '' } = useParams();
  const projects = useAsync((signal) => api.listProjects(signal), [projectId]);
  const project = projects.data?.items.find((p) => p.projectId === projectId);

  if (projects.loading && !projects.data) return <div className="page"><LoadingState /></div>;
  if (projects.error) return <div className="page"><ErrorState error={projects.error} retry={projects.reload} /></div>;
  if (!project) {
    return (
      <div className="page">
        <EmptyState
          title="Project not found"
          msg={`There is no project "${projectId}", or you are not a member of it.`}
          action={<Link className="btn btn-sm" to="/projects">Back to projects</Link>}
        />
      </div>
    );
  }
  const can = project.can;

  return (
    <div className="page">
      <PageHeader
        eyebrow={
          <>
            <Link to="/projects">Projects</Link>
            <ChevronRight size={12} aria-hidden />
            <span>{project.name}</span>
          </>
        }
        title={project.name}
        sub={
          <span className="meta-line">
            <span className={`badge ${project.status === 'active' ? 'badge-ok' : 'badge-warn'}`}>{project.status}</span>
            <span className="meta-id">
              <span className="mono">{project.projectId}</span>
              <CopyButton value={project.projectId} label="Copy project id" iconOnly />
            </span>
            <span>
              Created <TimeCell iso={project.createdAt} />
            </span>
          </span>
        }
      />

      <nav className="tabs" aria-label="Project sections">
        <Tab to="games" label="Games" count={project.counts.games} />
        {can.members ? <Tab to="members" label="People" count={project.counts.members} /> : null}
        {can.members ? <Tab to="roles" label="Roles" /> : null}
        {can.keys ? <Tab to="keys" label="API keys" count={project.counts.apiKeys} /> : null}
        {can.audit ? <Tab to="audit" label="Activity" /> : null}
        {can.projectUpdate ? <Tab to="settings" label="Settings" /> : null}
      </nav>

      {/* Keyed by project, so no tab carries its page or an open dialog into another one. */}
      <Outlet key={project.projectId} context={{ project, reload: projects.reload } satisfies ProjectContext} />
    </div>
  );
}

function Tab({ to, label, count }: { to: string; label: string; count?: number }) {
  return (
    <NavLink to={to} className={({ isActive }) => `tab${isActive ? ' active' : ''}`}>
      {label}
      {count === undefined ? null : <span className="tab-count">{count.toLocaleString('en-US')}</span>}
    </NavLink>
  );
}

export function ProjectIndexRedirect() {
  return <Navigate to="games" replace />;
}

const useProject = () => useOutletContext<ProjectContext>();

// ---------------------------------------------------------------- games
export function ProjectGamesTab() {
  const { project, reload } = useProject();
  const [offset, setOffset] = useState(0);
  const [creating, setCreating] = useState(false);
  const [sort, onSort] = useSort<'game' | 'stockKeys' | 'serials' | 'activeKeys' | 'status' | 'created'>('game', 'asc', () => setOffset(0));
  const games = useAsync(
    (signal) => api.listGames({ projectId: project.projectId, limit: 50, offset, ...sort }, signal),
    [project.projectId, offset, sort.sort, sort.order],
  );

  return (
    <div className="stack">
      <div className="row">
        <div className="spacer" />
        {project.canCreateGames ? (
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <Plus size={14} />
            New game
          </button>
        ) : null}
      </div>
      <div className={games.loading && games.data ? 'card is-busy' : 'card'}>
        {games.loading && !games.data ? (
          <LoadingState />
        ) : games.error ? (
          <ErrorState error={games.error} retry={games.reload} />
        ) : !games.data || games.data.items.length === 0 ? (
          <EmptyState title="No games in this project" msg="Register a game to start storing its data." />
        ) : (
          <>
            <TableWrap>
              <table className="table">
                <thead>
                  <tr>
                    <SortTh label="Game" k="game" text state={sort} onSort={onSort} />
                    <SortTh label="Stock" k="stockKeys" num state={sort} onSort={onSort} />
                    <SortTh label="Serials" k="serials" num state={sort} onSort={onSort} />
                    <SortTh label="Keys" k="activeKeys" num state={sort} onSort={onSort} />
                    <SortTh label="Status" k="status" text state={sort} onSort={onSort} />
                    <SortTh label="Created" k="created" state={sort} onSort={onSort} />
                  </tr>
                </thead>
                <tbody>
                  {games.data.items.map((g) => (
                    <tr key={g.gameId}>
                      <td>
                        <Link to={`/games/${encodeURIComponent(g.gameId)}`} className="cell-strong">
                          {g.name}
                        </Link>
                        <div className="list-meta mono">{g.gameId}</div>
                      </td>
                      <td className="num">{num(g.stockKeys)}</td>
                      <td className="num">{num(g.serialKeys)}</td>
                      <td className="num">{num(g.activeKeys)}</td>
                      <td>
                        <span className={`badge ${g.status === 'active' ? 'badge-ok' : 'badge-muted'}`}>{g.status}</span>
                      </td>
                      <td>
                        <TimeCell iso={g.createdAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
            <Pager total={games.data.total} limit={50} offset={offset} onOffset={setOffset} />
          </>
        )}
      </div>
      {creating ? (
        <CreateGameDialog
          projectId={project.projectId}
          onClose={() => setCreating(false)}
          onDone={() => {
            setCreating(false);
            games.reload();
            reload();
          }}
        />
      ) : null}
    </div>
  );
}

function CreateGameDialog({ projectId, onClose, onDone }: { projectId: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [gameId, setGameId] = useState('');
  const [name, setName] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await api.createGame({ gameId, name: name || gameId, maxKeys: 10_000, projectId });
    toast.success(`Created ${gameId}.`);
    onDone();
  });
  return (
    <FormDialog title="New game" submitLabel="Create game" busy={busy} error={error} disabled={!gameId} onSubmit={submit} onClose={onClose}>
      <div className="field">
        <label className="label" htmlFor="ng-id">Game id</label>
        <input id="ng-id" className="input mono" value={gameId} onChange={(e) => setGameId(e.target.value)} placeholder="sword-sim" autoFocus spellCheck={false} />
        <span className="hint">What game servers send. It cannot be changed later.</span>
      </div>
      <div className="field">
        <label className="label" htmlFor="ng-name">Display name</label>
        <input id="ng-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Sword Simulator" />
      </div>
    </FormDialog>
  );
}

// ---------------------------------------------------------------- members
export function ProjectMembersTab() {
  const { project, reload } = useProject();
  const { session } = useAuth();
  const toast = useToast();
  const [offset, setOffset] = useState(0);
  const [sort, onSort] = useSort<'person' | 'role' | 'status' | 'joined'>('person', 'asc', () => setOffset(0));
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Member | null>(null);
  const [busy, setBusy] = useState(false);
  const members = useAsync((signal) => api.listMembers(project.projectId, { limit: 100, offset, ...sort }, signal), [project.projectId, offset, sort.sort, sort.order]);
  const roles = useAsync((signal) => api.listProjectRoles(project.projectId, signal), [project.projectId]);
  const manage = project.can.membersManage;

  async function changeRole(m: Member, roleId: string) {
    try {
      await api.setMemberRole(project.projectId, m.userId, roleId);
      toast.success(`${m.email} is now ${roles.data?.items.find((r) => r.roleId === roleId)?.name ?? roleId}.`);
      members.reload();
    } catch (err) {
      toast.error(err);
    }
  }

  async function remove() {
    if (!removing) return;
    setBusy(true);
    try {
      await api.removeMember(project.projectId, removing.userId);
      toast.success(`Removed ${removing.email}.`);
      setRemoving(null);
      members.reload();
      reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="row">
        <span className="page-sub" style={{ margin: 0 }}>
          Each person has one role in this project. Roles decide what they can see and change.
        </span>
        <div className="spacer" />
        {manage ? (
          <button className="btn btn-primary" onClick={() => setAdding(true)}>
            <UserPlus size={14} />
            Add person
          </button>
        ) : null}
      </div>
      <div className={members.loading && members.data ? 'card is-busy' : 'card'}>
        {members.loading && !members.data ? (
          <LoadingState />
        ) : members.error ? (
          <ErrorState error={members.error} retry={members.reload} />
        ) : !members.data || members.data.items.length === 0 ? (
          <EmptyState title="Nobody here yet" />
        ) : (
          <>
            <TableWrap>
              <table className="table">
                <thead>
                  <tr>
                    <SortTh label="Person" k="person" text state={sort} onSort={onSort} />
                    <SortTh label="Role" k="role" text state={sort} onSort={onSort} />
                    <SortTh label="Status" k="status" text state={sort} onSort={onSort} />
                    <SortTh label="Joined" k="joined" state={sort} onSort={onSort} />
                    {manage ? <th className="actions" /> : null}
                  </tr>
                </thead>
                <tbody>
                  {members.data.items.map((m) => (
                    <tr key={m.userId}>
                      <td>
                        <div className="row">
                          <span className="avatar" style={{ width: 28, height: 28, fontSize: 12 }}>
                            {m.email.charAt(0)}
                          </span>
                          <div>
                            <div className="cell-strong">
                              {m.name || m.email}
                              {m.userId === session?.userId ? <span className="list-meta"> (you)</span> : null}
                            </div>
                            {m.name ? <div className="list-meta">{m.email}</div> : null}
                          </div>
                        </div>
                      </td>
                      <td>
                        {manage && roles.data ? (
                          <select className="select" value={m.roleId} onChange={(e) => void changeRole(m, e.target.value)} aria-label={`Role of ${m.email}`}>
                            {roles.data.items.map((r) => (
                              <option key={r.roleId} value={r.roleId}>
                                {r.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span className="badge badge-member">{m.roleName}</span>
                        )}
                      </td>
                      <td>
                        <span className={`badge ${m.status === 'active' ? 'badge-ok' : 'badge-muted'}`}>{m.status}</span>
                      </td>
                      <td>
                        <TimeCell iso={m.joinedAt} />
                      </td>
                      {manage ? (
                        <td className="actions">
                          <IconBtn title="Remove from project" danger onClick={() => setRemoving(m)}>
                            <UserMinus size={13} />
                          </IconBtn>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
            <Pager total={members.data.total} limit={100} offset={offset} onOffset={setOffset} />
          </>
        )}
      </div>

      {adding && roles.data ? (
        <AddMemberDialog
          projectId={project.projectId}
          roles={roles.data.items}
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            members.reload();
            reload();
          }}
        />
      ) : null}
      {removing ? (
        <ConfirmModal title="Remove from project" verb="Remove" busy={busy} onConfirm={() => void remove()} onClose={() => setRemoving(null)}>
          <p>
            <strong>{removing.email}</strong> loses access to every game in {project.name}. Their account stays, and you can add them back later.
          </p>
        </ConfirmModal>
      ) : null}
    </div>
  );
}

function AddMemberDialog({ projectId, roles, onClose, onDone }: { projectId: string; roles: AccessRole[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [email, setEmail] = useState('');
  const [roleId, setRoleId] = useState(roles.find((r) => r.roleId === 'project:developer')?.roleId ?? roles[roles.length - 1]?.roleId ?? '');
  const role = roles.find((r) => r.roleId === roleId);
  const { busy, error, submit } = useSubmit(async () => {
    await api.addMember(projectId, { email: email.trim(), roleId });
    toast.success(`Added ${email.trim()}.`);
    onDone();
  });
  return (
    <FormDialog title="Add a person" submitLabel="Add" busy={busy} error={error} disabled={!email.trim() || !roleId} onSubmit={submit} onClose={onClose}>
      <div className="field">
        <label className="label" htmlFor="am-email">E-mail</label>
        <input id="am-email" className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@studio.com" autoFocus />
        <span className="hint">They need an account first. An administrator creates it under Accounts.</span>
      </div>
      <div className="field">
        <label className="label" htmlFor="am-role">Role</label>
        <select id="am-role" className="select" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
          {roles.map((r) => (
            <option key={r.roleId} value={r.roleId}>
              {r.name}
              {r.isSystem ? '' : ' (custom)'}
            </option>
          ))}
        </select>
        {role?.description ? <span className="hint">{role.description}</span> : null}
      </div>
    </FormDialog>
  );
}

// ---------------------------------------------------------------- roles
export function ProjectRolesTab() {
  const { project } = useProject();
  const toast = useToast();
  const roles = useAsync((signal) => api.listProjectRoles(project.projectId, signal), [project.projectId]);
  const catalog = useAsync((signal) => api.permissions(signal), []);
  const [editing, setEditing] = useState<AccessRole | 'new' | null>(null);
  const [deleting, setDeleting] = useState<AccessRole | null>(null);
  const [rSort, onRSort] = useSort<'role' | 'permissions'>('role', 'asc');
  const sortedRoles = useSortedRows(roles.data?.items, rSort, { role: (r) => r.name, permissions: (r) => r.permissions.length });
  const [busy, setBusy] = useState(false);
  const manage = project.can.roles;

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    try {
      await api.deleteProjectRole(project.projectId, deleting.roleId);
      toast.success(`Deleted ${deleting.name}.`);
      setDeleting(null);
      roles.reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="row">
        <span className="page-sub" style={{ margin: 0 }}>
          System roles are the same in every project. Custom roles pick exactly the permissions you want.
        </span>
        <div className="spacer" />
        {manage ? (
          <button className="btn btn-primary" onClick={() => setEditing('new')} disabled={!catalog.data}>
            <Plus size={14} />
            New role
          </button>
        ) : null}
      </div>
      <div className={roles.loading && roles.data ? 'card is-busy' : 'card'}>
        {roles.loading && !roles.data ? (
          <LoadingState />
        ) : roles.error ? (
          <ErrorState error={roles.error} retry={roles.reload} />
        ) : (
          <TableWrap>
            <table className="table">
              <thead>
                <tr>
                  <SortTh label="Role" k="role" text state={rSort} onSort={onRSort} />
                  <SortTh label="Permissions" k="permissions" state={rSort} onSort={onRSort} />
                  {manage ? <th className="actions" /> : null}
                </tr>
              </thead>
              <tbody>
                {sortedRoles.map((r) => (
                  <tr key={r.roleId}>
                    <td style={{ minWidth: 200 }}>
                      <div className="row">
                        <span className="cell-strong">{r.name}</span>
                        <span className={`badge ${r.isSystem ? 'badge-muted' : 'badge-admin'}`}>{r.isSystem ? 'system' : 'custom'}</span>
                      </div>
                      {r.description ? <div className="list-meta">{r.description}</div> : null}
                    </td>
                    <td>
                      <div className="chips">
                        {r.permissions.map((p) => (
                          <PermChip key={p} p={p} />
                        ))}
                      </div>
                    </td>
                    {manage ? (
                      <td className="actions">
                        {r.isSystem ? null : (
                          <div className="row" style={{ justifyContent: 'flex-end' }}>
                            <IconBtn title="Edit role" onClick={() => setEditing(r)} disabled={!catalog.data}>
                              <Pencil size={13} />
                            </IconBtn>
                            <IconBtn title="Delete role" danger onClick={() => setDeleting(r)}>
                              <Trash2 size={13} />
                            </IconBtn>
                          </div>
                        )}
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        )}
      </div>

      {editing && catalog.data ? (
        <RoleDialog
          projectId={project.projectId}
          role={editing === 'new' ? null : editing}
          catalog={catalog.data.project}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            roles.reload();
          }}
        />
      ) : null}
      {deleting ? (
        <ConfirmModal title="Delete role" busy={busy} onConfirm={() => void remove()} onClose={() => setDeleting(null)}>
          <p>
            Delete the role <strong>{deleting.name}</strong>? A role that someone still holds cannot be deleted; move them to another role first.
          </p>
        </ConfirmModal>
      ) : null}
    </div>
  );
}

/** Permission checkboxes with their descriptions. */
export function PermissionPicker({
  catalog,
  value,
  onChange,
}: {
  catalog: { permission: string; description: string }[];
  value: string[];
  onChange: (v: string[]) => void;
}) {
  const set = new Set(value);
  return (
    <div className="perm-grid">
      {catalog.map((p) => (
        <label key={p.permission} className="perm">
          <input
            type="checkbox"
            checked={set.has(p.permission)}
            onChange={(e) => {
              const next = new Set(set);
              if (e.target.checked) next.add(p.permission);
              else next.delete(p.permission);
              onChange(catalog.map((c) => c.permission).filter((c) => next.has(c)));
            }}
          />
          <span>
            <div className="perm-name">{p.permission}</div>
            <div className="perm-desc">{p.description}</div>
          </span>
        </label>
      ))}
    </div>
  );
}

function RoleDialog({
  projectId,
  role,
  catalog,
  onClose,
  onDone,
}: {
  projectId: string;
  role: AccessRole | null;
  catalog: { permission: string; description: string }[];
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [perms, setPerms] = useState<string[]>(role?.permissions ?? ['project:read', 'games:read']);
  const { busy, error, submit } = useSubmit(async () => {
    const body = { name: name.trim(), description: description.trim(), permissions: perms };
    if (role) await api.updateProjectRole(projectId, role.roleId, body);
    else await api.createProjectRole(projectId, body);
    toast.success(role ? `Saved ${body.name}.` : `Created ${body.name}.`);
    onDone();
  });
  return (
    <FormDialog
      title={role ? `Edit ${role.name}` : 'New role'}
      submitLabel={role ? 'Save' : 'Create role'}
      busy={busy}
      error={error}
      disabled={!name.trim() || perms.length === 0}
      onSubmit={submit}
      onClose={onClose}
      wide
    >
      <div className="field">
        <label className="label" htmlFor="rl-name">Name</label>
        <input id="rl-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Economy designer" autoFocus />
      </div>
      <div className="field">
        <label className="label" htmlFor="rl-desc">Description</label>
        <input id="rl-desc" className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Edits stock, RAP and config, nothing else." />
      </div>
      <div className="field">
        <span className="label">Permissions ({perms.length})</span>
        <PermissionPicker catalog={catalog} value={perms} onChange={setPerms} />
        <span className="hint">You can only grant permissions you hold yourself.</span>
      </div>
    </FormDialog>
  );
}

// ---------------------------------------------------------------- api keys
const DEFAULT_KEY_PERMS = ['stock:read', 'stock:write', 'serial:read', 'serial:write', 'groups:read', 'groups:write', 'rap:read', 'rap:write', 'config:read'];

export function ProjectKeysTab() {
  const { project, reload } = useProject();
  const toast = useToast();
  const keys = useAsync((signal) => api.listProjectKeys(project.projectId, signal), [project.projectId]);
  const catalog = useAsync((signal) => api.permissions(signal), []);
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<{ name: string; key: string } | null>(null);
  const [revoking, setRevoking] = useState<ProjectKey | null>(null);
  const [showRevoked, setShowRevoked] = useState(false);
  const [busy, setBusy] = useState(false);
  const manage = project.can.keysManage;
  const [kSort, onKSort] = useSort<'key' | 'permissions' | 'lastUsed' | 'created'>('created', 'desc');
  const items = sortRows((keys.data?.items ?? []).filter((k) => showRevoked || !k.revokedAt), kSort, {
    key: (k) => k.name,
    permissions: (k) => k.permissions.length,
    lastUsed: (k) => at(k.lastUsedAt),
    created: (k) => at(k.createdAt),
  });

  async function revoke() {
    if (!revoking) return;
    setBusy(true);
    try {
      await api.revokeProjectKey(project.projectId, revoking.keyId);
      toast.success(`Revoked ${revoking.name}.`);
      setRevoking(null);
      keys.reload();
      reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <Alert kind="info">
        Project keys work for every game in {project.name}. To limit a key to one game, create it from that game's API keys tab.
      </Alert>
      <div className="row">
        <label className="check">
          <input type="checkbox" checked={showRevoked} onChange={(e) => setShowRevoked(e.target.checked)} />
          Show revoked
        </label>
        <div className="spacer" />
        {manage ? (
          <button className="btn btn-primary" onClick={() => setCreating(true)} disabled={!catalog.data}>
            <KeyRound size={14} />
            New key
          </button>
        ) : null}
      </div>
      <div className={keys.loading && keys.data ? 'card is-busy' : 'card'}>
        {keys.loading && !keys.data ? (
          <LoadingState />
        ) : keys.error ? (
          <ErrorState error={keys.error} retry={keys.reload} />
        ) : items.length === 0 ? (
          <EmptyState title="No project keys" msg="Game servers authenticate with a key. Create one and store it as a Roblox secret." />
        ) : (
          <TableWrap>
            <table className="table">
              <thead>
                <tr>
                  <SortTh label="Key" k="key" text state={kSort} onSort={onKSort} />
                  <SortTh label="Permissions" k="permissions" state={kSort} onSort={onKSort} />
                  <SortTh label="Last used" k="lastUsed" state={kSort} onSort={onKSort} />
                  <SortTh label="Created" k="created" state={kSort} onSort={onKSort} />
                  {manage ? <th className="actions" /> : null}
                </tr>
              </thead>
              <tbody>
                {items.map((k) => (
                  <tr key={k.keyId} className={k.revokedAt ? 'row-deleted' : undefined}>
                    <td>
                      <div className="cell-strong">{k.name}</div>
                      <div className="list-meta mono">{k.keyId}</div>
                    </td>
                    <td>
                      <div className="chips">
                        {k.permissions.map((p) => (
                          <PermChip key={p} p={p} />
                        ))}
                      </div>
                    </td>
                    <td>
                      <TimeCell iso={k.lastUsedAt} />
                    </td>
                    <td>
                      <TimeCell iso={k.createdAt} />
                    </td>
                    {manage ? (
                      <td className="actions">
                        {k.revokedAt ? (
                          <span className="badge badge-danger">revoked</span>
                        ) : (
                          <IconBtn title="Revoke" danger onClick={() => setRevoking(k)}>
                            <Trash2 size={13} />
                          </IconBtn>
                        )}
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        )}
      </div>

      {creating && catalog.data ? (
        <CreateKeyDialog
          projectId={project.projectId}
          catalog={catalog.data.project}
          onClose={() => setCreating(false)}
          onCreated={(s) => {
            setCreating(false);
            setSecret(s);
            keys.reload();
            reload();
          }}
        />
      ) : null}
      {secret ? (
        <SecretModal
          title={`Key created: ${secret.name}`}
          label="API key"
          secret={secret.key}
          note="Store it as a secret in your game. Servers send it in the Authorization header."
          onClose={() => setSecret(null)}
        />
      ) : null}
      {revoking ? (
        <ConfirmModal title="Revoke key" verb="Revoke" busy={busy} onConfirm={() => void revoke()} onClose={() => setRevoking(null)}>
          <p>
            Servers using <strong>{revoking.name}</strong> stop working within a minute. This cannot be undone.
          </p>
        </ConfirmModal>
      ) : null}
    </div>
  );
}

function CreateKeyDialog({
  projectId,
  catalog,
  onClose,
  onCreated,
}: {
  projectId: string;
  catalog: { permission: string; description: string }[];
  onClose: () => void;
  onCreated: (s: { name: string; key: string }) => void;
}) {
  const [name, setName] = useState('');
  const [perms, setPerms] = useState(DEFAULT_KEY_PERMS.filter((p) => catalog.some((c) => c.permission === p)));
  const { busy, error, submit } = useSubmit(async () => {
    const k = await api.createProjectKey(projectId, { name: name.trim(), permissions: perms });
    onCreated({ name: k.name, key: k.key });
  });
  return (
    <FormDialog title="New project key" submitLabel="Create key" busy={busy} error={error} disabled={!name.trim() || perms.length === 0} onSubmit={submit} onClose={onClose} wide>
      <div className="field">
        <label className="label" htmlFor="pk-name">Name</label>
        <input id="pk-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Production servers" autoFocus />
      </div>
      <div className="field">
        <span className="label">Permissions ({perms.length})</span>
        <PermissionPicker catalog={catalog} value={perms} onChange={setPerms} />
      </div>
    </FormDialog>
  );
}

// ---------------------------------------------------------------- audit + settings
export function ProjectAuditTab() {
  const { project } = useProject();
  return <AuditTable load={(q, signal) => api.projectAudit(project.projectId, q, signal)} />;
}

export function ProjectSettingsTab() {
  const { project, reload } = useProject();
  const toast = useToast();
  const [name, setName] = useState(project.name);
  const [confirmStatus, setConfirmStatus] = useState(false);
  const save = useSubmit(async () => {
    await api.updateProject(project.projectId, { name: name.trim() });
    toast.success('Saved.');
    reload();
  });
  const next = project.status === 'active' ? 'disabled' : 'active';
  const status = useSubmit(async () => {
    await api.updateProject(project.projectId, { status: next });
    toast.success(next === 'disabled' ? 'Project disabled.' : 'Project enabled.');
    setConfirmStatus(false);
    reload();
  });

  return (
    <div className="settings">
      <SettingsSection title="General" about="The name people see in the panel. The project id is what keys and servers use, and it never changes.">
      <form className="card" onSubmit={(e) => void save.submit(e)}>
        <div className="card-body stack">
          {save.error ? <Alert>{String((save.error as Error).message)}</Alert> : null}
          <div className="field">
            <label className="label" htmlFor="ps-name">Project name</label>
            <input id="ps-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <dl className="kv">
            <dt>Project id</dt>
            <dd className="mono">{project.projectId}</dd>
            <dt>Created</dt>
            <dd>
              <TimeCell iso={project.createdAt} />
            </dd>
          </dl>
          <div className="row">
            <div className="spacer" />
            <button className="btn btn-primary" type="submit" disabled={save.busy || !name.trim() || name.trim() === project.name}>
              Save
            </button>
          </div>
        </div>
      </form>
      </SettingsSection>

      <SettingsSection
        title={project.status === 'active' ? 'Disable project' : 'Enable project'}
        about="Affects every game server that uses this project."
      >
      <div className="card">
        <div className="card-body row row-stack">
          <span style={{ color: 'var(--fg-muted)' }}>
            {project.status === 'active'
              ? 'A disabled project keeps its data, but its keys and games stop answering game servers.'
              : 'Turn the project back on. Keys and games work again right away.'}
          </span>
          <div className="spacer" />
          <button className={`btn ${project.status === 'active' ? 'btn-danger' : 'btn-primary'}`} onClick={() => setConfirmStatus(true)}>
            {project.status === 'active' ? 'Disable' : 'Enable'}
          </button>
        </div>
      </div>
      </SettingsSection>

      {confirmStatus ? (
        <ConfirmModal
          title={next === 'disabled' ? 'Disable project' : 'Enable project'}
          verb={next === 'disabled' ? 'Disable' : 'Enable'}
          danger={next === 'disabled'}
          busy={status.busy}
          onConfirm={() => void status.submit()}
          onClose={() => setConfirmStatus(false)}
        >
          <p>
            {next === 'disabled' ? 'Game servers using this project stop working until you enable it again.' : `Enable ${project.name}?`}
          </p>
        </ConfirmModal>
      ) : null}
    </div>
  );
}
