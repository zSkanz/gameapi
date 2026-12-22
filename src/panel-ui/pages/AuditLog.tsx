import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type AuditEntry, type AuditQuery, type Paged } from '../api';
import { SortTh, useSort } from '../sort';
import { useAsync } from '../useAsync';
import { useDebounced } from '../useDebounced';
import { EmptyState, ErrorState, LoadingState, PageHeader, Pager, SearchInput, TimeCell, relTime, TableWrap } from '../ui';

const LIMIT = 50;

function tone(action: string): string {
  if (/delete|remove|revoke|disband|disable/.test(action)) return 'dot-danger';
  if (/create|add|grant/.test(action)) return 'dot-ok';
  if (/update|set|change|role/.test(action)) return 'dot-warn';
  return '';
}

function who(e: AuditEntry): string {
  return e.actor.label ?? e.actor.id;
}

/** Short feed, for the overview and project pages. */
export function AuditList({ items, compact }: { items: AuditEntry[]; compact?: boolean }) {
  return (
    <div className="list">
      {items.map((e) => (
        <div key={e.id} className="list-item" style={compact ? { padding: 'var(--sp-2) var(--sp-5)' } : undefined}>
          <span className={`dot ${tone(e.action)}`} />
          <div className="list-main">
            <div className="list-title">
              <span className="audit-action">{e.action}</span>
              {e.target?.id ? <span style={{ color: 'var(--fg-muted)' }}> · {e.target.id}</span> : null}
            </div>
            <div className="list-meta">
              {who(e)}
              {e.projectId ? ` in ${e.projectId}` : ''} · {relTime(e.at)}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

/** The full table with filter and paging. Used by the global page and the project tab. */
export function AuditTable({
  load,
  showProject,
}: {
  load: (q: AuditQuery, signal: AbortSignal) => Promise<Paged<AuditEntry>>;
  showProject?: boolean;
}) {
  const [action, setAction] = useState('');
  const [offset, setOffset] = useState(0);
  const [sort, onSort] = useSort<'when' | 'action' | 'who' | 'project' | 'target' | 'details'>('when', 'desc', () => setOffset(0));
  const filter = useDebounced(action.trim(), 300);
  const audit = useAsync(
    (signal) => load({ limit: LIMIT, offset, ...sort, ...(filter ? { action: filter } : {}) }, signal),
    [filter, offset, sort.sort, sort.order],
  );

  return (
    <div className="stack">
      <div className="row row-wrap">
        <SearchInput value={action} onChange={(v) => { setAction(v); setOffset(0); }} placeholder="Filter by action, e.g. member.add" />
      </div>
      <div className={audit.loading && audit.data ? 'card is-busy' : 'card'}>
        {audit.loading && !audit.data ? (
          <LoadingState label="Loading activity…" />
        ) : audit.error ? (
          <ErrorState error={audit.error} retry={audit.reload} />
        ) : !audit.data || audit.data.items.length === 0 ? (
          <EmptyState title={filter ? 'No entries for that action' : 'No activity yet'} msg="Changes to projects, people, roles and keys are recorded here." />
        ) : (
          <>
            <TableWrap>
              <table className="table">
                <thead>
                  <tr>
                    <SortTh label="When" k="when" state={sort} onSort={onSort} />
                    <SortTh label="Action" k="action" text state={sort} onSort={onSort} />
                    <SortTh label="Who" k="who" text state={sort} onSort={onSort} />
                    {showProject ? <SortTh label="Project" k="project" text state={sort} onSort={onSort} /> : null}
                    <SortTh label="Target" k="target" text state={sort} onSort={onSort} />
                    <SortTh label="Details" k="details" text state={sort} onSort={onSort} />
                  </tr>
                </thead>
                <tbody>
                  {audit.data.items.map((e) => (
                    <tr key={e.id}>
                      <td>
                        <TimeCell iso={e.at} />
                      </td>
                      <td>
                        <span className="row">
                          <span className={`dot ${tone(e.action)}`} />
                          <span className="audit-action">{e.action}</span>
                        </span>
                      </td>
                      <td>
                        <div className="cell-strong">{who(e)}</div>
                        <div className="list-meta">{e.actor.kind}</div>
                      </td>
                      {showProject ? (
                        <td>
                          {e.projectId ? <Link to={`/projects/${encodeURIComponent(e.projectId)}`}>{e.projectId}</Link> : <span className="list-meta">global</span>}
                        </td>
                      ) : null}
                      <td className="mono">{e.target ? `${e.target.type}${e.target.id ? `: ${e.target.id}` : ''}` : '—'}</td>
                      <td>
                        <div className="details-json" title={e.details ? JSON.stringify(e.details, null, 2) : ''}>
                          {e.details && Object.keys(e.details).length > 0 ? JSON.stringify(e.details) : '—'}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
            <Pager total={audit.data.total} limit={LIMIT} offset={offset} onOffset={setOffset} />
          </>
        )}
      </div>
    </div>
  );
}

export function AuditLog() {
  return (
    <div className="page">
      <PageHeader title="Audit log" sub="Who changed what, across every project. Entries cannot be edited or removed." />
      <AuditTable load={(q, signal) => api.globalAudit(q, signal)} showProject />
    </div>
  );
}
