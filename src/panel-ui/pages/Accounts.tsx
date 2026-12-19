import { useState, type FormEvent } from 'react';
import { Fingerprint, KeyRound, Plus, ShieldCheck, UserMinus, UserCheck } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, errorMessage, type Role, type User } from '../api';
import { SortTh, at, useSort, useSortedRows } from '../sort';
import { useAuth } from '../auth';
import { useAsync } from '../useAsync';
import {
  Alert,
  ConfirmModal,
  EmptyState,
  ErrorState,
  LoadingState,
  Modal,
  RoleBadge,
  SecretModal,
  Spinner,
  TimeCell,
  useToast,
} from '../ui';

export function Accounts() {
  const { session } = useAuth();
  const toast = useToast();

  const [creating, setCreating] = useState(false);
  const [resetting, setResetting] = useState<User | null>(null);
  const [access, setAccess] = useState<User | null>(null);
  /** Outlives the dialog that produced it — see KeysTab for the same shape. */
  const [secret, setSecret] = useState<{ username: string; password: string } | null>(null);

  const users = useAsync((signal) => api.listUsers(signal), []);
  const [sort, onSort] = useSort<'account' | 'type' | 'state' | 'created' | 'lastLogin'>('account', 'asc');
  const sortedUsers = useSortedRows(users.data?.items, sort, {
    account: (u) => u.name || u.username,
    type: (u) => u.role,
    state: (u) => (u.disabledAt ? 'disabled' : u.mustChangePassword ? 'must change password' : 'active'),
    created: (u) => at(u.createdAt),
    lastLogin: (u) => at(u.lastLoginAt),
  });

  async function patch(user: User, body: { role?: Role; disabled?: boolean }) {
    try {
      await api.updateUser(user.userId, body);
      toast.success(`Updated ${user.username}.`);
      users.reload();
    } catch (err) {
      toast.error(err);
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Accounts</h1>
          <div className="page-sub">
            Who can sign in. Owners and admins reach every game; members only the projects they were added to.
          </div>
        </div>
        <button className="btn btn-primary" onClick={() => setCreating(true)}>
          <Plus size={14} />
          New account
        </button>
      </div>

      <div className="card">
        {users.loading ? (
          <LoadingState label="Loading accounts…" />
        ) : users.error ? (
          <ErrorState error={users.error} retry={users.reload} />
        ) : !users.data || users.data.items.length === 0 ? (
          <EmptyState title="No accounts" msg="That should not be possible — you are signed in." />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <SortTh label="Account" k="account" text state={sort} onSort={onSort} />
                  <SortTh label="Type" k="type" text state={sort} onSort={onSort} />
                  <SortTh label="State" k="state" text state={sort} onSort={onSort} />
                  <SortTh label="Created" k="created" state={sort} onSort={onSort} />
                  <SortTh label="Last login" k="lastLogin" state={sort} onSort={onSort} />
                  <th className="actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {sortedUsers.map((u) => {
                  const isSelf = u.userId === session?.userId;
                  return (
                    <tr key={u.userId} className={u.disabledAt ? 'row-deleted' : undefined}>
                      <td className="cell-strong">
                        {u.name}
                        {isSelf ? (
                          <span className="badge badge-muted" style={{ marginLeft: 6 }}>
                            you
                          </span>
                        ) : null}
                        <div className="mono" style={{ color: 'var(--fg-subtle)', fontWeight: 400 }}>
                          {u.username}
                        </div>
                      </td>
                      <td>
                        <RoleBadge role={u.role} />
                      </td>
                      <td>
                        {u.disabledAt ? (
                          <span className="badge badge-danger">disabled</span>
                        ) : u.mustChangePassword ? (
                          <span className="badge badge-warn">must change password</span>
                        ) : (
                          <span className="badge badge-ok">active</span>
                        )}
                      </td>
                      <td>
                        <TimeCell iso={u.createdAt} />
                      </td>
                      <td>
                        {u.lastLoginAt ? <TimeCell iso={u.lastLoginAt} /> : <span className="badge badge-muted">never</span>}
                      </td>
                      <td className="actions">
                        <div className="row" style={{ justifyContent: 'flex-end' }}>
                          <button className="btn btn-sm" onClick={() => setAccess(u)} title="Projects and global roles">
                            <Fingerprint size={13} />
                            Access
                          </button>
                          <button className="btn btn-sm" onClick={() => setResetting(u)} title="Generate a new password">
                            <KeyRound size={13} />
                            Reset
                          </button>
                          {/* Self-service guards. The server has its own last-owner rule; these
                              just stop the obvious foot-guns from being one click away. */}
                          <label className="row" style={{ gap: 4 }} title={isSelf ? 'You cannot change your own type' : 'Account type'}>
                            <ShieldCheck size={13} />
                            <select
                              className="select"
                              value={u.role}
                              disabled={isSelf}
                              onChange={(e) => void patch(u, { role: e.target.value as Role })}
                            >
                              <option value="owner">owner</option>
                              <option value="admin">admin</option>
                              <option value="member">member</option>
                            </select>
                          </label>
                          <button
                            className="btn btn-sm"
                            disabled={isSelf}
                            title={isSelf ? 'You cannot disable yourself' : u.disabledAt ? 'Enable' : 'Disable'}
                            style={u.disabledAt ? undefined : { color: 'var(--danger)' }}
                            onClick={() => void patch(u, { disabled: !u.disabledAt })}
                          >
                            {u.disabledAt ? <UserCheck size={13} /> : <UserMinus size={13} />}
                            {u.disabledAt ? 'Enable' : 'Disable'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {creating ? (
        <CreateUserDialog
          onClose={() => setCreating(false)}
          onCreated={(username, password) => {
            setCreating(false);
            setSecret({ username, password });
            users.reload();
          }}
        />
      ) : null}

      {access ? <AccessDialog user={access} onClose={() => setAccess(null)} onChanged={users.reload} /> : null}

      {resetting ? (
        <ResetPasswordDialog
          user={resetting}
          onClose={() => setResetting(null)}
          onDone={(password) => {
            const username = resetting.username;
            setResetting(null);
            setSecret({ username, password });
            users.reload();
          }}
        />
      ) : null}

      {secret ? (
        <SecretModal
          title="Password generated"
          label={`Password for ${secret.username}`}
          secret={secret.password}
          note="Hand this to them over a channel you trust. They will be forced to change it at first sign-in."
          onClose={() => setSecret(null)}
        />
      ) : null}
    </div>
  );
}

function CreateUserDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (username: string, password: string) => void;
}) {
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState<Role>('member');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.createUser(username, role, name.trim() || undefined);
      onCreated(res.user.username, res.password);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="New account"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" type="submit" form="create-user" disabled={busy || !username}>
            {busy ? <Spinner size={14} /> : null}
            Create account
          </button>
        </>
      }
    >
      <form className="dialog-body" id="create-user" onSubmit={submit}>
        {error ? <Alert>{errorMessage(error)}</Alert> : null}

        <div className="field">
          <label className="label" htmlFor="u">
            E-mail
          </label>
          <input
            id="u"
            type="email"
            className="input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            required
            disabled={busy}
          />
          <span className="hint">They sign in with this address.</span>
        </div>

        <div className="field">
          <label className="label" htmlFor="n">
            Name <span style={{ color: 'var(--fg-subtle)' }}>(optional)</span>
          </label>
          <input id="n" className="input" value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
        </div>

        <div className="field">
          <label className="label" htmlFor="r">
            Account type
          </label>
          <select id="r" className="select" value={role} onChange={(e) => setRole(e.target.value as Role)} disabled={busy}>
            <option value="member">member — only the projects they are added to</option>
            <option value="admin">admin — runs every game (data, not keys or accounts)</option>
            <option value="owner">owner — everything, including accounts and purge</option>
          </select>
          <span className="hint">Only an owner can create owners and admins.</span>
        </div>

        <Alert kind="info">A password is generated and shown once on the next screen.</Alert>
      </form>
    </Modal>
  );
}

function ResetPasswordDialog({
  user,
  onClose,
  onDone,
}: {
  user: User;
  onClose: () => void;
  onDone: (password: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.resetUserPassword(user.userId);
      onDone(res.password);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  return (
    <ConfirmModal
      title={`Reset password for ${user.username}?`}
      verb="Generate new password"
      danger={false}
      busy={busy}
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      {error ? <Alert>{errorMessage(error)}</Alert> : null}
      <p>
        Their current password stops working immediately and every session they have is signed out. The new password is
        shown once, here.
      </p>
    </ConfirmModal>
  );
}

/** Where a person has access: their project memberships and their global roles. */
function AccessDialog({ user, onClose, onChanged }: { user: User; onClose: () => void; onChanged: () => void }) {
  const { canManageGlobalRoles } = useAuth();
  const toast = useToast();
  const detail = useAsync((signal) => api.getUserAccess(user.userId, signal), [user.userId]);
  const roles = useAsync((signal) => (canManageGlobalRoles ? api.listGlobalRoles(signal) : Promise.resolve(null)), [canManageGlobalRoles]);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const current = picked ?? detail.data?.globalRoles.map((r) => r.roleId) ?? [];

  async function save() {
    setBusy(true);
    try {
      await api.setGlobalRoles(user.userId, current);
      toast.success(`Saved global roles of ${user.username}.`);
      setPicked(null);
      detail.reload();
      onChanged();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Access of ${user.name || user.username}`}
      wide
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Close
          </button>
          {canManageGlobalRoles ? (
            <button className="btn btn-primary" disabled={busy || picked === null} onClick={() => void save()}>
              {busy ? <Spinner size={14} /> : null}
              Save global roles
            </button>
          ) : null}
        </>
      }
    >
      <div className="dialog-body">
        {detail.loading && !detail.data ? (
          <LoadingState />
        ) : detail.error ? (
          <ErrorState error={detail.error} retry={detail.reload} />
        ) : detail.data ? (
          <>
            <div className="field">
              <span className="label">Projects</span>
              {detail.data.memberships.length === 0 ? (
                <span className="hint">Not a member of any project.</span>
              ) : (
                <div className="card">
                  <div className="list">
                    {detail.data.memberships.map((m) => (
                      <Link key={m.projectId} className="list-item" to={`/projects/${encodeURIComponent(m.projectId)}/members`} onClick={onClose}>
                        <div className="list-main">
                          <div className="list-title">{m.projectName}</div>
                          <div className="list-meta mono">{m.projectId}</div>
                        </div>
                        <span className="badge badge-member">{m.roleName}</span>
                      </Link>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="field">
              <span className="label">Global roles (apply to every project)</span>
              {canManageGlobalRoles && roles.data ? (
                <div className="perm-grid">
                  {roles.data.items.map((r) => (
                    <label key={r.roleId} className="perm">
                      <input
                        type="checkbox"
                        checked={current.includes(r.roleId)}
                        onChange={(e) =>
                          setPicked(e.target.checked ? [...current, r.roleId] : current.filter((x) => x !== r.roleId))
                        }
                      />
                      <span>
                        <div className="perm-name">{r.name}</div>
                        <div className="perm-desc">{r.description ?? r.permissions.join(', ')}</div>
                      </span>
                    </label>
                  ))}
                </div>
              ) : detail.data.globalRoles.length === 0 ? (
                <span className="hint">None.</span>
              ) : (
                <div className="chips">
                  {detail.data.globalRoles.map((r) => (
                    <span key={r.roleId} className="chip">
                      {r.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
