import type { FastifyInstance } from 'fastify';
import { z, type ZodType } from 'zod';
import { ok } from '../http/envelope';
import type { CollectedRoute, RouteDoc, EndpointDoc } from './types';
import { renderDocsHtml } from './render';
import { clientRbxmx, packageSource, PACKAGE_FILES, type PackageFile } from './client-package';
import { Errors } from '../errors/app-error';

/** Request-side JSON Schema of a Zod schema (Zod 4 native). */
function jsonSchema(schema: ZodType): unknown {
  const s = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete s.$schema;
  return s;
}

/** Build a minimal valid example body from a JSON Schema (fallback when a route gives no example). */
function sampleFromJsonSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return undefined;
  const s = schema as Record<string, unknown>;
  if (s.type === 'object' && s.properties && typeof s.properties === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s.properties as Record<string, unknown>)) out[k] = sampleFromJsonSchema(v);
    return out;
  }
  if (s.type === 'integer' || s.type === 'number') {
    const min = typeof s.minimum === 'number' ? s.minimum : 0;
    const max = typeof s.maximum === 'number' ? s.maximum : Number.MAX_SAFE_INTEGER;
    return Math.min(Math.max(1, min), max);
  }
  if (s.type === 'string') return Array.isArray(s.enum) ? s.enum[0] : 'string';
  if (s.type === 'boolean') return true;
  if (s.type === 'array') return [sampleFromJsonSchema(s.items)];
  return null;
}

/** Serialize a value as a Luau table literal. */
function luauLiteral(v: unknown, indent = 1): string {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `{ ${v.map((x) => luauLiteral(x, indent)).join(', ')} }`;
  if (typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    return `{ ${entries.map(([k, val]) => `${/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : `[${JSON.stringify(k)}]`} = ${luauLiteral(val, indent)}`).join(', ')} }`;
  }
  return 'nil';
}

const EXAMPLE_PARAMS: Record<string, string> = {
  gameId: 'sword-sim',
  stockKey: 'excalibur',
  serialKey: 'excalibur-edition',
  projectId: 'studio-x',
  userId: '7d0c5c1e-1f7a-4a39-9a64-2f5b8f0c9e11',
  roleId: 'project:developer',
  keyId: 'gk_1a2b3c4d5e6f',
};
const fillPath = (path: string): string => path.replace(/:([A-Za-z]+)/g, (_m, name: string) => EXAMPLE_PARAMS[name] ?? `<${name}>`);

/**
 * Raw Roblox HttpService call in current Luau: `const` bindings, string interpolation, the
 * API key from the Secrets Store (never hard-coded), and a typed decode of the envelope.
 */
function generateLuau(method: string, path: string, requestExample: unknown, idempotency: boolean): string {
  const lines = [
    '--!strict',
    'const HttpService = game:GetService("HttpService")',
    '',
    'const BASE_URL = "https://api.yourgame.com"',
    '-- Secrets Store (Game Settings > Security). Allowed domain: api.yourgame.com',
    'const API_KEY = HttpService:GetSecret("gameapi_key")',
    '',
  ];
  if (idempotency) lines.push('-- Generate ONCE per logical action and reuse it on every retry.', 'const idempotencyKey = HttpService:GenerateGUID(false)', '');
  lines.push('const response = HttpService:RequestAsync({', `\tUrl = \`{BASE_URL}${fillPath(path)}\`,`, `\tMethod = "${method}",`, '\tHeaders = {', '\t\t["X-Api-Key"] = API_KEY,');
  if (requestExample !== undefined) lines.push('\t\t["Content-Type"] = "application/json",');
  if (idempotency) lines.push('\t\t["Idempotency-Key"] = idempotencyKey,');
  lines.push('\t},');
  if (requestExample !== undefined) lines.push(`\tBody = HttpService:JSONEncode(${luauLiteral(requestExample)}),`);
  lines.push(
    '})',
    '',
    'const envelope = HttpService:JSONDecode(response.Body)',
    'if envelope.ok then',
    '\tprint(envelope.data)',
    'else',
    '\twarn(`GameApi {envelope.error.code}: {envelope.error.message}`)',
    'end',
  );
  return lines.join('\n');
}

function generateCurl(method: string, path: string, auth: boolean, requestExample: unknown, idempotency: boolean): string {
  const parts = [`curl -X ${method} "https://api.yourgame.com${fillPath(path)}"`];
  if (auth) parts.push(`  -H "X-Api-Key: $GAMEAPI_KEY"`);
  if (idempotency) parts.push(`  -H "Idempotency-Key: $(uuidgen)"`);
  if (requestExample !== undefined) {
    parts.push(`  -H "Content-Type: application/json"`);
    parts.push(`  -d '${JSON.stringify(requestExample)}'`);
  }
  return parts.join(' \\\n');
}

/** Display order of the groups in the docs (unknown groups go after, alphabetically). */
const GROUP_ORDER = ['Status', 'Stock', 'Serial', 'Groups', 'RAP', 'Config', 'Funnel', 'Events', 'Roblox', 'Auth', 'Projects', 'Games', 'Members', 'Roles', 'API keys', 'Users', 'Audit', 'System'];

/**
 * Self-documenting API. An onRoute hook captures every route as it registers, so any new
 * module/route appears automatically. Serves a human page at /docs and JSON at /docs.json.
 * Register this BEFORE other route-owning plugins/modules so it captures them all.
 */
export async function docsPlugin(app: FastifyInstance): Promise<void> {
  const routes: CollectedRoute[] = [];

  app.addHook('onRoute', (r) => {
    // Read the config lazily: this root hook runs BEFORE a child scope's onRoute hooks, and the
    // panel's sessionOnly hook (which marks game modules re-mounted under /v1/panel) runs later.
    type Cfg = { public?: boolean; session?: boolean | 'anon'; docs?: RouteDoc } | undefined;
    const cfg = () => r.config as Cfg;
    const methods = Array.isArray(r.method) ? r.method : [r.method];
    for (const m of methods) {
      routes.push({
        method: String(m),
        url: r.url,
        get public() {
          return cfg()?.public ?? false;
        },
        get session() {
          return cfg()?.session !== undefined;
        },
        get doc() {
          return cfg()?.docs;
        },
      });
    }
  });

  let built: EndpointDoc[] | null = null;
  let html: string | null = null;
  const build = (): EndpointDoc[] => {
    if (built) return built; // routes are fixed after boot
    const rank = (g: string) => {
      const i = GROUP_ORDER.indexOf(g);
      return i === -1 ? GROUP_ORDER.length : i;
    };
    built = routes
      // The panel's API (cookie-authenticated) never goes in the public catalog; keyed on the flag, not the URL.
      .filter((r) => !r.session)
      .filter((r) => !r.url.startsWith('/docs') && !r.url.startsWith('/panel') && r.method !== 'HEAD' && !(r.url.endsWith('/') && r.url.length > 1 && routes.some((o) => o.url === r.url.slice(0, -1) && o.method === r.method)))
      .map((r): EndpointDoc => {
        const path = r.url.length > 1 ? r.url.replace(/\/$/, '') : r.url;
        const body = r.doc?.body ? jsonSchema(r.doc.body) : undefined;
        const group = r.doc?.group ?? (r.public ? 'System' : 'Other');
        const requestExample = r.doc?.requestExample ?? (body ? sampleFromJsonSchema(body) : undefined);
        const idempotency = r.doc?.idempotency ?? false;
        const isGameRoute = path.startsWith('/v1/games/:gameId/');
        return {
          id: `${r.method}-${path}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
          method: r.method,
          path,
          group,
          summary: r.doc?.summary ?? '',
          auth: !r.public,
          idempotency,
          params: r.doc?.params,
          body,
          requestExample,
          roblox: isGameRoute ? generateLuau(r.method, path + (r.doc?.exampleQuery ?? ''), requestExample, idempotency) : undefined,
          curl: generateCurl(r.method, path + (r.doc?.exampleQuery ?? ''), !r.public, requestExample, idempotency),
          responseExample: r.doc?.responseExample,
        };
      })
      .sort((a, b) => rank(a.group) - rank(b.group) || a.group.localeCompare(b.group) || a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
    return built;
  };

  app.get('/docs.json', { config: { public: true } }, async (req) =>
    ok({ service: 'GameApi', generatedAt: new Date().toISOString(), endpoints: build() }, req.id),
  );

  // The Roblox package, so anyone reading the docs can drop the client straight into Studio.
  const download = (file: PackageFile, name: string, type: string, body: (src: string) => string) =>
    app.get(`/docs/client/${name}`, { config: { public: true } }, async (req, reply) => {
      const src = packageSource(file);
      if (!src) throw Errors.notFound('The Roblox package is not bundled with this build.');
      reply.header('content-type', type);
      reply.header('content-disposition', `attachment; filename="${name}"`);
      reply.header('cache-control', 'public, max-age=300');
      return body(src);
    });
  for (const file of PACKAGE_FILES) {
    download(file, `${file}.rbxmx`, 'application/xml; charset=utf-8', (s) => clientRbxmx(s, file));
    download(file, `${file}.lua`, 'text/plain; charset=utf-8', (s) => s);
  }

  app.get('/docs', { config: { public: true } }, async (_req, reply) => {
    html ??= renderDocsHtml(build());
    reply.header('content-type', 'text/html; charset=utf-8');
    reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    return html;
  });
}
