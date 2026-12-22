import { useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Coins, Crown, Package, Plus, Trash2, UserMinus, UserPlus } from 'lucide-react';
import { api, errorMessage, newIdempotencyKey, type Group, type GroupDetail, type GroupLeaderboard, type Paged } from '../api';
import { useAsync } from '../useAsync';
import { SortTh, at, useSort, useSortedRows } from '../sort';
import { useDebounced } from '../useDebounced';
import {
  ConfirmModal,
  EmptyState,
  ErrorState,
  FormDialog,
  IconBtn,
  LoadingState,
  Modal,
  Pager,
  SearchInput,
  TimeCell,
  num,
  useSubmit,
  useToast,
  TableWrap,
} from '../ui';
import type { GameContext } from './GameDetail';

const LIMIT = 50;

/** Guilds, clans, parties: anything players join together. The panel acts as an administrator,
 *  so in-game rank rules (who may kick whom) do not apply here. */
export function GroupsTab() {
  const { gameId, can } = useOutletContext<GameContext>();
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('');
  const [offset, setOffset] = useState(0);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [by, setBy] = useState('');
  const [sort, onSort] = useSort<'group' | 'kind' | 'members' | 'leader' | 'created'>('created', 'desc', () => setOffset(0));
  const [boardSort, onBoardSort] = useSort<'value' | 'group' | 'kind' | 'members' | 'leader'>('value', 'desc', () => setOffset(0));
  // The metric column flips who is #1; the other columns only relist the same ranking.
  const boardQuery = boardSort.sort === 'value' ? { order: boardSort.order } : { sort: boardSort.sort, sortOrder: boardSort.order };
  const q = useDebounced(search.trim(), 250);
  const k = useDebounced(kind.trim(), 250);
  const b = useDebounced(by.trim(), 400);

  const groups = useAsync<Paged<Group> | GroupLeaderboard>(
    (signal) =>
      b
        ? api.groupLeaderboard(gameId, { by: b, ...(q ? { search: q } : {}), ...(k ? { kind: k } : {}), ...boardQuery, limit: LIMIT, offset }, signal)
        : api.listGroups(gameId, { ...(q ? { search: q } : {}), ...(k ? { kind: k } : {}), ...sort, limit: LIMIT, offset }, signal),
    [gameId, q, k, b, offset, sort.sort, sort.order, boardSort.sort, boardSort.order],
  );
  const isBoard = (d: Paged<Group> | GroupLeaderboard): d is GroupLeaderboard => 'by' in d;
  const board = b && groups.data && isBoard(groups.data) ? groups.data : null;
  const list = !b && groups.data && !isBoard(groups.data) ? groups.data : null;

  return (
    <div className="stack">
      <div className="row row-wrap">
        <SearchInput value={search} onChange={(v) => { setSearch(v); setOffset(0); }} placeholder="Search by name…" />
        <input className="input" style={{ width: 160 }} value={kind} onChange={(e) => { setKind(e.target.value); setOffset(0); }} placeholder="Kind (guild, clan…)" aria-label="Kind" />
        <input
          className="input mono"
          style={{ width: 220 }}
          value={by}
          onChange={(e) => { setBy(e.target.value); setOffset(0); }}
          placeholder="Rank by: balance:coins, data.power…"
          aria-label="Rank by"
          list="rank-by-suggestions"
        />
        <datalist id="rank-by-suggestions">
          <option value="members" />
          <option value="balance:coins" />
          <option value="data.power" />
          <option value="data.level" />
        </datalist>
        <div className="spacer" />
        {can.groupsWrite ? (
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <Plus size={14} />
            New group
          </button>
        ) : null}
      </div>

      <div className={groups.loading && groups.data ? 'card is-busy' : 'card'}>
        {groups.loading && (!groups.data || isBoard(groups.data) !== !!b) ? (
          <LoadingState label="Loading groups…" />
        ) : groups.error ? (
          b ? <EmptyState title="Can't rank by that" msg={`${errorMessage(groups.error)} Examples: members, balance:coins, item:sword, data.power, data.stats.power.`} /> : <ErrorState error={groups.error} retry={groups.reload} />
        ) : board ? (
          board.items.length === 0 ? (
            <EmptyState title="Nobody on this board yet" msg={`No group${k ? ` of kind ${k}` : ''} has a number for ${board.by}.`} />
          ) : (
            <>
              <TableWrap>
                <table className="table">
                  <thead>
                    <tr>
                      <SortTh label="Rank" k="value" num state={{ sort: boardSort.sort, order: boardSort.order === 'desc' ? 'asc' : 'desc' }} onSort={() => onBoardSort('value', 'desc')} style={{ width: 80 }} />
                      <SortTh label="Group" k="group" text state={boardSort} onSort={onBoardSort} />
                      <SortTh label="Kind" k="kind" text state={boardSort} onSort={onBoardSort} />
                      <SortTh label={board.by} k="value" num state={boardSort} onSort={onBoardSort} />
                      <SortTh label="Members" k="members" num state={boardSort} onSort={onBoardSort} />
                      <SortTh label="Leader" k="leader" text state={boardSort} onSort={onBoardSort} />
                    </tr>
                  </thead>
                  <tbody>
                    {board.items.map((g) => (
                      <tr key={g.groupId} className="row-click" onClick={() => setOpen(g.groupId)}>
                        <td className="num cell-strong">{g.rank <= 3 ? ['🥇', '🥈', '🥉'][g.rank - 1] : `#${g.rank}`}</td>
                        <td>
                          <span className="cell-strong">{g.name}</span>
                          {g.tag ? <span className="chip" style={{ marginLeft: 6 }}>[{g.tag}]</span> : null}
                        </td>
                        <td><span className="badge badge-muted">{g.kind}</span></td>
                        <td className="num cell-strong">{num(g.value)}</td>
                        <td className="num">{num(g.memberCount)}</td>
                        <td className="mono">{g.leaderId}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
              <Pager total={board.total} limit={LIMIT} offset={offset} onOffset={setOffset} />
            </>
          )
        ) : !list || list.items.length === 0 ? (
          <EmptyState
            title={q || k ? 'No groups match' : 'No groups yet'}
            msg={q || k ? 'Try another name or kind.' : 'Groups are created by your game through the API, or here.'}
          />
        ) : (
          <>
            <TableWrap>
              <table className="table">
                <thead>
                  <tr>
                    <SortTh label="Group" k="group" text state={sort} onSort={onSort} />
                    <SortTh label="Kind" k="kind" text state={sort} onSort={onSort} />
                    <SortTh label="Members" k="members" num state={sort} onSort={onSort} />
                    <SortTh label="Leader" k="leader" text state={sort} onSort={onSort} />
                    <SortTh label="Created" k="created" state={sort} onSort={onSort} />
                  </tr>
                </thead>
                <tbody>
                  {list.items.map((g) => (
                    <tr key={g.groupId} className="row-click" onClick={() => setOpen(g.groupId)}>
                      <td>
                        <span className="cell-strong">{g.name}</span>
                        {g.tag ? <span className="chip" style={{ marginLeft: 6 }}>[{g.tag}]</span> : null}
                      </td>
                      <td>
                        <span className="badge badge-muted">{g.kind}</span>
                      </td>
                      <td className="num">
                        {num(g.memberCount)}
                        {g.maxMembers ? <span className="list-meta"> / {num(g.maxMembers)}</span> : null}
                      </td>
                      <td className="mono">{g.leaderId}</td>
                      <td>
                        <TimeCell iso={g.createdAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
            <Pager total={list.total} limit={LIMIT} offset={offset} onOffset={setOffset} />
          </>
        )}
      </div>

      {creating ? (
        <CreateGroupDialog
          gameId={gameId}
          onClose={() => setCreating(false)}
          onDone={() => {
            setCreating(false);
            groups.reload();
          }}
        />
      ) : null}
      {open ? (
        <GroupDialog
          gameId={gameId}
          groupId={open}
          canWrite={can.groupsWrite}
          onClose={() => setOpen(null)}
          onChanged={groups.reload}
        />
      ) : null}
    </div>
  );
}

function CreateGroupDialog({ gameId, onClose, onDone }: { gameId: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [idem] = useState(newIdempotencyKey);
  const [kind, setKind] = useState('guild');
  const [name, setName] = useState('');
  const [tag, setTag] = useState('');
  const [leaderId, setLeaderId] = useState('');
  const [maxMembers, setMaxMembers] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await api.createGroup(
      gameId,
      { kind, name: name.trim(), tag: tag.trim() || null, leaderId: leaderId.trim(), maxMembers: maxMembers ? Number(maxMembers) : null },
      idem,
    );
    toast.success(`Created ${name.trim()}.`);
    onDone();
  });
  return (
    <FormDialog title="New group" submitLabel="Create group" busy={busy} error={error} disabled={!name.trim() || !leaderId.trim() || !kind} onSubmit={submit} onClose={onClose}>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: 2 }}>
          <label className="label" htmlFor="cg-name">Name</label>
          <input id="cg-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Knights of Dawn" autoFocus />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label className="label" htmlFor="cg-tag">Tag</label>
          <input id="cg-tag" className="input" value={tag} onChange={(e) => setTag(e.target.value)} placeholder="KOD" maxLength={16} />
        </div>
      </div>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: 1 }}>
          <label className="label" htmlFor="cg-kind">Kind</label>
          <input id="cg-kind" className="input mono" value={kind} onChange={(e) => setKind(e.target.value)} placeholder="guild" />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label className="label" htmlFor="cg-max">Member limit</label>
          <input id="cg-max" className="input input-num" type="number" min={1} value={maxMembers} onChange={(e) => setMaxMembers(e.target.value)} placeholder="No limit" />
        </div>
      </div>
      <div className="field">
        <label className="label" htmlFor="cg-leader">Leader (player id)</label>
        <input id="cg-leader" className="input mono" value={leaderId} onChange={(e) => setLeaderId(e.target.value)} placeholder="Roblox UserId, e.g. 123456" />
        <span className="hint">Groups start with the roles leader, officer and member. A player can be in one group of each kind.</span>
      </div>
    </FormDialog>
  );
}

type Sub = 'add' | 'balance' | 'item' | 'disband' | { leader: string } | { kick: string } | null;

function GroupDialog({
  gameId,
  groupId,
  canWrite,
  onClose,
  onChanged,
}: {
  gameId: string;
  groupId: string;
  canWrite: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [sub, setSub] = useState<Sub>(null);
  const [view, setView] = useState<'members' | 'inventory' | 'data'>('members');
  const [mOffset, setMOffset] = useState(0);
  const group = useAsync((signal) => api.getGroup(gameId, groupId, signal), [gameId, groupId]);
  const members = useAsync((signal) => api.listGroupMembers(gameId, groupId, { limit: 50, offset: mOffset }, signal), [gameId, groupId, mOffset]);
  const inventory = useAsync(
    (signal) => (view === 'inventory' ? api.groupInventory(gameId, groupId, { limit: 100, offset: 0 }, signal) : Promise.resolve(null)),
    [gameId, groupId, view],
  );
  const [mSort, onMSort] = useSort<'player' | 'role' | 'joined'>('role', 'desc');
  const sortedMembers = useSortedRows(members.data?.items, mSort, { player: (m) => m.playerId, role: (m) => m.rank, joined: (m) => at(m.joinedAt) });
  const [iSort, onISort] = useSort<'item' | 'quantity'>('item', 'asc');
  const sortedInventory = useSortedRows(inventory.data?.items, iSort, { item: (i) => i.itemKey, quantity: (i) => i.quantity });

  function refresh() {
    group.reload();
    members.reload();
    inventory.reload();
    onChanged();
  }

  async function setRole(playerId: string, roleId: string) {
    try {
      await api.setGroupMemberRole(gameId, groupId, playerId, roleId);
      toast.success(`Updated ${playerId}.`);
      refresh();
    } catch (err) {
      toast.error(err);
    }
  }

  const g = group.data;

  return (
    <Modal title={g ? g.name : 'Group'} onClose={onClose} wide>
      <div className="dialog-body">
        {group.loading && !g ? (
          <LoadingState />
        ) : group.error ? (
          <ErrorState error={group.error} retry={group.reload} />
        ) : g ? (
          <>
            <GroupSummary g={g} />
            {canWrite ? (
              <div className="row row-wrap">
                <button className="btn btn-sm" onClick={() => setSub('add')}>
                  <UserPlus size={13} />
                  Add member
                </button>
                <button className="btn btn-sm" onClick={() => setSub('balance')}>
                  <Coins size={13} />
                  Adjust balance
                </button>
                <button className="btn btn-sm" onClick={() => setSub('item')}>
                  <Package size={13} />
                  Adjust inventory
                </button>
                <div className="spacer" />
                <button className="btn btn-sm btn-danger" onClick={() => setSub('disband')}>
                  <Trash2 size={13} />
                  Disband
                </button>
              </div>
            ) : null}

            <div className="seg" role="tablist">
              {(['members', 'inventory', 'data'] as const).map((v) => (
                <button key={v} type="button" className="seg-btn" aria-pressed={view === v} onClick={() => setView(v)}>
                  {v === 'members' ? 'Members' : v === 'inventory' ? 'Inventory' : 'Data'}
                </button>
              ))}
            </div>

            {view === 'members' ? (
              members.loading && !members.data ? (
                <LoadingState />
              ) : members.error ? (
                <ErrorState error={members.error} retry={members.reload} />
              ) : (
                <div className="card">
                  <TableWrap style={{ maxHeight: 320 }}>
                    <table className="table">
                      <thead>
                        <tr>
                          <SortTh label="Player" k="player" text state={mSort} onSort={onMSort} />
                          <SortTh label="Role" k="role" state={mSort} onSort={onMSort} />
                          <SortTh label="Joined" k="joined" state={mSort} onSort={onMSort} />
                          {canWrite ? <th className="actions" /> : null}
                        </tr>
                      </thead>
                      <tbody>
                        {sortedMembers.map((m) => (
                          <tr key={m.playerId}>
                            <td className="mono">
                              {m.playerId} {m.isLeader ? <Crown size={12} style={{ color: 'var(--warn)', verticalAlign: -1 }} /> : null}
                            </td>
                            <td>
                              {canWrite && !m.isLeader ? (
                                <select className="select" value={m.roleId} onChange={(e) => void setRole(m.playerId, e.target.value)} aria-label={`Role of ${m.playerId}`}>
                                  {g.roles
                                    .filter((r) => r.roleId !== 'leader')
                                    .map((r) => (
                                      <option key={r.roleId} value={r.roleId}>
                                        {r.name} (rank {r.rank})
                                      </option>
                                    ))}
                                </select>
                              ) : (
                                <span className="badge badge-member">{m.roleName}</span>
                              )}
                            </td>
                            <td>
                              <TimeCell iso={m.joinedAt} />
                            </td>
                            {canWrite ? (
                              <td className="actions">
                                {m.isLeader ? null : (
                                  <div className="row" style={{ justifyContent: 'flex-end' }}>
                                    <IconBtn title="Make leader" onClick={() => setSub({ leader: m.playerId })}>
                                      <Crown size={13} />
                                    </IconBtn>
                                    <IconBtn title="Remove from group" danger onClick={() => setSub({ kick: m.playerId })}>
                                      <UserMinus size={13} />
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
                  {members.data ? <Pager total={members.data.total} limit={50} offset={mOffset} onOffset={setMOffset} /> : null}
                </div>
              )
            ) : null}

            {view === 'inventory' ? (
              inventory.loading ? (
                <LoadingState />
              ) : inventory.error ? (
                <ErrorState error={inventory.error} retry={inventory.reload} />
              ) : !inventory.data || inventory.data.items.length === 0 ? (
                <EmptyState title="Inventory is empty" />
              ) : (
                <div className="card">
                  <TableWrap style={{ maxHeight: 320 }}>
                    <table className="table">
                      <thead>
                        <tr>
                          <SortTh label="Item" k="item" text state={iSort} onSort={onISort} />
                          <SortTh label="Quantity" k="quantity" num state={iSort} onSort={onISort} />
                        </tr>
                      </thead>
                      <tbody>
                        {sortedInventory.map((i) => (
                          <tr key={i.itemKey}>
                            <td className="cell-key">{i.itemKey}</td>
                            <td className="num">{num(i.quantity)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </TableWrap>
                </div>
              )
            ) : null}

            {view === 'data' ? (
              <pre className="code-block" style={{ maxHeight: 320, overflow: 'auto' }}>
                {JSON.stringify(g.data, null, 2)}
              </pre>
            ) : null}
          </>
        ) : null}
      </div>

      {sub === 'add' && g ? <AddGroupMemberDialog gameId={gameId} g={g} onClose={() => setSub(null)} onDone={() => { setSub(null); refresh(); }} /> : null}
      {(sub === 'balance' || sub === 'item') && g ? (
        <AdjustDialog gameId={gameId} g={g} what={sub} onClose={() => setSub(null)} onDone={() => { setSub(null); refresh(); }} />
      ) : null}
      {sub === 'disband' && g ? (
        <ConfirmModal
          title="Disband group"
          verb="Disband"
          confirmText={g.name}
          onConfirm={() => {
            api.disbandGroup(gameId, groupId).then(
              () => {
                toast.success(`Disbanded ${g.name}.`);
                onChanged();
                onClose();
              },
              (err) => toast.error(err),
            );
          }}
          onClose={() => setSub(null)}
        >
          <p>Members, roles, balances and inventory of {g.name} are deleted. This cannot be undone.</p>
        </ConfirmModal>
      ) : null}
      {sub && typeof sub === 'object' && 'leader' in sub ? (
        <ConfirmModal
          title="Transfer leadership"
          verb="Make leader"
          danger={false}
          onConfirm={() => {
            api.transferGroupLeader(gameId, groupId, sub.leader).then(
              () => {
                toast.success(`${sub.leader} now leads the group.`);
                setSub(null);
                refresh();
              },
              (err) => toast.error(err),
            );
          }}
          onClose={() => setSub(null)}
        >
          <p>
            <span className="mono">{sub.leader}</span> becomes the leader. The current leader moves to the next highest role.
          </p>
        </ConfirmModal>
      ) : null}
      {sub && typeof sub === 'object' && 'kick' in sub ? (
        <ConfirmModal
          title="Remove member"
          verb="Remove"
          onConfirm={() => {
            api.removeGroupMember(gameId, groupId, sub.kick).then(
              () => {
                toast.success(`Removed ${sub.kick}.`);
                setSub(null);
                refresh();
              },
              (err) => toast.error(err),
            );
          }}
          onClose={() => setSub(null)}
        >
          <p>
            Remove <span className="mono">{sub.kick}</span> from {g?.name}?
          </p>
        </ConfirmModal>
      ) : null}
    </Modal>
  );
}

function GroupSummary({ g }: { g: GroupDetail }) {
  const balances = Object.entries(g.balances);
  return (
    <div className="stats" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(118px, 1fr))', gap: 'var(--sp-3)' }}>
      <div className="stat">
        <div className="stat-label">Members</div>
        <div className="stat-value" style={{ fontSize: 'var(--text-xl)' }}>
          {num(g.memberCount)}
          {g.maxMembers ? <span className="list-meta"> / {num(g.maxMembers)}</span> : null}
        </div>
      </div>
      <div className="stat">
        <div className="stat-label">Leader</div>
        <div className="mono" style={{ marginTop: 6 }}>{g.leaderId}</div>
      </div>
      <div className="stat">
        <div className="stat-label">Roles</div>
        <div className="chips" style={{ marginTop: 6 }}>
          {g.roles.map((r) => (
            <span key={r.roleId} className="chip">{r.name}</span>
          ))}
        </div>
      </div>
      <div className="stat">
        <div className="stat-label">Treasury</div>
        {balances.length === 0 ? (
          <div className="list-meta" style={{ marginTop: 6 }}>Empty</div>
        ) : (
          <div style={{ marginTop: 4 }}>
            {balances.map(([c, v]) => (
              <div key={c} className="row" style={{ justifyContent: 'space-between' }}>
                <span className="mono">{c}</span>
                <b className="num">{num(v)}</b>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function AddGroupMemberDialog({ gameId, g, onClose, onDone }: { gameId: string; g: GroupDetail; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [playerId, setPlayerId] = useState('');
  const [roleId, setRoleId] = useState(g.defaultRoleId);
  const { busy, error, submit } = useSubmit(async () => {
    await api.addGroupMember(gameId, g.groupId, { playerId: playerId.trim(), roleId });
    toast.success(`Added ${playerId.trim()}.`);
    onDone();
  });
  return (
    <FormDialog title={`Add to ${g.name}`} submitLabel="Add" busy={busy} error={error} disabled={!playerId.trim()} onSubmit={submit} onClose={onClose}>
      <div className="field">
        <label className="label" htmlFor="gm-p">Player id</label>
        <input id="gm-p" className="input mono" value={playerId} onChange={(e) => setPlayerId(e.target.value)} autoFocus />
      </div>
      <div className="field">
        <label className="label" htmlFor="gm-r">Role</label>
        <select id="gm-r" className="select" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
          {g.roles
            .filter((r) => r.roleId !== 'leader')
            .map((r) => (
              <option key={r.roleId} value={r.roleId}>
                {r.name}
              </option>
            ))}
        </select>
      </div>
    </FormDialog>
  );
}

function AdjustDialog({
  gameId,
  g,
  what,
  onClose,
  onDone,
}: {
  gameId: string;
  g: GroupDetail;
  what: 'balance' | 'item';
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [idem] = useState(newIdempotencyKey);
  const [key, setKey] = useState(what === 'balance' ? Object.keys(g.balances)[0] ?? 'coins' : '');
  const [delta, setDelta] = useState('');
  const n = Number(delta);
  const { busy, error, submit } = useSubmit(async () => {
    if (what === 'balance') await api.adjustGroupBalance(gameId, g.groupId, key.trim(), n, idem);
    else await api.adjustGroupItem(gameId, g.groupId, key.trim(), n, idem);
    toast.success(`${n > 0 ? 'Added' : 'Removed'} ${num(Math.abs(n))} ${key.trim()}.`);
    onDone();
  });
  return (
    <FormDialog
      title={what === 'balance' ? 'Adjust treasury' : 'Adjust inventory'}
      submitLabel="Apply"
      busy={busy}
      error={error}
      disabled={!key.trim() || !Number.isInteger(n) || n === 0}
      onSubmit={submit}
      onClose={onClose}
    >
      <div className="field">
        <label className="label" htmlFor="ad-k">{what === 'balance' ? 'Currency' : 'Item key'}</label>
        <input id="ad-k" className="input mono" value={key} onChange={(e) => setKey(e.target.value)} placeholder={what === 'balance' ? 'coins' : 'dragon-sword'} autoFocus />
      </div>
      <div className="field">
        <label className="label" htmlFor="ad-d">Change</label>
        <input id="ad-d" className="input input-num" type="number" step={1} value={delta} onChange={(e) => setDelta(e.target.value)} placeholder="500 or -200" />
        <span className="hint">Positive adds, negative removes. It never goes below zero.</span>
      </div>
    </FormDialog>
  );
}
