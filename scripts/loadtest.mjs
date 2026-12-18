// Load test against a running API (no external services needed besides the API itself).
//   node scripts/loadtest.mjs [baseUrl] [apiKey] [seconds] [connections]
// Scenarios: hot-key purchases (all servers buying the SAME item), spread purchases over
// 1,000 items, and cached reads. Every purchase uses a fresh Idempotency-Key.
import autocannon from 'autocannon';
import { randomUUID } from 'node:crypto';

const [base = 'http://127.0.0.1:3000', key = process.env.API_KEY, seconds = '10', connections = '100'] = process.argv.slice(2);
if (!key) throw new Error('usage: node scripts/loadtest.mjs <baseUrl> <apiKey> [seconds] [connections]');
const GAME = 'loadtest';
const headers = { 'x-api-key': key, 'content-type': 'application/json' };

async function seed(stockKey, n) {
  const r = await fetch(`${base}/v1/games/${GAME}/stock/${stockKey}/get`, { method: 'POST', headers, body: JSON.stringify({ expectedStock: n }) });
  if (!r.ok) throw new Error(`seed failed: ${r.status} ${await r.text()}`);
}

function run(title, opts) {
  return new Promise((resolve, reject) => {
    const inst = autocannon({ url: base, connections: Number(connections), duration: Number(seconds), headers, ...opts }, (err, res) => {
      if (err) return reject(err);
      const non2xx = res.non2xx + res.errors;
      console.log(
        `${title.padEnd(34)} ${String(Math.round(res.requests.average)).padStart(7)} req/s   p50 ${String(res.latency.p50).padStart(4)} ms   p99 ${String(res.latency.p99).padStart(4)} ms   errors ${non2xx}`,
      );
      resolve(res);
    });
    autocannon.track(inst, { renderProgressBar: false, renderResultsTable: false, renderLatencyTable: false });
  });
}

await seed('hot', 1_000_000_000);
for (let i = 0; i < 1000; i++) await seed(`item-${i}`, 1_000_000_000);

await run('purchase, one hot key', {
  url: `${base}/v1/games/${GAME}/stock/hot/decrease`,
  method: 'POST',
  requests: [{ setupRequest: (req) => ({ ...req, headers: { ...req.headers, 'idempotency-key': randomUUID() }, body: '{"amount":1}' }) }],
});
await run('purchase, 1,000 keys', {
  method: 'POST',
  requests: [
    {
      setupRequest: (req) => ({
        ...req,
        path: `/v1/games/${GAME}/stock/item-${Math.floor(Math.random() * 1000)}/decrease`,
        headers: { ...req.headers, 'idempotency-key': randomUUID() },
        body: '{"amount":1}',
      }),
    },
  ],
});
await run('read, one hot key (cached)', { url: `${base}/v1/games/${GAME}/stock/hot`, method: 'GET', headers: { 'x-api-key': key } });

// ---- groups + RAP ----
const g = await fetch(`${base}/v1/games/${GAME}/groups`, {
  method: 'POST',
  headers: { ...headers, 'idempotency-key': randomUUID() },
  body: JSON.stringify({ kind: 'guild', name: `load-${Date.now()}`, leaderId: `leader-${Date.now()}` }),
}).then((r) => r.json());
const gid = g.data.groupId;
const fresh = (body) => [{ setupRequest: (req) => ({ ...req, headers: { ...req.headers, 'idempotency-key': randomUUID() }, body }) }];

await run('group bank deposit, one group', { url: `${base}/v1/games/${GAME}/groups/${gid}/balances/coins/adjust`, method: 'POST', requests: fresh('{"delta":1}') });
await run('group read (info+roles+balances)', { url: `${base}/v1/games/${GAME}/groups/${gid}`, method: 'GET', headers: { 'x-api-key': key } });
await run('RAP sale, one hot item', { url: `${base}/v1/games/${GAME}/rap/hot-hat/sales`, method: 'POST', requests: fresh('{"price":1000}') });
await run('RAP read, one item', { url: `${base}/v1/games/${GAME}/rap/hot-hat`, method: 'GET', headers: { 'x-api-key': key } });
