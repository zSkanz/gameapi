import { Fragment, useEffect, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Pause, Play, Plus, Save, Trash2, FlaskConical, RefreshCw } from 'lucide-react';
import { errorMessage, scriptsApi, type Script, type ScriptLog, type ScriptTestResult } from '../api';
import { SortTh, at, useSort, useSortedRows } from '../sort';
import { useAsync } from '../useAsync';
import { JsonEditor } from '../json';
import { tokenizeJs } from '../js';
import {
  Alert, CollapsibleCard, ConfirmModal, CopyButton, EmptyState, ErrorState, FormDialog, IconBtn, LoadingState, TimeCell, num, relTime, useSubmit, useToast,
  TableWrap,
} from '../ui';
import type { GameContext } from './GameDetail';

const TEMPLATE = `// Called by your Discord bot:
//   POST /v1/games/<game>/scripts/<this script>/run/discord
//   { "url": "https://cdn.discordapp.com/...", "discordUserId": "123" }
route('POST', '/discord', async (req) => {
  const { url, discordUserId } = req.body || {};
  if (!url || !discordUserId) throw fail(400, 'MISSING_FIELDS', 'Send url and discordUserId.');

  // Any endpoint of this game's API, as whoever called the script.
  const image = await api.post('/images', { url, uploaderId: 'discord:' + discordUserId });

  // Storage shared by the game's scripts.
  const uploads = await kv.incr('uploads:' + discordUserId);
  console.log('image', image.code, 'for', discordUserId, '#' + uploads);

  return { code: image.code, status: image.status, uploads };
});
`;

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/** Custom endpoints per game, written here and run in a sandbox with time and memory limits. */
export function ScriptsTab() {
  const { gameId, can } = useOutletContext<GameContext>();
  const scripts = useAsync((signal) => scriptsApi.list(gameId, signal), [gameId]);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [draftNew, setDraftNew] = useState<{ scriptId: string; name: string } | null>(null);

  useEffect(() => {
    if (!selected && !draftNew && scripts.data && scripts.data.length > 0) setSelected(scripts.data[0]!.scriptId);
  }, [scripts.data, selected, draftNew]);

  const current = draftNew ? draftNew.scriptId : selected;

  return (
    <div className="stack">
      <div className="scripts-layout">
        <div className="card scripts-list">
          <div className="scripts-list-head">
            <b>Scripts</b>
            {can.scriptsWrite ? (
              <button className="btn btn-sm btn-primary" onClick={() => setCreating(true)}>
                <Plus size={13} />
                New
              </button>
            ) : null}
          </div>
          {scripts.loading ? (
            <LoadingState />
          ) : scripts.error ? (
            <ErrorState error={scripts.error} retry={scripts.reload} />
          ) : (
            <div>
              {draftNew ? (
                <button type="button" className="script-item" aria-current="true">
                  <span className="mono cell-strong">{draftNew.scriptId}</span>
                  <span className="badge badge-warn">Not saved</span>
                </button>
              ) : null}
              {(scripts.data ?? []).map((s) => (
                <button
                  key={s.scriptId}
                  type="button"
                  className="script-item"
                  aria-current={current === s.scriptId}
                  onClick={() => {
                    setDraftNew(null);
                    setSelected(s.scriptId);
                  }}
                >
                  <span className="script-item-top">
                    <span className="mono cell-strong">{s.scriptId}</span>
                    <span className={s.enabled ? 'badge badge-ok' : 'badge badge-muted'}>{s.enabled ? 'On' : 'Off'}</span>
                  </span>
                  <span className="script-item-sub">
                    {s.name} · {num(s.runs)} runs{s.errors ? ` · ${num(s.errors)} errors` : ''}
                  </span>
                </button>
              ))}
              {!draftNew && (scripts.data ?? []).length === 0 ? (
                <p className="hint" style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
                  No scripts yet. A script adds your own endpoints to this game, like turning a Discord image into a code.
                </p>
              ) : null}
            </div>
          )}
        </div>

        <div className="scripts-main">
          {current ? (
            <ScriptEditor
              key={current + (draftNew ? ':new' : '')}
              gameId={gameId}
              scriptId={current}
              isNew={!!draftNew}
              initialName={draftNew?.name}
              canWrite={can.scriptsWrite}
              onSaved={(id) => {
                setDraftNew(null);
                setSelected(id);
                scripts.reload();
              }}
              onDeleted={() => {
                setSelected(null);
                scripts.reload();
              }}
              onChanged={scripts.reload}
            />
          ) : (
            <div className="card">
              <EmptyState
                title="Add logic to your game without a deploy"
                msg="Scripts are small JavaScript programs that answer on their own URLs. They can call this game's API, keep data in storage and reach public https services. Each run is isolated, with time and memory limits."
                action={
                  can.scriptsWrite ? (
                    <button className="btn btn-primary" onClick={() => setCreating(true)}>
                      <Plus size={14} />
                      New script
                    </button>
                  ) : undefined
                }
              />
            </div>
          )}
          <Reference gameId={gameId} />
        </div>
      </div>

      {creating ? (
        <NewScriptDialog
          taken={(scripts.data ?? []).map((s) => s.scriptId)}
          onClose={() => setCreating(false)}
          onDone={(scriptId, name) => {
            setCreating(false);
            setDraftNew({ scriptId, name });
          }}
        />
      ) : null}
    </div>
  );
}

function NewScriptDialog({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: (scriptId: string, name: string) => void }) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const clash = taken.includes(id) || id === 'kv';
  const { busy, error, submit } = useSubmit(async () => onDone(id, name.trim()));
  return (
    <FormDialog title="New script" submitLabel="Create" busy={busy} error={error} disabled={!ID_RE.test(id) || clash || !name.trim()} onSubmit={submit} onClose={onClose}>
      <div className="field">
        <label className="label" htmlFor="ns-n">Name</label>
        <input
          id="ns-n"
          className="input"
          value={name}
          maxLength={80}
          autoFocus
          onChange={(e) => {
            const v = e.target.value;
            if (!id || id === slug(name)) setId(slug(v));
            setName(v);
          }}
          placeholder="Image codes from Discord"
        />
      </div>
      <div className="field">
        <label className="label" htmlFor="ns-i">Id (part of the URL)</label>
        <input id="ns-i" className="input mono" value={id} maxLength={48} onChange={(e) => setId(e.target.value.toLowerCase())} placeholder="image-codes" />
        <span className="hint" style={clash ? { color: 'var(--danger)' } : undefined}>
          {clash ? 'That id is taken.' : 'Lower-case letters, digits, - and _. It cannot be changed later.'}
        </span>
      </div>
    </FormDialog>
  );
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);

function ScriptEditor({
  gameId, scriptId, isNew, initialName, canWrite, onSaved, onDeleted, onChanged,
}: {
  gameId: string;
  scriptId: string;
  isNew: boolean;
  initialName?: string;
  canWrite: boolean;
  onSaved: (scriptId: string) => void;
  onDeleted: () => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const loaded = useAsync<Script | null>((signal) => (isNew ? Promise.resolve(null) : scriptsApi.get(gameId, scriptId, signal)), [gameId, scriptId, isNew]);
  const [name, setName] = useState(initialName ?? '');
  const [source, setSource] = useState(isNew ? TEMPLATE : '');
  const [timeoutMs, setTimeoutMs] = useState('3000');
  const [memoryMb, setMemoryMb] = useState('32');
  const [saved, setSaved] = useState<Script | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (loaded.data) {
      setSaved(loaded.data);
      setName(loaded.data.name);
      setSource(loaded.data.source);
      setTimeoutMs(String(loaded.data.timeoutMs));
      setMemoryMb(String(loaded.data.memoryMb));
    }
  }, [loaded.data]);

  const dirty = isNew || (saved !== null && (saved.source !== source || saved.name !== name || String(saved.timeoutMs) !== timeoutMs || String(saved.memoryMb) !== memoryMb));
  const t = Number(timeoutMs);
  const m = Number(memoryMb);
  const limitsOk = Number.isInteger(t) && t >= 50 && t <= 15000 && Number.isInteger(m) && m >= 4 && m <= 128;

  const save = async () => {
    setBusy(true);
    setSaveError(null);
    try {
      const r = await scriptsApi.put(gameId, scriptId, {
        name: name.trim(), source, timeoutMs: t, memoryMb: m, ...(saved ? { expectedVersion: saved.version } : {}),
      });
      setSaved(r);
      toast.success(r.created ? `Script ${scriptId} created.` : `Saved version ${r.version}.`);
      onSaved(scriptId);
    } catch (err) {
      setSaveError(err);
    } finally {
      setBusy(false);
    }
  };
  const toggle = async () => {
    if (!saved) return;
    setBusy(true);
    try {
      const r = await scriptsApi.patch(gameId, scriptId, { enabled: !saved.enabled });
      setSaved({ ...saved, ...r });
      toast.success(r.enabled ? 'Script turned on.' : 'Script turned off. Its routes answer SCRIPT_DISABLED.');
      onChanged();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await scriptsApi.remove(gameId, scriptId);
      toast.success(`Script ${scriptId} deleted.`);
      onDeleted();
    } catch (err) {
      toast.error(err);
      setBusy(false);
    }
  };

  if (loaded.loading) return <div className="card"><LoadingState label="Loading script…" /></div>;
  if (loaded.error) return <div className="card"><ErrorState error={loaded.error} retry={loaded.reload} /></div>;

  const base = `${location.origin}/v1/games/${encodeURIComponent(gameId)}/scripts/${scriptId}/run`;

  return (
    <>
      <div className="card">
        <div className="card-body stack">
          <div className="row row-wrap" style={{ alignItems: 'flex-end' }}>
            <div className="field" style={{ flex: '1 1 240px' }}>
              <label className="label" htmlFor="se-n">Name</label>
              <input id="se-n" className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} disabled={!canWrite} />
            </div>
            <div className="field" style={{ width: 120 }}>
              <label className="label" htmlFor="se-t">Time limit (ms)</label>
              <input id="se-t" className="input input-num" type="number" min={50} max={15000} value={timeoutMs} onChange={(e) => setTimeoutMs(e.target.value)} disabled={!canWrite} />
            </div>
            <div className="field" style={{ width: 120 }}>
              <label className="label" htmlFor="se-m">Memory (MB)</label>
              <input id="se-m" className="input input-num" type="number" min={4} max={128} value={memoryMb} onChange={(e) => setMemoryMb(e.target.value)} disabled={!canWrite} />
            </div>
          </div>

          {saved ? (
            <div className="row row-wrap script-stats">
              <span className={saved.enabled ? 'badge badge-ok' : 'badge badge-muted'}>{saved.enabled ? 'On' : 'Off'}</span>
              <span>v{saved.version}</span>
              <span>{num(saved.runs)} runs</span>
              <span>{num(saved.errors)} errors</span>
              {saved.avgMs !== null ? <span>~{num(saved.avgMs)} ms per run</span> : null}
              {saved.lastRunAt ? <span>last run {relTime(saved.lastRunAt)}</span> : null}
            </div>
          ) : null}
          {saved?.lastError ? (
            <Alert kind="warn">
              Last error {relTime(saved.lastErrorAt)}: <span className="mono">{saved.lastError}</span>
            </Alert>
          ) : null}

          <JsonEditor value={source} onChange={setSource} tokenize={tokenizeJs} rows={22} minHeight="22rem" disabled={!canWrite} />
          {saveError ? <Alert>{errorMessage(saveError)}</Alert> : null}

          {canWrite ? (
            <div className="row row-wrap">
              <button className="btn btn-primary" onClick={save} disabled={busy || !dirty || !name.trim() || !limitsOk}>
                <Save size={14} />
                {isNew ? 'Create script' : 'Save'}
              </button>
              {saved ? (
                <button className="btn" onClick={toggle} disabled={busy}>
                  {saved.enabled ? <Pause size={14} /> : <Play size={14} />}
                  {saved.enabled ? 'Turn off' : 'Turn on'}
                </button>
              ) : null}
              <div className="spacer" />
              {dirty && !isNew ? <span className="hint">Unsaved changes. Tests run this draft.</span> : null}
              {saved ? (
                <button className="btn btn-ghost-danger" onClick={() => setDeleting(true)} disabled={busy}>
                  <Trash2 size={14} />
                  Delete
                </button>
              ) : null}
            </div>
          ) : null}

          {saved && saved.routes.length > 0 ? (
            <div className="script-routes">
              {saved.routes.map((r) => {
                const url = `${base}${r.path}`;
                return (
                  <div key={`${r.method} ${r.path}`} className="script-route">
                    <span className="chip chip-accent mono">{r.method}</span>
                    <span className="mono script-route-url">{url}</span>
                    <CopyButton value={url} />
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>

      {canWrite ? <TestPanel gameId={gameId} scriptId={scriptId} source={source} limits={limitsOk ? { timeoutMs: t, memoryMb: m } : undefined} routes={saved?.routes} /> : null}
      {saved ? <RecentRuns gameId={gameId} scriptId={scriptId} /> : null}
      <Storage gameId={gameId} canWrite={canWrite} />

      {deleting ? (
        <ConfirmModal title={`Delete script ${scriptId}?`} busy={busy} onConfirm={remove} onClose={() => setDeleting(false)}>
          Its routes stop answering at once. The game&apos;s storage (kv) is kept.
        </ConfirmModal>
      ) : null}
    </>
  );
}

function Logs({ logs }: { logs: ScriptLog[] }) {
  if (logs.length === 0) return <p className="hint">No console output.</p>;
  return (
    <pre className="script-logs">
      {logs.map((l, i) => (
        <div key={i} className={`script-log script-log-${l.level}`}>
          <span className="script-log-ms">{String(l.ms).padStart(4, ' ')}ms</span> {l.msg}
        </div>
      ))}
    </pre>
  );
}

function TestPanel({
  gameId, scriptId, source, limits, routes,
}: {
  gameId: string;
  scriptId: string;
  source: string;
  limits?: { timeoutMs: number; memoryMb: number };
  routes?: { method: string; path: string }[];
}) {
  const first = routes?.[0];
  const [method, setMethod] = useState(first && first.method !== '*' ? first.method : 'POST');
  const [path, setPath] = useState(first?.path ?? '/discord');
  const [body, setBody] = useState('{\n  "url": "https://cdn.discordapp.com/attachments/…",\n  "discordUserId": "123"\n}');
  const [result, setResult] = useState<ScriptTestResult | null>(null);
  let parsed: unknown;
  let bodyError: string | null = null;
  if (body.trim() && method !== 'GET' && method !== 'DELETE') {
    try {
      parsed = JSON.parse(body);
    } catch (e) {
      bodyError = (e as Error).message;
    }
  }
  const { busy, error, submit } = useSubmit(async () => {
    setResult(await scriptsApi.test(gameId, scriptId, { source, method, path, ...(parsed === undefined ? {} : { body: parsed }), ...(limits ?? {}) }));
  });
  return (
    <CollapsibleCard title="Test" subtitle="Runs the code in the editor (saved or not) as you. What it does is real: kv writes and API calls happen." defaultOpen>
      <div className="stack">
        <div className="row row-wrap">
          <select className="select" style={{ width: 110 }} value={method} onChange={(e) => setMethod(e.target.value)} aria-label="Method">
            {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => <option key={m}>{m}</option>)}
          </select>
          <input className="input mono" style={{ flex: '1 1 200px' }} value={path} onChange={(e) => setPath(e.target.value)} aria-label="Path" placeholder="/discord" />
          <button className="btn btn-primary" onClick={() => void submit()} disabled={busy || !!bodyError || !path.startsWith('/')}>
            <FlaskConical size={14} />
            Run test
          </button>
        </div>
        {method !== 'GET' && method !== 'DELETE' ? (
          <>
            <JsonEditor value={body} onChange={setBody} rows={5} minHeight="6rem" />
            {bodyError ? <span className="hint" style={{ color: 'var(--danger)' }}>{bodyError}</span> : null}
          </>
        ) : null}
        {error ? <Alert>{errorMessage(error)}</Alert> : null}
        {result ? (
          <div className="stack">
            <div className="row">
              <span className={result.ok ? 'badge badge-ok' : 'badge badge-danger'}>{result.ok ? `OK ${result.status}` : `${result.error?.code} ${result.status}`}</span>
              <span className="hint">{result.ms} ms</span>
            </div>
            {result.ok ? (
              <pre className="script-output">{JSON.stringify(result.data, null, 2)}</pre>
            ) : (
              <Alert>{result.error?.message}</Alert>
            )}
            <Logs logs={result.logs} />
          </div>
        ) : null}
      </div>
    </CollapsibleCard>
  );
}

function RecentRuns({ gameId, scriptId }: { gameId: string; scriptId: string }) {
  const runs = useAsync((signal) => scriptsApi.runs(gameId, scriptId, signal), [gameId, scriptId]);
  const [open, setOpen] = useState<number | null>(null);
  const [sort, onSort] = useSort<'when' | 'request' | 'result' | 'time' | 'caller'>('when', 'desc');
  const sortedRuns = useSortedRows(runs.data, sort, {
    when: (r) => at(r.at),
    request: (r) => `${r.path} ${r.method}`,
    result: (r) => (r.ok ? 'OK' : (r.error ?? 'Error')),
    time: (r) => r.ms,
    caller: (r) => r.caller,
  });
  return (
    <CollapsibleCard
      title="Recent runs"
      subtitle="The last 25 calls from game servers, bots and tests of the saved script, with their console output."
      actions={<IconBtn title="Refresh" onClick={runs.reload}><RefreshCw size={14} /></IconBtn>}
    >
      {runs.loading ? (
        <LoadingState />
      ) : runs.error ? (
        <ErrorState error={runs.error} retry={runs.reload} />
      ) : !runs.data || runs.data.length === 0 ? (
        <p className="hint">No runs yet.</p>
      ) : (
        <TableWrap>
          <table className="table">
            <thead>
              <tr>
                <SortTh label="When" k="when" state={sort} onSort={onSort} />
                <SortTh label="Request" k="request" text state={sort} onSort={onSort} />
                <SortTh label="Result" k="result" text state={sort} onSort={onSort} />
                <SortTh label="Time" k="time" num state={sort} onSort={onSort} />
                <SortTh label="Caller" k="caller" text state={sort} onSort={onSort} />
              </tr>
            </thead>
            <tbody>
              {sortedRuns.map((r, i) => (
                <Fragment key={i}>
                  <tr className="row-click" onClick={() => setOpen(open === i ? null : i)}>
                    <td><TimeCell iso={r.at} /></td>
                    <td className="mono">{r.method} {r.path}</td>
                    <td>{r.ok ? <span className="badge badge-ok">OK</span> : <span className="badge badge-danger" title={r.error ?? ''}>{(r.error ?? 'Error').split(':')[0]}</span>}</td>
                    <td className="num">{r.ms} ms</td>
                    <td className="mono">{r.caller}</td>
                  </tr>
                  {open === i ? (
                    <tr>
                      <td colSpan={5}>
                        {r.error ? <Alert>{r.error}</Alert> : null}
                        <Logs logs={r.logs} />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
    </CollapsibleCard>
  );
}

function Storage({ gameId, canWrite }: { gameId: string; canWrite: boolean }) {
  const toast = useToast();
  const [prefix, setPrefix] = useState('');
  const kv = useAsync((signal) => scriptsApi.kv(gameId, prefix, signal), [gameId, prefix]);
  const [kSort, onKSort] = useSort<'key' | 'value' | 'expires' | 'updated'>('key', 'asc');
  const sortedKv = useSortedRows(kv.data, kSort, { key: (e) => e.key, value: (e) => JSON.stringify(e.value), expires: (e) => at(e.expiresAt), updated: (e) => at(e.updatedAt) });
  const del = async (key: string) => {
    try {
      await scriptsApi.kvDelete(gameId, key);
      toast.success(`Deleted ${key}.`);
      kv.reload();
    } catch (err) {
      toast.error(err);
    }
  };
  return (
    <CollapsibleCard title="Storage (kv)" subtitle="Data the game's scripts keep with kv.set / kv.incr. Shared by every script of this game.">
      <div className="stack">
        <input className="input mono" value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="Filter by key prefix, e.g. uploads:" aria-label="Key prefix" />
        {kv.loading ? (
          <LoadingState />
        ) : kv.error ? (
          <ErrorState error={kv.error} retry={kv.reload} />
        ) : !kv.data || kv.data.length === 0 ? (
          <p className="hint">Nothing stored{prefix ? ' under that prefix' : ''}.</p>
        ) : (
          <TableWrap>
            <table className="table">
              <thead>
                <tr>
                  <SortTh label="Key" k="key" text state={kSort} onSort={onKSort} />
                  <SortTh label="Value" k="value" text state={kSort} onSort={onKSort} />
                  <SortTh label="Expires" k="expires" text state={kSort} onSort={onKSort} />
                  <SortTh label="Updated" k="updated" state={kSort} onSort={onKSort} />
                  {canWrite ? <th /> : null}
                </tr>
              </thead>
              <tbody>
                {sortedKv.map((e) => (
                  <tr key={e.key}>
                    <td className="mono cell-key">{e.key}</td>
                    <td className="mono script-kv-value">{JSON.stringify(e.value)}</td>
                    <td>{e.expiresAt ? relTime(e.expiresAt) : 'never'}</td>
                    <td><TimeCell iso={e.updatedAt} /></td>
                    {canWrite ? (
                      <td className="num">
                        <IconBtn title={`Delete ${e.key}`} danger onClick={() => void del(e.key)}><Trash2 size={14} /></IconBtn>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        )}
      </div>
    </CollapsibleCard>
  );
}

function Reference({ gameId }: { gameId: string }) {
  return (
    <CollapsibleCard title="What a script can use" subtitle="Plain JavaScript (ES2023) in a sandbox: no require, no files, no timers.">
      <div className="script-ref">
        <dl className="kv">
          <dt className="mono">route(method, path, handler)</dt>
          <dd>Answer <span className="mono">METHOD /scripts/&lt;id&gt;/run/path</span>. Paths take <span className="mono">:params</span> and a final <span className="mono">*</span>. The handler gets <span className="mono">req</span> with method, path, params, query, body, headers and caller, and returns any JSON.</dd>
          <dt className="mono">throw fail(status, code, message)</dt>
          <dd>Answer with your own error, e.g. <span className="mono">fail(404, 'NO_SUCH_CODE', 'Unknown code')</span>.</dd>
          <dt className="mono">api.get/post/put/patch/delete(path, body)</dt>
          <dd>This game&apos;s API (stock, groups, rap, images…), as whoever called the script, so their key&apos;s permissions apply. Example: <span className="mono">api.get('/groups/leaderboard?by=data.power')</span>.</dd>
          <dt className="mono">kv.get/set/delete/incr/list</dt>
          <dd>Storage shared by the game&apos;s scripts. <span className="mono">kv.set(key, value, {'{'} ttl: 3600 {'}'})</span> expires after an hour. Values up to 64 KB.</dd>
          <dt className="mono">http.fetch(url, {'{'} method, headers, body {'}'})</dt>
          <dd>Public https only, 5 s and 1 MB per response. Returns status, headers, body and json.</dd>
          <dt className="mono">console.log / warn / error</dt>
          <dd>Shows up in Test and Recent runs.</dd>
        </dl>
        <p className="hint">
          Call a script with a key that has <span className="mono">scripts:run</span>: <span className="mono">X-Api-Key</span> header, like any other endpoint. From Roblox:{' '}
          <span className="mono">api:runScript("image-codes", "POST", "/discord", {'{'} … {'}'})</span>. Game <span className="mono">{gameId}</span>.
        </p>
      </div>
    </CollapsibleCard>
  );
}
