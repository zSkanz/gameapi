import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Boxes, KeyRound, Plus, Users } from 'lucide-react';
import { api } from '../api';
import { useAsync } from '../useAsync';
import { EmptyState, ErrorState, FormDialog, LoadingState, PageHeader, SearchInput, num, relTime, useSubmit, useToast } from '../ui';

export function Projects() {
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState('');
  const projects = useAsync((signal) => api.listProjects(signal), []);
  const creating = params.get('new') === '1';
  const setCreating = (on: boolean) => setParams(on ? { new: '1' } : {}, { replace: true });

  const items = (projects.data?.items ?? []).filter(
    (p) => !q || p.name.toLowerCase().includes(q.toLowerCase()) || p.projectId.includes(q.toLowerCase()),
  );

  return (
    <div className="page">
      <PageHeader
        title="Projects"
        sub="A project groups games with the people who work on them. Each person has one role per project."
        actions={
          <>
            <SearchInput value={q} onChange={setQ} placeholder="Search projects…" />
            {projects.data?.canCreateProject ? (
              <button className="btn btn-primary" onClick={() => setCreating(true)}>
                <Plus size={14} />
                New project
              </button>
            ) : null}
          </>
        }
      />

      {projects.loading ? (
        <div className="card">
          <LoadingState label="Loading projects…" />
        </div>
      ) : projects.error ? (
        <div className="card">
          <ErrorState error={projects.error} retry={projects.reload} />
        </div>
      ) : items.length === 0 ? (
        <div className="card">
          <EmptyState
            title={q ? 'No project matches' : 'No projects yet'}
            msg={q ? 'Try another name.' : 'Ask an administrator to add you to a project, or create one.'}
          />
        </div>
      ) : (
        <div className="cards">
          {items.map((p) => (
            <Link key={p.projectId} to={`/projects/${encodeURIComponent(p.projectId)}`} className="tile">
              <div className="tile-head">
                <span className="tile-icon">{p.name.charAt(0)}</span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="tile-title">{p.name}</div>
                  <div className="tile-sub mono">{p.projectId}</div>
                </div>
                <span className={`badge ${p.status === 'active' ? 'badge-ok' : 'badge-warn'}`}>{p.status}</span>
              </div>
              <div className="tile-stats">
                <div className="tile-stat">
                  <b>{num(p.counts.games)}</b>
                  <span>
                    <Boxes size={10} /> Games
                  </span>
                </div>
                <div className="tile-stat">
                  <b>{num(p.counts.members)}</b>
                  <span>
                    <Users size={10} /> People
                  </span>
                </div>
                <div className="tile-stat">
                  <b>{num(p.counts.apiKeys)}</b>
                  <span>
                    <KeyRound size={10} /> Keys
                  </span>
                </div>
              </div>
              <div className="tile-sub">Created {relTime(p.createdAt)}</div>
            </Link>
          ))}
        </div>
      )}

      {creating ? <CreateProjectDialog onClose={() => setCreating(false)} /> : null}
    </div>
  );
}

function CreateProjectDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [touched, setTouched] = useState(false);
  const slug = (v: string) => v.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  const id = touched ? projectId : slug(name);

  const { busy, error, submit } = useSubmit(async () => {
    const p = await api.createProject({ projectId: id, name: name.trim() });
    toast.success(`Created ${p.name}. You are its owner.`);
    navigate(`/projects/${encodeURIComponent(p.projectId)}`);
  });

  return (
    <FormDialog title="New project" submitLabel="Create project" busy={busy} error={error} disabled={!name.trim() || !id} onSubmit={submit} onClose={onClose}>
      <div className="field">
        <label className="label" htmlFor="pn">
          Name
        </label>
        <input id="pn" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Sword Simulator" autoFocus required />
      </div>
      <div className="field">
        <label className="label" htmlFor="pid">
          Project id
        </label>
        <input
          id="pid"
          className="input mono"
          value={id}
          onChange={(e) => {
            setTouched(true);
            setProjectId(e.target.value);
          }}
          placeholder="sword-sim"
          spellCheck={false}
          autoComplete="off"
        />
        <span className="hint">Lowercase letters, digits, - and _. It cannot be changed later.</span>
      </div>
    </FormDialog>
  );
}
