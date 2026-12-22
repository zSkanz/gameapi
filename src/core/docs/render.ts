import type { EndpointDoc } from './types';

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

/** Syntax-highlight a JSON value directly from the object (accurate, no parser). */
function highlightJson(value: unknown, indent = 0): string {
  const pad = '  '.repeat(indent);
  const padIn = '  '.repeat(indent + 1);
  if (value === null) return `<span class="t-lit">null</span>`;
  if (typeof value === 'string') return `<span class="t-str">${esc(JSON.stringify(value))}</span>`;
  if (typeof value === 'number') return `<span class="t-num">${esc(String(value))}</span>`;
  if (typeof value === 'boolean') return `<span class="t-lit">${value}</span>`;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[\n${value.map((v) => padIn + highlightJson(v, indent + 1)).join(',\n')}\n${pad}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    const items = entries
      .map(([k, v]) => `${padIn}<span class="t-key">${esc(JSON.stringify(k))}</span>: ${highlightJson(v, indent + 1)}`)
      .join(',\n');
    return `{\n${items}\n${pad}}`;
  }
  return esc(String(value));
}

const LUAU_KEYWORDS = new Set([
  'local', 'const', 'function', 'end', 'if', 'then', 'else', 'elseif', 'for', 'in', 'do', 'while',
  'repeat', 'until', 'return', 'and', 'or', 'not', 'break', 'continue', 'type', 'export', 'typeof',
]);
const LUAU_LITERALS = new Set(['true', 'false', 'nil', 'self']);

/** Small Luau tokenizer -> highlighted HTML (comments, strings, interpolated strings, numbers, keywords). */
function highlightLuau(code: string): string {
  let out = '';
  let i = 0;
  const n = code.length;
  const span = (cls: string, text: string) => (out += `<span class="${cls}">${esc(text)}</span>`);
  while (i < n) {
    const c = code[i]!;
    if (c === '-' && code[i + 1] === '-') {
      let j = i + 2;
      while (j < n && code[j] !== '\n') j++;
      span('t-com', code.slice(i, j));
      i = j;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && code[j] !== c) {
        if (code[j] === '\\') j++;
        j++;
      }
      j = Math.min(j + 1, n);
      span('t-str', code.slice(i, j));
      i = j;
      continue;
    }
    if (c >= '0' && c <= '9') {
      let j = i;
      while (j < n && /[0-9._xXa-fA-F]/.test(code[j]!)) j++;
      span('t-num', code.slice(i, j));
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(code[j]!)) j++;
      const word = code.slice(i, j);
      if (LUAU_KEYWORDS.has(word)) span('t-kw', word);
      else if (LUAU_LITERALS.has(word)) span('t-lit', word);
      else if (code[j] === '(' || code[j] === ':') span('t-fn', word);
      else out += esc(word);
      i = j;
      continue;
    }
    out += esc(c);
    i++;
  }
  return out;
}

/** Shell: highlight strings and flags. */
function highlightShell(code: string): string {
  return esc(code)
    .replace(/(&#39;[^]*?&#39;|&quot;[^]*?&quot;)/g, '<span class="t-str">$1</span>')
    .replace(/(^|\s)(-[A-Za-z]+)/g, '$1<span class="t-kw">$2</span>');
}

/** `/v1/games/:gameId/stock` -> path with highlighted params. */
function pathHtml(path: string): string {
  return esc(path).replace(/:([A-Za-z]+)/g, '<span class="param">:$1</span>');
}

interface Tab {
  key: string;
  label: string;
  html: string;
}

function tabsPanel(e: EndpointDoc): string {
  const tabs: Tab[] = [];
  if (e.requestExample !== undefined) tabs.push({ key: 'req', label: 'Request', html: highlightJson(e.requestExample) });
  if (e.responseExample !== undefined) {
    tabs.push({
      key: 'res',
      label: 'Response',
      html: highlightJson({ ok: true, data: e.responseExample, meta: { requestId: '…', timestamp: '…' } }),
    });
  }
  if (e.roblox) tabs.push({ key: 'luau', label: 'Luau', html: highlightLuau(e.roblox) });
  tabs.push({ key: 'curl', label: 'cURL', html: highlightShell(e.curl) });
  if (e.body) tabs.push({ key: 'schema', label: 'Schema', html: highlightJson(e.body) });

  const buttons = tabs
    .map((t, i) => `<button type="button" class="tab${i === 0 ? ' on' : ''}" data-tab="${t.key}">${esc(t.label)}</button>`)
    .join('');
  const panes = tabs
    .map((t, i) => `<pre class="pane${i === 0 ? ' on' : ''}" data-pane="${t.key}"><code>${t.html}</code></pre>`)
    .join('');
  return `<div class="code-panel"><div class="tabbar">${buttons}<button type="button" class="copy" title="Copy">Copy</button></div>${panes}</div>`;
}

function paramsTable(params: Record<string, string>): string {
  const rows = Object.entries(params)
    .map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td>${esc(v)}</td></tr>`)
    .join('');
  return `<table class="params"><thead><tr><th>Path parameter</th><th>Description</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function endpointCard(e: EndpointDoc): string {
  const badges = [
    e.auth ? '<span class="badge">Auth</span>' : '<span class="badge muted">Public</span>',
    e.idempotency ? '<span class="badge warn">Idempotency-Key</span>' : '',
  ].join('');
  const search = `${e.method} ${e.path} ${e.summary} ${e.group}`.toLowerCase();
  return `
  <article class="ep" id="${esc(e.id)}" data-search="${esc(search)}">
    <header class="ep-head">
      <span class="method m-${esc(e.method.toLowerCase())}">${esc(e.method)}</span>
      <code class="path">${pathHtml(e.path)}</code>
      <a class="anchor" href="#${esc(e.id)}" aria-label="Link to this endpoint">#</a>
      <span class="badges">${badges}</span>
    </header>
    <div class="ep-body">
      <div class="ep-text">
        ${e.summary ? `<p class="summary">${esc(e.summary)}</p>` : ''}
        ${e.params ? paramsTable(e.params) : ''}
      </div>
      ${tabsPanel(e)}
    </div>
  </article>`;
}

/** Short sidebar label: drop the prefix every route of the group shares. */
const navLabel = (path: string): string =>
  path.replace(/^\/v1\/games\/:gameId\//, '').replace(/^\/v1\/projects\/:projectId/, 'project').replace(/^\/v1/, '') || '/';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');

const GROUP_INTRO: Record<string, string> = {
  Stock: 'Limited stock counters. Atomic, never oversell, exactly-once with an Idempotency-Key.',
  Serial: 'Unique sequential numbers (editions, serials), optionally consuming a stock unit per issue.',
  Auth: 'People sign in with e-mail and password and use the returned session token.',
  Projects: 'A project groups games, people and API keys.',
  Games: 'Games belong to a project. Every game endpoint lives under /v1/games/:gameId.',
  Members: 'People in a project, each with one role.',
  Roles: 'System roles plus custom roles per project or global. You can only grant what you hold.',
  'API keys': 'Keys for game servers, scoped to one project and an explicit permission list.',
  Users: 'Platform administration of people (global permissions).',
  Audit: 'Who did what, newest first.',
  Status: 'What works right now, feature by feature, for a game server to read when it starts and every minute.',
  System: 'Health and readiness probes.',
};

export function renderDocsHtml(endpoints: EndpointDoc[]): string {
  const groups = new Map<string, EndpointDoc[]>();
  for (const e of endpoints) groups.set(e.group, [...(groups.get(e.group) ?? []), e]);

  const nav = [...groups.entries()]
    .map(
      ([group, eps]) => `
      <div class="nav-group" data-group="${esc(slug(group))}">
        <a class="nav-title" href="#g-${esc(slug(group))}">${esc(group)}</a>
        ${eps
          .map(
            (e) =>
              `<a class="nav-item" href="#${esc(e.id)}" data-target="${esc(e.id)}"><span class="mini m-${esc(e.method.toLowerCase())}">${esc(e.method === 'DELETE' ? 'DEL' : e.method)}</span><span class="nav-path">${esc(navLabel(e.path))}</span></a>`,
          )
          .join('')}
      </div>`,
    )
    .join('');

  const sections = [...groups.entries()]
    .map(
      ([group, eps]) => `
    <section class="group" id="g-${esc(slug(group))}" data-group="${esc(slug(group))}">
      <h2>${esc(group)}</h2>
      ${GROUP_INTRO[group] ? `<p class="group-intro">${esc(GROUP_INTRO[group])}</p>` : ''}
      ${eps.map(endpointCard).join('')}
    </section>`,
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>GameApi · API reference</title>
<style>
:root{
  --bg:#ffffff; --bg-soft:#f7f7f8; --fg:#18181b; --fg-soft:#3f3f46; --muted:#71717a; --line:#e4e4e7;
  --accent:#4f46e5; --accent-soft:#eef2ff; --code-bg:#0f1117; --code-fg:#e4e4e7; --code-line:#232634;
  --get:#0284c7; --post:#16a34a; --put:#d97706; --patch:#7c3aed; --delete:#dc2626;
  --t-key:#93c5fd; --t-str:#86efac; --t-num:#f9a8d4; --t-lit:#fca5a5; --t-kw:#c4b5fd; --t-com:#71717a; --t-fn:#fcd34d;
  --radius:10px; --mono:ui-monospace,SFMono-Regular,"JetBrains Mono",Menlo,Consolas,monospace;
}
@media (prefers-color-scheme:dark){
  :root{ --bg:#0b0c10; --bg-soft:#121318; --fg:#f4f4f5; --fg-soft:#d4d4d8; --muted:#a1a1aa; --line:#24252d;
         --accent:#818cf8; --accent-soft:#1e1b4b; --code-bg:#07080b; --code-line:#1c1e26; }
}
*{box-sizing:border-box}
html{scroll-behavior:smooth; scroll-padding-top:16px}
body{margin:0; background:var(--bg); color:var(--fg); font:15px/1.6 Inter,ui-sans-serif,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif; -webkit-font-smoothing:antialiased}
a{color:var(--accent); text-decoration:none}
code{font-family:var(--mono); font-size:.9em}
.layout{display:grid; grid-template-columns:280px minmax(0,1fr); min-height:100vh}
/* sidebar */
.side{position:sticky; top:0; height:100vh; overflow-y:auto; border-right:1px solid var(--line); background:var(--bg-soft); padding:20px 14px 40px}
.brand{display:flex; align-items:center; gap:10px; padding:0 8px 16px}
.logo{width:30px; height:30px; border-radius:8px; background:var(--accent); color:#fff; display:grid; place-items:center; font-weight:700; font-size:14px}
.brand b{font-size:15px} .brand span{display:block; color:var(--muted); font-size:12px; line-height:1.2}
.search{width:100%; padding:9px 12px; border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--fg); font:inherit; font-size:13.5px; outline:none; margin-bottom:14px}
.search:focus{border-color:var(--accent); box-shadow:0 0 0 3px var(--accent-soft)}
.nav-group{margin:0 0 14px}
.nav-title{display:block; padding:4px 8px; font-size:11.5px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--muted)}
.nav-item{display:flex; align-items:center; gap:8px; padding:5px 8px; border-radius:6px; color:var(--fg-soft); font-size:13px}
.nav-item:hover{background:var(--line)}
.nav-item.active{background:var(--accent-soft); color:var(--accent)}
.nav-path{font-family:var(--mono); font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis}
.mini{flex:none; width:38px; text-align:center; font:600 10px/18px var(--mono); border-radius:4px; color:#fff}
/* main */
main{padding:40px 48px 80px; max-width:1180px}
.hero h1{margin:0; font-size:30px; letter-spacing:-.02em}
.hero p{margin:6px 0 0; color:var(--muted); max-width:720px}
.cards{display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:12px; margin:26px 0 8px}
.card{border:1px solid var(--line); border-radius:var(--radius); padding:14px 16px; background:var(--bg)}
.card h3{margin:0 0 6px; font-size:13.5px}
.card p{margin:0; color:var(--fg-soft); font-size:13.5px}
.card code{background:var(--bg-soft); border:1px solid var(--line); padding:1px 5px; border-radius:5px}
.group{padding-top:28px}
.group h2{margin:0; font-size:21px; letter-spacing:-.01em}
.group-intro{margin:4px 0 14px; color:var(--muted)}
.ep{border:1px solid var(--line); border-radius:var(--radius); margin:14px 0; background:var(--bg); overflow:hidden}
.ep-head{display:flex; align-items:center; gap:10px; padding:12px 16px; border-bottom:1px solid var(--line); background:var(--bg-soft); flex-wrap:wrap}
.method{font:700 11.5px/1 var(--mono); letter-spacing:.03em; padding:6px 8px; border-radius:6px; color:#fff}
.path{font-family:var(--mono); font-size:14px; word-break:break-all; color:var(--fg)}
.path .param{color:var(--accent)}
.anchor{color:var(--muted); opacity:0; font-weight:600} .ep-head:hover .anchor{opacity:1}
.badges{margin-left:auto; display:flex; gap:6px}
.badge{font-size:11.5px; font-weight:600; padding:3px 8px; border-radius:999px; background:var(--accent-soft); color:var(--accent)}
.badge.muted{background:var(--line); color:var(--muted)} .badge.warn{background:#fef3c7; color:#92400e}
@media (prefers-color-scheme:dark){ .badge.warn{background:#422006; color:#fcd34d} }
.ep-body{display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.25fr); gap:0}
.ep-text{padding:14px 16px}
.summary{margin:0 0 10px; color:var(--fg-soft)}
table.params{width:100%; border-collapse:collapse; font-size:13px}
table.params th{text-align:left; font-weight:600; color:var(--muted); font-size:11.5px; text-transform:uppercase; letter-spacing:.05em; padding:6px 0; border-bottom:1px solid var(--line)}
table.params td{padding:7px 0; border-bottom:1px solid var(--line); vertical-align:top}
table.params td:first-child{width:38%; padding-right:10px}
.code-panel{background:var(--code-bg); color:var(--code-fg); min-width:0; border-left:1px solid var(--line)}
.tabbar{display:flex; gap:2px; padding:6px 8px; border-bottom:1px solid var(--code-line); align-items:center}
.tab,.copy{border:0; background:transparent; color:#a1a1aa; font:500 12.5px/1 inherit; padding:7px 10px; border-radius:6px; cursor:pointer}
.tab:hover,.copy:hover{color:#fff; background:var(--code-line)}
.tab.on{color:#fff; background:var(--code-line)}
.copy{margin-left:auto}
.pane{display:none; margin:0; padding:14px 16px; overflow:auto; max-height:420px; font:12.5px/1.6 var(--mono); tab-size:4}
.pane.on{display:block}
.t-key{color:var(--t-key)} .t-str{color:var(--t-str)} .t-num{color:var(--t-num)} .t-lit{color:var(--t-lit)}
.t-kw{color:var(--t-kw)} .t-com{color:var(--t-com); font-style:italic} .t-fn{color:var(--t-fn)}
.m-get{background:var(--get)} .m-post{background:var(--post)} .m-put{background:var(--put)} .m-patch{background:var(--patch)} .m-delete{background:var(--delete)}
.download{display:flex; gap:18px; align-items:center; flex-wrap:wrap; margin:0 0 22px; padding:18px 20px; border:1px solid var(--line); border-radius:14px; background:linear-gradient(120deg,var(--accent-soft),transparent 70%)}
.download-icon{width:44px; height:44px; border-radius:12px; background:var(--accent); color:#fff; display:grid; place-items:center; font-size:20px; flex:none}
.download-text{flex:1; min-width:260px}
.download-text h3{margin:0 0 4px; font-size:16px}
.download-text p{margin:0; color:var(--muted); font-size:14px}
.download-actions{display:flex; gap:8px; flex-wrap:wrap}
.dl-btn{display:inline-flex; align-items:center; height:36px; padding:0 14px; border-radius:9px; border:1px solid var(--line); font-weight:600; font-size:13.5px; color:inherit; background:var(--bg, transparent)}
.dl-btn:hover{border-color:var(--accent); text-decoration:none}
.dl-primary{background:var(--accent); border-color:var(--accent); color:#fff}
.hidden{display:none !important}
.empty{display:none; color:var(--muted); padding:40px 0}
footer{margin-top:48px; color:var(--muted); font-size:13px}
@media (max-width:1100px){ .ep-body{grid-template-columns:1fr} .code-panel{border-left:0; border-top:1px solid var(--line)} }
@media (max-width:820px){ .layout{grid-template-columns:1fr} .side{position:static; height:auto; border-right:0; border-bottom:1px solid var(--line)} main{padding:28px 18px 60px} }
</style>
</head>
<body>
<div class="layout">
  <aside class="side">
    <div class="brand"><div class="logo">G</div><div><b>GameApi</b><span>API reference · v1</span></div></div>
    <input class="search" id="q" type="search" placeholder="Search endpoints…" autocomplete="off" aria-label="Search endpoints">
    <nav>${nav}</nav>
  </aside>
  <main>
    <div class="hero">
      <h1>API reference</h1>
      <p>HTTP API for Roblox game servers and the people who run them. ${endpoints.length} endpoints, generated from the running code.</p>
    </div>
    <div class="download" id="roblox-package">
      <div class="download-icon" aria-hidden="true">⬇</div>
      <div class="download-text">
        <h3>Roblox package</h3>
        <p>The Luau client for game servers: retries, exactly-once mutations, stock, serials, groups, RAP, image codes, live configs and funnels. Drop the model into <code>ServerScriptService</code>, then <code>require</code> it. To draw image codes, also put <a href="/docs/client/ImageCodeLoader.rbxmx" download>ImageCodeLoader</a> (<a href="/docs/client/ImageCodeLoader.lua" download>.lua</a>) in <code>ReplicatedStorage</code>.</p>
      </div>
      <div class="download-actions">
        <a class="dl-btn dl-primary" href="/docs/client/GameApiClient.rbxmx" download>Download model (.rbxmx)</a>
        <a class="dl-btn" href="/docs/client/GameApiClient.lua" download>Source (.lua)</a>
      </div>
    </div>
    <div class="cards">
      <div class="card"><h3>Authentication</h3><p>Game servers send <code>X-Api-Key</code> (a project key). People send <code>Authorization: Bearer &lt;token&gt;</code> from <code>/v1/auth/login</code>.</p></div>
      <div class="card"><h3>Idempotency</h3><p>Mutations need <code>Idempotency-Key</code>. Generate it once per action and reuse it on retries: the change applies exactly once.</p></div>
      <div class="card"><h3>Responses</h3><p>Always <code>{ ok, data | error, meta }</code>. Errors carry a stable <code>error.code</code>; 429 and 503 send <code>Retry-After</code>.</p></div>
      <div class="card"><h3>Discord bot per game</h3><p>Create an application in the Discord Developer Portal, then link it in the panel (game → Discord bot): Application ID, Public Key and bot token. Paste <code>/v1/discord/interactions/&lt;gameId&gt;</code> as its Interactions Endpoint URL and register the commands. Built-ins: <code>/image</code>, <code>/leaderboard</code>, <code>/rap</code>; custom commands call your game scripts. The bot is public in your server: limit commands to channels or roles and set per-person cooldowns under <em>Who can use it</em>. Image codes expire after 1 hour by default (game → Images → Rules) and a new picture replaces the uploader's previous code.</p></div>
      <div class="card"><h3>Machine readable</h3><p>The same catalog as JSON at <a href="/docs.json">/docs.json</a>.</p></div>
    </div>
    ${sections}
    <p class="empty" id="empty">No endpoint matches your search.</p>
    <footer>GameApi · this page updates itself whenever routes change.</footer>
  </main>
</div>
<script>
(function(){
  var q=document.getElementById('q'), empty=document.getElementById('empty');
  var eps=[].slice.call(document.querySelectorAll('.ep')), items=[].slice.call(document.querySelectorAll('.nav-item'));
  q.addEventListener('input',function(){
    var t=q.value.trim().toLowerCase(), shown=0;
    eps.forEach(function(e){var hit=!t||e.getAttribute('data-search').indexOf(t)>-1; e.classList.toggle('hidden',!hit); if(hit)shown++;});
    items.forEach(function(a){var e=document.getElementById(a.getAttribute('data-target')); a.classList.toggle('hidden',!!e&&e.classList.contains('hidden'));});
    [].forEach.call(document.querySelectorAll('.group,.nav-group'),function(g){
      var sel=g.classList.contains('group')?'.ep:not(.hidden)':'.nav-item:not(.hidden)';
      g.classList.toggle('hidden',!g.querySelector(sel));
    });
    empty.style.display=shown?'none':'block';
  });
  document.addEventListener('click',function(ev){
    var b=ev.target.closest&&ev.target.closest('button'); if(!b)return;
    var panel=b.closest('.code-panel'); if(!panel)return;
    if(b.classList.contains('tab')){
      var k=b.getAttribute('data-tab');
      [].forEach.call(panel.querySelectorAll('.tab'),function(x){x.classList.toggle('on',x===b);});
      [].forEach.call(panel.querySelectorAll('.pane'),function(p){p.classList.toggle('on',p.getAttribute('data-pane')===k);});
    } else if(b.classList.contains('copy')){
      var pane=panel.querySelector('.pane.on'); if(!pane||!navigator.clipboard)return;
      navigator.clipboard.writeText(pane.textContent).then(function(){b.textContent='Copied';setTimeout(function(){b.textContent='Copy';},1200);});
    }
  });
  if('IntersectionObserver' in window){
    var byId={}; items.forEach(function(a){byId[a.getAttribute('data-target')]=a;});
    var io=new IntersectionObserver(function(entries){entries.forEach(function(en){
      if(en.isIntersecting){items.forEach(function(a){a.classList.remove('active');}); var a=byId[en.target.id]; if(a)a.classList.add('active');}
    });},{rootMargin:'0px 0px -75% 0px'});
    eps.forEach(function(e){io.observe(e);});
  }
})();
</script>
</body>
</html>`;
}
