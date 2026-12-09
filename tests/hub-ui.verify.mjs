import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const html = readFileSync(new URL('../plugins/workers-hub/sidecars/hub/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'sidecar includes an inline rendering script');
assert.match(html, /<script src="\/preload\.js"><\/script>/);
assert.match(html, /\.quota-chip\.unavailable[^{}]*\{[^}]*color:\s*var\(--dim\)/);

const malicious = '<script>alert("x & y")</script>';
const escaped = '&lt;script&gt;alert(&quot;x &amp; y&quot;)&lt;/script&gt;';
const startedAt = '2026-12-07T01:00:00Z';
const status = {
  updatedAt: '2026-12-07T01:01:05Z',
  conversationId: 'abcdef12-3456',
  coordinator: { id: 'root', name: 'GPT 6', effort: 'High' },
  backends: {
    codex: {
      available: true,
      quota: [{ bucket: '5h', remaining: 83 }, { bucket: 'Week', remaining: 42 }],
      swarm: { id: 'codex-swarm', title: 'Build Hub' },
      runningCount: 1,
      displayedAgents: [{
        id: 'worker', title: `@codex ${malicious}`, model: `gpt-6.2-sol ${malicious}`, profile: 'luna', tier: 'flash',
        status: 'running', startedAt, usage: { totalTokens: 1250 },
        activityText: `Writing ${malicious}`, lastReport: `Earlier report ${malicious}`
      }]
    },
    dsh: {
      available: true,
      balance: { formatted: '¥42.50' },
      summary: { cacheHitRate: 0 },
      swarm: { id: 'dsh-swarm' },
      runningCount: 0,
      displayedAgents: [{
        id: 'worker', title: '@dsh', tier: 'pro', status: 'done',
        startedAt: Date.parse(startedAt), finishedAt: Date.parse(startedAt) + 3000,
        usage: { totalTokens: 0 }, lastReport: 'DSH report'
      }]
    }
  },
  board: [
    { id: 'post', backend: 'dsh', author: `dsh ${malicious}`, time: '01:01', fullTime: '2026-12-07 01:01:00', summary: `Summary ${malicious}`, body: `Full body\n${malicious}` },
    { id: 'post', backend: 'codex', author: 'codex', time: '01:00', fullTime: '2026-12-07 01:00:00', summary: 'Codex summary', body: 'Codex full body' }
  ]
};

const elements = Object.fromEntries(['quota', 'tree', 'board', 'error'].map(id => [id, { innerHTML: '', querySelectorAll: () => [] }]));
const timer = { dataset: { started: String(Date.parse(startedAt)) }, innerHTML: '' };
const intervals = new Map();
const events = new Map();
const requests = [];
const sidecar = {
  conversationId: status.conversationId,
  getWorkspaceUris: async () => ['file:///first workspace'],
  onWorkspaceChange(callback) { this.changeWorkspace = callback; },
  async fetch(url) {
    assert.equal(this, sidecar, 'bridge fetch retains its receiver');
    requests.push(url);
    return { ok: true, json: async () => status };
  }
};
const document = {
  hidden: true,
  getElementById: id => elements[id],
  querySelectorAll: selector => selector === '.timer' ? [timer] : [],
  addEventListener: (event, callback) => events.set(event, callback)
};
const context = createContext({
  window: { sidecar, addEventListener: () => {} }, document, status, URLSearchParams,
  fetch: async url => {
    requests.push(url);
    return { ok: true, json: async () => status };
  },
  location: { search: '?conversationId=url-fallback' }, innerWidth: 320, innerHeight: 700,
  Date: class extends Date { static now() { return Date.parse(status.updatedAt); } },
  setInterval: (callback, delay) => intervals.set(delay, callback)
});
runInContext(script, context);
runInContext('render(status)', context);

const pills = markup => [...markup.matchAll(/<span class="pill\b[^>]*>([^<]*)<\/span>/g)].map(match => match[1]);
assert.deepEqual(pills(elements.tree.innerHTML), [`gpt-6.2-sol ${escaped}`, 'pro']);
for (const [backend, fields, label] of [
  ['codex', { profile: 'luna', tier: 'pro' }, 'luna'],
  ['dsh', { tier: 'flash' }, 'flash'],
  ['codex', {}, 'codex'],
  ['dsh', {}, 'dsh']
]) {
  context.worker = { id: 'fallback', ...fields };
  context.backend = backend;
  assert.deepEqual(pills(runInContext('renderWorker(worker, backend)', context)), [label]);
}

for (const region of ['quota', 'tree', 'board']) {
  for (const backend of ['codex', 'dsh']) {
    assert.match(elements[region].innerHTML, new RegExp(`<span class="badge ${backend}">${backend}</span>`));
  }
  assert.doesNotMatch(elements[region].innerHTML, /<\/?script\b/i);
}
assert.match(elements.quota.innerHTML, />5h<\/span><span>83%/);
assert.match(elements.quota.innerHTML, />Week<\/span><span>42%/);
assert.match(elements.quota.innerHTML, />Balance<\/span><span>¥42\.50/);
assert.match(elements.quota.innerHTML, />Cache hit<\/span><span>0%/);
assert.match(elements.tree.innerHTML, /GPT 6 · High/);
assert.match(elements.tree.innerHTML, /title="abcdef12-3456">abcdef12…/);
assert.match(elements.tree.innerHTML, /Build Hub[\s\S]*?>1 running</);
assert.match(elements.tree.innerHTML, /dsh-swarm[\s\S]*?>0 running</);
assert.ok(elements.tree.innerHTML.includes(`title="@codex ${escaped}">@codex ${escaped}`));
assert.ok(elements.tree.innerHTML.includes(`<span class="timer" data-started="${Date.parse(startedAt)}">`));
assert.match(elements.tree.innerHTML, />1\.3k tok</);
assert.match(elements.tree.innerHTML, />done<\/span><span>3s<\/span><span>0 tok</);
assert.match(elements.tree.innerHTML, /<details class="worker"[^>]*><summary class="worker-head">/);
assert.ok(elements.tree.innerHTML.includes(`<div class="detail"><p>Writing ${escaped}</p><p>Earlier report ${escaped}</p></div>`));
assert.match(elements.board.innerHTML, /<details class="post"[^>]*><summary class="post-head">/);
assert.ok(elements.board.innerHTML.includes(`@dsh ${escaped}`));
assert.ok(elements.board.innerHTML.includes(`class="post-preview">Summary ${escaped}</span>`));
assert.ok(elements.board.innerHTML.includes(`<div class="detail">Full body\n${escaped}</div>`));
assert.match(elements.board.innerHTML, />01:01<\/time>[\s\S]*>01:00<\/time>/);

for (const backend of ['codex', 'dsh']) {
  context.unavailableStatus = {
    ...status,
    backends: { ...status.backends, [backend]: { ...status.backends[backend], available: false, error: `Offline ${malicious}` } }
  };
  runInContext('render(unavailableStatus)', context);
  assert.ok(elements.quota.innerHTML.includes(`<div class="quota-chip unavailable"><span class="badge ${backend}">${backend}</span><div>Offline ${escaped}</div>`));
  assert.doesNotMatch(elements.tree.innerHTML, new RegExp(`class="badge ${backend}"`));
}

await new Promise(resolve => setImmediate(resolve));
assert.deepEqual([...intervals.keys()], [3000, 1000]);
assert.equal(requests.length, 0, 'initial load waits for a visible sidecar');
document.hidden = false;
events.get('visibilitychange')();
await new Promise(resolve => setImmediate(resolve));
const query = request => new URL(request, 'https://sidecar.invalid').searchParams;
assert.ok(requests[0].startsWith('/api/status?'));
assert.equal(query(requests[0]).get('conversationId'), status.conversationId);
assert.deepEqual(JSON.parse(query(requests[0]).get('workspaces')), ['file:///first workspace']);
await sidecar.changeWorkspace(['file:///changed']);
assert.deepEqual(JSON.parse(query(requests.at(-1)).get('workspaces')), ['file:///changed']);
intervals.get(3000)();
await new Promise(resolve => setImmediate(resolve));
assert.equal(requests.length, 3, 'poll fetches while visible');
timer.innerHTML = '';
intervals.get(1000)();
assert.equal(timer.innerHTML, '1m5s');
document.hidden = true;
timer.innerHTML = '';
intervals.get(3000)();
intervals.get(1000)();
assert.equal(requests.length, 3, 'poll skips hidden sidecar');
assert.equal(timer.innerHTML, '', 'elapsed tick skips hidden sidecar');
context.window.sidecar = undefined;
await runInContext('load()', context);
assert.equal(query(requests.at(-1)).get('conversationId'), 'url-fallback');

console.log('[PASS] Hub sidecar rendering, escaping, and visible polling');
