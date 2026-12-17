import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const html = readFileSync(new URL('../plugins/workers-hub/sidecars/hub/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'sidecar includes an inline rendering script');
assert.match(html, /<html lang="zh-CN">/);
assert.match(html, /<script src="\/preload\.js"><\/script>/);
assert.match(html, /<img src="\/logo\.svg" class="brand"/);
assert.match(html, /\.refresh\.spin svg\s*\{[^}]*rotate\(/);
assert.match(html, /\.quota-value\s*\{[^}]*font-size: 15px/);
assert.match(html, /\.stats\s*\{[^}]*grid-template-columns: 1fr 1fr/);
assert.match(html, /\.codex\s*\{ --engine: var\(--green\)/);
assert.match(html, /\.dsh\s*\{ --engine: var\(--pro\)/);
assert.match(html, /--green: #34b985/);
assert.match(html, /--pro: #b788e4/);
assert.match(html, /\.graph \.spark\s*\{ fill: var\(--engine\)/);
assert.match(html, /\.agent\.running::after\s*\{[^}]*var\(--engine\)/);
assert.match(html, /<svg id="graph" class="graph"/);

const malicious = '<script>alert("x & y")</script>';
const escaped = '&lt;script&gt;alert(&quot;x &amp; y&quot;)&lt;/script&gt;';
const startedAt = Date.parse('2026-12-07T01:00:00Z');
const codexPrefs = { profile: 'auto', model: '', reasoningEffort: '' };
const dshPrefs = { tier: 'auto', effort: '' };
const assignment = {
  id: 'dispatch', agentId: 'worker', author: 'coordinator', target: 'worker', isCoordinator: true,
  time: '01:00', fullTime: '2026-12-07 01:00:00', summary: 'Shared assignment', body: 'Shared assignment'
};
const codexReport = {
  id: 'report', agentId: 'worker', author: 'worker', time: '01:01', fullTime: '2026-12-07 01:01:00',
  summary: `Codex summary ${malicious}`, body: `Codex full body\n${malicious}`, hasMore: true
};
const dshReport = { ...codexReport, summary: 'DSH summary', body: 'DSH full body' };
const olderReport = { ...dshReport, id: 'earlier', time: '00:55', summary: 'Older DSH report', body: 'Older DSH report', hasMore: false };
const board = [
  { ...codexReport, backend: 'codex' },
  { ...dshReport, backend: 'dsh' },
  { ...assignment, backend: 'codex' }
];
const status = {
  conversationId: 'hub-conversation',
  coordinator: { id: 'root', name: 'GPT 6', effort: 'High' },
  backends: {
    codex: {
      available: true, displayState: 'active', runningCount: 1, planType: 'pro',
      swarm: { id: 'codex-swarm', title: 'Build Hub', goal: `Fuse panels ${malicious}` },
      quota: [{ bucket: '5h', remaining: 22, resetDelay: `2h ${malicious}` }, { bucket: 'Week', remaining: 9, resetDelay: '3d' }],
      prefs: codexPrefs,
      profiles: [{ id: 'luna', model: 'gpt-6-luna' }, { id: 'sol', model: 'gpt-6.2-sol' }],
      models: [{ slug: 'gpt-6.2-sol', displayName: `Sol ${malicious}` }],
      displayedAgents: [{
        id: 'worker', title: `@codex ${malicious}`, model: 'gpt-6.2-sol', profile: 'luna', status: 'running',
        startedAt: new Date(startedAt).toISOString(), context: 18, usage: { totalTokens: 1250 }, activityText: `Writing ${malicious}`
      }, {
        id: 'review', title: '[Reviewer] Check the graph', profile: 'terra', status: 'done', startedAt, finishedAt: startedAt + 3000, elapsedSec: 3
      }],
      boardPosts: [codexReport, assignment], allBoardPosts: [codexReport, assignment]
    },
    dsh: {
      available: true, displayState: 'active', runningCount: 1, authMode: 'API Key',
      swarm: { id: 'dsh-swarm', title: 'Check Hub', goal: 'Exercise the fused UI' },
      balance: { formatted: '¥42.50', granted: 40, toppedUp: 2.5, currency: 'CNY' },
      summary: { totalTokens: 5100, inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 100, cacheHitRate: 80, totalCostCny: .0032 },
      prefs: dshPrefs, tiers: [{ id: 'flash', model: 'deepseek-v4-flash' }, { id: 'pro', model: 'deepseek-v4-pro' }],
      displayedAgents: [{
        id: 'worker', title: '@dsh', tier: 'pro', effort: 'max', status: 'running', startedAt,
        usage: { inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 100 }, costCny: .0032
      }],
      boardPosts: [dshReport, assignment], allBoardPosts: [dshReport, { ...assignment, id: 'dsh-dispatch' }, olderReport]
    }
  },
  board,
  allBoardPosts: [...board, { ...olderReport, backend: 'dsh' }]
};

function element(attrs = '') {
  const attributes = new Map(Array.from(attrs.matchAll(/([\w-]+)="([^"]*)"/g), ([, key, value]) => [key, value]));
  const events = new Map();
  const properties = new Map();
  const node = {
    className: attributes.get('class') || '', innerHTML: '', textContent: '', dataset: {},
    hidden: /\shidden(?:\s|$)/.test(attrs), disabled: /\sdisabled(?:\s|$)/.test(attrs),
    style: { setProperty: (key, value) => properties.set(key, value) },
    addEventListener: (type, handler) => events.set(type, handler),
    fire: (type, event = {}) => events.get(type)({ type, ...event }),
    setAttribute: (key, value) => attributes.set(key, value),
    getAttribute: key => attributes.get(key)
  };
  function setClass(name, active) {
    const classes = new Set(node.className.split(/\s+/).filter(Boolean));
    if (active) classes.add(name); else classes.delete(name);
    node.className = [...classes].join(' ');
  }
  node.classList = {
    add: name => setClass(name, true), remove: name => setClass(name, false),
    toggle: setClass, contains: name => node.className.split(/\s+/).includes(name)
  };
  return node;
}
const elements = Object.fromEntries(Array.from(html.matchAll(/<\w+([^<>]*\bid="([\w-]+)"[^<>]*)>/g), ([, attrs, id]) => [id, element(attrs)]));
const markup = id => elements[id].innerHTML;
const buttonEvent = (key, value, extra = {}) => ({
  target: { closest: selector => selector === `[data-${key}]` ? { dataset: { [key]: value }, ...extra } : null }
});
const copyButtons = Array.from(html.matchAll(/<button([^>]*data-copy="([^"]+)"[^>]*)>/g), ([, attrs, copy]) => {
  const button = element(attrs);
  button.dataset.copy = copy;
  return button;
});

elements.flow.getBoundingClientRect = () => ({ left: 14, top: 300, width: 304 });
elements.flowRoot.getBoundingClientRect = () => ({ left: 14, width: 304, bottom: 340 });
elements.flowNodes.querySelectorAll = selector => {
  assert.equal(selector, '.flow-node');
  return Array.from(markup('flowNodes').matchAll(/<button([^>]+)>/g), ([, attrs], i) => {
    const node = element(attrs);
    node.dataset.backend = node.getAttribute('data-backend');
    node.getBoundingClientRect = () => ({ left: 24 + i * 100, top: 366, width: 80 });
    return node;
  });
};
const timer = { dataset: { started: String(startedAt) }, innerHTML: '' };
const intervals = new Map();
const timeouts = new Map();
const copied = [];
const events = new Map();
const requests = [];
let numTimeouts = 0;
let now = startedAt + 65000;
let reduceMotion = false;
let nextStatus = status;
let statusRequest;
let prefsRequest;
const persisted = { codex: { ...codexPrefs }, dsh: { ...dshPrefs } };
const response = (data, ok = true) => ({ ok, json: async () => data });
const save = ({ backend, ...patch }) => {
  persisted[backend] = { ...persisted[backend], ...patch };
  return response({ ok: true, backend, prefs: persisted[backend] });
};
const sidecar = {
  conversationId: status.conversationId,
  getWorkspaceUris: async () => ['file:///first workspace'],
  onWorkspaceChange(callback) { this.changeWorkspace = callback; },
  fetch(url, options) {
    assert.equal(this, sidecar, 'bridge fetch retains its receiver');
    const payload = options ? JSON.parse(options.body) : undefined;
    requests.push({ url, options, payload });
    if (url === '/api/prefs') return prefsRequest ? prefsRequest(payload) : save(payload);
    return statusRequest ? statusRequest() : response(nextStatus);
  }
};
const document = {
  hidden: true,
  getElementById: id => elements[id],
  querySelectorAll: selector => selector === '.timer' ? [timer] : selector === '.copy' ? copyButtons : [],
  addEventListener: (event, callback) => events.set(event, callback)
};
const context = createContext({
  window: { sidecar, addEventListener: (event, callback) => events.set(event, callback) },
  document, URLSearchParams, status,
  fetch: url => { requests.push({ url }); return response(nextStatus); },
  location: { search: '?conversationId=url-fallback' }, innerWidth: 320, innerHeight: 700,
  Date: class extends Date { static now() { return now; } },
  matchMedia: () => ({ matches: reduceMotion }),
  navigator: { clipboard: { writeText: async value => copied.push(value) } },
  setInterval: (callback, delay) => intervals.set(delay, callback),
  setTimeout: (callback, delay) => { timeouts.set(++numTimeouts, { callback, delay }); return numTimeouts; },
  clearTimeout: id => timeouts.delete(id)
});
const settle = () => new Promise(resolve => setImmediate(resolve));
const load = () => runInContext('load()', context);
const render = (data) => { context.fixture = data; runInContext('render(fixture)', context); };
const statusRequests = () => requests.filter(request => request.url.startsWith('/api/status?'));
const query = () => new URL(statusRequests().at(-1).url, 'https://sidecar.invalid').searchParams;
const postRequests = () => requests.filter(request => request.url === '/api/prefs');
runInContext(script, context);

assert.equal(elements.apiBody.hidden, true);
assert.equal(elements.apiToggle.getAttribute('aria-expanded'), 'false');
elements.apiToggle.onclick();
assert.equal(elements.apiBody.hidden, false);
assert.equal(elements.apiToggle.textContent, '−');
elements.apiToggle.onclick();
assert.equal(elements.apiBody.hidden, true);
const authFixture = { authProfile: 'go', authProfiles: [{ id: 'go', label: 'OpenCode Go', keyHint: 'oc_...123' }, { id: 'desktop', label: 'Desktop' }], authOverride: 'OPENCODE_API_KEY' };
render({ ...status, backends: { ...status.backends, dsh: { ...status.backends.dsh, ...authFixture } } });
assert.match(elements.apiSummary.innerHTML, /OpenCode Go.*OPENCODE_API_KEY/);
prefsRequest = payload => {
  assert.equal(payload.backend, 'dsh'); assert.equal(payload.authProfile, 'desktop');
  return response({ ok: true, backend: 'dsh', prefs: dshPrefs, tiers: [], models: [], authMode: 'Desktop', balance: null, authProfile: 'desktop', authProfiles: authFixture.authProfiles });
};
await elements.apiSelect.onchange({ target: { value: 'desktop' } });
assert.equal(elements.apiSummary.innerHTML, 'Desktop');
prefsRequest = undefined;
requests.length = 0;
assert.equal(elements.modelBody.hidden, true);
assert.equal(elements.modelToggle.getAttribute('aria-expanded'), 'false');
assert.equal(markup('modelSummary'), 'Codex: Auto · DSH: Auto');
await settle();
assert.deepEqual([...intervals.keys()], [3000, 1000]);
assert.equal(requests.length, 0, 'initial load waits for a visible sidecar');
document.hidden = false;
events.get('visibilitychange')();
await settle();
assert.equal(query().get('conversationId'), status.conversationId);
assert.deepEqual(JSON.parse(query().get('workspaces')), ['file:///first workspace']);

render(status);
assert.equal(elements.updateBanner.hidden, true, 'update banner stays hidden without update data');
assert.equal(markup('updateBanner'), '');
render({ ...status, update: null });
assert.equal(elements.updateBanner.hidden, true);
assert.equal(markup('updateBanner'), '');
const unsafeUpdate = {
  available: true, currentVersion: `0.2.0${malicious}`, latestVersion: `9.9.9${malicious}`,
  releaseUrl: 'javascript:alert(1)', updateCommand: `git pull ${malicious}`
};
render({ ...status, update: unsafeUpdate });
assert.equal(elements.updateBanner.hidden, false);
assert.match(markup('updateBanner'), /发现新版本 v9\.9\.9/);
assert.ok(markup('updateBanner').includes(`当前 v0.2.0${escaped}`));
assert.ok(markup('updateBanner').includes(`data-copy="git pull ${escaped}"`));
assert.doesNotMatch(markup('updateBanner'), /<\/?script|javascript:|<img/i);
assert.doesNotMatch(markup('updateBanner'), /（Beta 可选）/, 'stable and XSS payload versions are not labelled Beta');
assert.doesNotMatch(markup('updateBanner'), /<a /, 'non-https release URLs are not linked');
assert.match(markup('updateBanner'), /data-dismiss-update="9\.9\.9/);
const linkUpdate = {
  ...unsafeUpdate, currentVersion: '0.2.0', latestVersion: '9.9.9',
  releaseUrl: 'https://example.com/releases/9.9.9?x=1&y=2'
};
render({ ...status, update: linkUpdate });
assert.match(markup('updateBanner'), /<a class="update-link" href="https:\/\/example\.com\/releases\/9\.9\.9\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">查看更新<\/a>/);
render({ ...status, update: { ...linkUpdate, releaseUrl: 'https://example.com/a b"' } });
assert.doesNotMatch(markup('updateBanner'), /<a /, 'URLs with whitespace or quotes are not linked');
render({ ...status, update: linkUpdate });
assert.equal(elements.updateBanner.hidden, false);
const dismissTarget = {
  dataset: { dismissUpdate: '9.9.9' },
  closest: selector => selector === '[data-dismiss-update]' ? dismissTarget : null
};
await elements.updateBanner.fire('click', { target: dismissTarget });
await settle();
assert.equal(elements.updateBanner.hidden, true, 'dismiss hides the banner');
assert.equal(markup('updateBanner'), '');
const dismissPost = requests.find(request => request.url === '/api/update/dismiss');
assert.ok(dismissPost, 'dismiss posts to the sidecar');
assert.equal(dismissPost.options.method, 'POST');
assert.equal(dismissPost.options.headers['Content-Type'], 'application/json');
assert.deepEqual(dismissPost.payload, { version: '9.9.9' });
nextStatus = { ...status, update: linkUpdate };
await load();
assert.equal(elements.updateBanner.hidden, true, 'dismissed version stays hidden across polls');
assert.equal(markup('updateBanner'), '');
nextStatus = status;

const betaUpdate = {
  ...linkUpdate, currentVersion: '0.2.0', latestVersion: '0.3.0-beta.1',
  releaseUrl: 'https://example.com/releases/0.3.0-beta.1'
};
render({ ...status, update: betaUpdate });
assert.equal(elements.updateBanner.hidden, false);
assert.match(markup('updateBanner'), /发现新版本 v0\.3\.0-beta\.1（Beta 可选）/);
assert.ok(markup('updateBanner').includes('data-dismiss-update="0.3.0-beta.1"'));
const betaDismissTarget = {
  dataset: { dismissUpdate: '0.3.0-beta.1' },
  closest: selector => selector === '[data-dismiss-update]' ? betaDismissTarget : null
};
await elements.updateBanner.fire('click', { target: betaDismissTarget });
await settle();
assert.equal(elements.updateBanner.hidden, true, 'beta banner dismisses');
assert.equal(markup('updateBanner'), '');
assert.deepEqual(requests.filter(request => request.url === '/api/update/dismiss').at(-1).payload, { version: '0.3.0-beta.1' });

render({ ...status, backends: { ...status.backends, codex: { ...status.backends.codex, swarm: { ...status.backends.codex.swarm, verification: { state: 'PARTIAL', headline: `已验证 0/1 · 缺 replay ${malicious}`, items: [{ checkId: 'replay', source: 'worker_receipt', timestamp: '2026-01-01', reason: 'self_reported_only' }], nextActions: ['主控补验'] } } } } });
assert.ok(markup('swarmBanner').includes(`已验证 0/1 · 缺 replay ${escaped}`));
assert.match(markup('swarmBanner'), /worker_receipt[\s\S]*2026-01-01[\s\S]*self_reported_only/);
render(status);
elements.swarmBanner.fire('toggle', { target: { dataset: { verification: 'codex:codex-swarm' }, open: true } });
render({ ...status, backends: { ...status.backends, codex: { ...status.backends.codex, swarm: { ...status.backends.codex.swarm, verification: { state: 'PARTIAL', headline: '已验证 0/1', items: [], nextActions: [] } } }, dsh: { ...status.backends.dsh, swarm: { ...status.backends.dsh.swarm, id: 'codex-swarm', verification: { state: 'UNASSESSED', headline: '旧数据 · 未设验收合同', items: [], nextActions: [] } } } } });
assert.equal((markup('swarmBanner').match(/class="swarm-line"/g) || []).length, 2);
assert.match(markup('swarmBanner'), /data-verification="codex:codex-swarm" open/);
assert.match(markup('swarmBanner'), /旧数据 · 未设验收合同/);
render(status);
assert.equal(markup('agentState'), '2 working');
assert.equal(elements.dot.className, 'dot active');
assert.equal(markup('planType'), 'Pro');
assert.match(markup('quota'), />5h<\/span><span class="quota-value">22%/);
assert.match(markup('quota'), />7d<\/span><span class="quota-value">9%/);
assert.match(markup('quota'), /class="bar-bg"><div class="bar-fg warn" style="width:22%"/);
assert.match(markup('quota'), /class="bar-fg low" style="width:9%"/);
assert.ok(markup('quota').includes(`↻ 2h ${escaped}`));
assert.match(markup('auth'), />API · ¥42\.50<\/span>/);
assert.match(markup('dshStats'), /TOKENS[\s\S]*title="in 1\.0k · cache 4\.0k · out 100">5\.1k/);
assert.match(markup('dshStats'), /EST\. COST[\s\S]*title="缓存命中 80% · in 1\.0k · cache 4\.0k · out 100">≈¥0\.0032/);
assert.match(markup('swarmBanner'), /Build Hub[\s\S]*Check Hub/);
assert.equal(elements.swarmBanner.classList.contains('split'), true);
assert.ok(markup('swarmBanner').includes(`Fuse panels ${escaped}`));

for (const [backend, region, badge] of [['codex', 'quota', 'planType'], ['dsh', 'dshStats', 'auth']]) {
  render({ ...status, backends: { ...status.backends, [backend]: { available: false, error: `Offline ${malicious}` } } });
  assert.equal(markup(region), `<div class="empty">Unavailable · Offline ${escaped}</div>`);
  assert.equal(elements[badge].hidden, true);
  assert.equal(elements[`${backend}Model`].disabled, true);
  assert.doesNotMatch(markup('agents'), new RegExp(`class="agent ${backend}\\b`));
  assert.equal((markup('swarmBanner').match(/class="swarm-line"/g) || []).length, 1);
}
render({
  ...status, backends: {
    codex: { ...status.backends.codex, planType: 'plus', swarm: status.backends.dsh.swarm },
    dsh: { ...status.backends.dsh, authMode: 'Desktop' }
  }
});
assert.equal(markup('planType'), 'Plus');
assert.match(markup('auth'), />Desktop<\/span>/);
assert.equal((markup('swarmBanner').match(/class="swarm-line"/g) || []).length, 1, 'shared active swarm appears once');
render({
  ...status, backends: {
    codex: { ...status.backends.codex, runningCount: 0, displayState: 'last' },
    dsh: { ...status.backends.dsh }
  }
});
assert.doesNotMatch(markup('swarmBanner'), /Build Hub/);
assert.match(markup('swarmBanner'), /Check Hub/);
render({ ...status, backends: {}, board: [], allBoardPosts: [] });
assert.equal(elements.swarmBanner.hidden, true);
assert.equal(elements.flow.hidden, true);
assert.equal(markup('agentState'), 'idle');
render(status);

elements.modelToggle.onclick();
assert.equal(elements.modelBody.hidden, false);
assert.equal(elements.modelSummary.hidden, true);
assert.equal(elements.modelToggle.textContent, '−');
assert.equal(elements.modelToggle.getAttribute('aria-expanded'), 'true');
assert.equal(elements.codexModelSelect.value, 'auto');
assert.match(markup('codexModelSelect'), /optgroup label="Profiles"[\s\S]*value="profile:luna"[\s\S]*optgroup label="Models"[\s\S]*value="model:gpt-6\.2-sol"/);
assert.ok(markup('codexModelSelect').includes(`Sol ${escaped}`));
const values = (id, name) => Array.from(markup(id).matchAll(new RegExp(`data-${name}="([^"]*)"`, 'g')), ([, value]) => value);
assert.deepEqual(values('codexEfforts', 'effort'), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
assert.deepEqual(values('dshTiers', 'tier'), ['auto', 'flash', 'pro']);
assert.deepEqual(values('dshEfforts', 'effort'), ['', 'low', 'high', 'max']);

let releaseSave;
prefsRequest = payload => payload.backend === 'codex' && payload.model
  ? new Promise(resolve => { releaseSave = () => resolve(save(payload)); }) : save(payload);
const firstSave = elements.codexModelSelect.onchange({ target: { value: 'model:gpt-6.2-sol' } });
await elements.codexEfforts.onclick(buttonEvent('effort', 'xhigh'));
assert.equal(postRequests().length, 1, 'same-engine edits queue behind the in-flight save');
await elements.dshTiers.onclick(buttonEvent('tier', 'pro'));
assert.equal(postRequests().length, 2, 'DSH saves while Codex has a pending request');
assert.deepEqual(postRequests().map(({ payload }) => payload), [
  { backend: 'codex', profile: 'auto', model: 'gpt-6.2-sol' }, { backend: 'dsh', tier: 'pro' }
]);
assert.ok(postRequests().every(({ options }) => options.method === 'POST' && options.headers['Content-Type'] === 'application/json'));

nextStatus = { ...status, backends: { ...status.backends, dsh: { ...status.backends.dsh, prefs: { ...persisted.dsh, effort: 'high' } } } };
await load();
assert.match(markup('codexEfforts'), /data-effort="xhigh" aria-pressed="true"/, 'poll cannot replace the optimistic queued value');
assert.match(markup('dshEfforts'), /data-effort="high" aria-pressed="true"/, 'poll still updates the other backend');
let releasePoll;
statusRequest = () => new Promise(resolve => { releasePoll = () => resolve(response(status)); });
const stalePoll = load();
releaseSave();
await firstSave;
assert.deepEqual(postRequests().at(-1).payload, { backend: 'codex', reasoningEffort: 'xhigh' });
releasePoll();
await stalePoll;
assert.equal(elements.codexModelSelect.value, 'model:gpt-6.2-sol');
assert.match(markup('codexEfforts'), /data-effort="xhigh" aria-pressed="true"/, 'late poll cannot overwrite a completed save');
statusRequest = undefined;
prefsRequest = undefined;
assert.match(markup('codexModelStatus'), /恢复 Auto/);
await elements.codexModelStatus.onclick(buttonEvent('reset', 'auto'));
assert.deepEqual(postRequests().at(-1).payload, { backend: 'codex', ...codexPrefs });
await elements.dshEfforts.onclick(buttonEvent('effort', 'low'));
assert.deepEqual(postRequests().at(-1).payload, { backend: 'dsh', effort: 'low' });
await elements.dshTiers.onclick(buttonEvent('tier', 'pro'));
assert.match(markup('dshModelStatus'), /pro 实际按 high 执行/);
prefsRequest = () => response({ error: `Save rejected ${malicious}` }, false);
nextStatus = { ...status, backends: { ...status.backends, dsh: { ...status.backends.dsh, prefs: persisted.dsh } } };
await elements.dshTiers.onclick(buttonEvent('tier', 'flash'));
assert.equal(elements.dshModelError.hidden, false);
assert.equal(markup('dshModelError'), `保存失败：Save rejected ${escaped}`);
assert.match(markup('dshTiers'), /data-tier="pro" aria-pressed="true"/, 'a rejected write restores persisted preferences');
prefsRequest = undefined;
await elements.dshModelStatus.onclick(buttonEvent('reset', 'auto'));
assert.deepEqual(postRequests().at(-1).payload, { backend: 'dsh', ...dshPrefs });
elements.modelToggle.onclick();
assert.equal(elements.modelBody.hidden, true);
assert.equal(elements.modelSummary.hidden, false);
assert.equal(markup('modelSummary'), 'Codex: Auto · DSH: Auto');

assert.match(markup('flowRoot'), /class="flow-root">Coordinator<\/span>/);
assert.match(markup('flowRoot'), /class="root-meta">GPT 6 · High<\/div>/);
assert.match(markup('flowNodes'), /class="flow-node codex running"[^>]*data-agent="codex:worker"/);
assert.match(markup('flowNodes'), /class="flow-node dsh running"[^>]*data-agent="dsh:worker"/);
assert.match(markup('graph'), /class="edge codex live" d="M152 43 C152 \d+ \d+ \d+ \d+ 65"/);
assert.match(markup('graph'), /class="edge dsh live"[^>]*\/><circle class="spark dsh"[^>]*><animateMotion/);
assert.match(markup('graph'), /class="spark codex"/);
reduceMotion = true;
elements.flowNodesWrap.fire('scroll');
assert.doesNotMatch(markup('graph'), /animateMotion/);
reduceMotion = false;
elements.flowNodesWrap.fire('scroll');
assert.match(markup('graph'), /animateMotion/);
assert.equal(elements.agents.className, 'agent-list');
const rows = markup('agents').split(/(?=<div class="agent )/).filter(Boolean);
assert.deepEqual(rows.map(row => row.match(/data-agent="([^"]+)"/)[1]), ['codex:worker', 'dsh:worker', 'codex:review']);
const modelPills = row => Array.from(row.matchAll(/<span class="pill (?:sol|pro)"[^>]*>([^<]*)<\/span>/g), ([, label]) => label);
assert.deepEqual(rows.map(modelPills), [['gpt-6.2-sol'], ['pro/max'], ['terra']]);
assert.deepEqual(rows.map(row => (row.match(/class="pill\b/g) || []).length), [1, 1, 1]);
assert.match(rows[0], /class="engine-badge">codex<\/span>/);
assert.match(rows[1], /class="engine-badge">dsh<\/span>/);
assert.ok(rows[0].includes(escaped));
assert.match(rows[0], /title="gpt-6\.2-sol \(profile: luna\)"/);
assert.match(rows[0], /18% ctx[\s\S]*1\.3k tok[\s\S]*class="timer"[^>]*>1m5s/);
assert.match(rows[1], /title="in 1\.0k · cache 4\.0k · out 100">5\.1k tok[\s\S]*80% cache[\s\S]*≈¥0\.0032/);
assert.match(rows[2], /class="name">Reviewer<\/span>[\s\S]*class="activity">Check the graph<\/div>[\s\S]*>3s<[\s\S]*1m ago/);

// Override selections render the recorded effort/model in the pill and its tooltip.
const prefAgents = {
  ...status, backends: {
    codex: { ...status.backends.codex, displayedAgents: [
      { id: 'effort', title: '@effort', model: 'gpt-6.2-sol', profile: 'luna', reasoningEffort: 'xhigh', status: 'done', startedAt },
      { id: 'effort-only', title: '@effort-only', profile: 'terra', reasoningEffort: 'max', status: 'done', startedAt }
    ] },
    dsh: { ...status.backends.dsh, displayedAgents: [
      { id: 'model', title: '@dsh-model', tier: 'pro', model: 'future/model-v8', effort: 'max', status: 'done', startedAt }
    ] }
  }
};
render(prefAgents);
const prefRows = Object.fromEntries(markup('agents').split(/(?=<div class="agent )/).filter(Boolean)
  .map(row => [row.match(/data-agent="([^"]+)"/)[1], row]));
assert.match(prefRows['codex:effort'], /class="pill sol" title="gpt-6\.2-sol \(profile: luna, effort: xhigh\)">gpt-6\.2-sol\/xhigh<\/span>/);
assert.match(prefRows['codex:effort-only'], /class="pill sol" title="terra \(effort: max\)">terra\/max<\/span>/);
assert.match(prefRows['dsh:model'], /class="pill pro" title="future\/model-v8\/max \(tier: pro\)">future\/model-v8\/max<\/span>/);
render(status);


assert.equal(elements.boardSec.hidden, false);
assert.equal(markup('boardCount'), '3');
assert.match(markup('board'), /Coordinator → @worker/);
assert.match(markup('board'), /@worker → Coordinator/);
assert.ok(markup('board').includes(`Codex summary ${escaped}`));
assert.doesNotMatch(markup('board'), /Codex full body|Older DSH report/);
elements.board.fire('click', buttonEvent('post', 'codex:report'));
assert.ok(markup('board').includes(`Codex full body\n${escaped}`));
assert.match(markup('board'), /aria-expanded="true" data-post="codex:report"/);
assert.match(markup('board'), /aria-expanded="false" data-post="dsh:report"/);
elements.board.fire('keydown', { ...buttonEvent('post', 'codex:report'), key: 'Enter', preventDefault() {} });
assert.doesNotMatch(markup('board'), /Codex full body/);
elements.agents.fire('click', buttonEvent('agent', 'codex:worker'));
assert.equal(elements.agentFilter.hidden, false);
assert.equal(markup('agentFilter'), `@codex ${escaped} ×`);
assert.equal(markup('boardCount'), '2');
assert.doesNotMatch(markup('board'), /DSH summary/);
elements.flow.fire('click', buttonEvent('agent', 'dsh:worker'));
assert.equal(markup('agentFilter'), '@dsh ×');
assert.match(markup('graph'), /class="edge dsh selected live"/);
assert.equal(markup('boardCount'), '3');
assert.match(markup('board'), /DSH summary[\s\S]*Shared assignment[\s\S]*Older DSH report/);
assert.doesNotMatch(markup('board'), /Codex summary/);
elements.filterReports.onclick();
assert.equal(elements.filterReports.getAttribute('aria-pressed'), 'true');
assert.equal(markup('boardCount'), '2');
assert.doesNotMatch(markup('board'), /Shared assignment/);
elements.filterAll.onclick();
assert.equal(elements.filterAll.getAttribute('aria-pressed'), 'true');
assert.match(markup('board'), /Shared assignment/);
elements.agentFilter.onclick();
assert.equal(elements.agentFilter.hidden, true);
assert.doesNotMatch(markup('board'), /Older DSH report/);
for (const region of ['agents', 'flowRoot', 'flowNodes', 'board', 'agentFilter', 'quota', 'swarmBanner', 'codexModelSelect', 'dshModelError']) {
  assert.doesNotMatch(markup(region), /<\/?script\b/i);
}

nextStatus = status;
await sidecar.changeWorkspace(['file:///changed']);
assert.deepEqual(JSON.parse(query().get('workspaces')), ['file:///changed']);
const requestCount = statusRequests().length;
intervals.get(3000)();
await settle();
assert.equal(statusRequests().length, requestCount + 1);
now += 1000;
intervals.get(1000)();
assert.equal(timer.innerHTML, '1m6s');
await elements.refresh.onclick();
assert.equal(statusRequests().length, requestCount + 2);
assert.equal(elements.refresh.classList.contains('spin'), true);
[...timeouts.values()].find(({ delay }) => delay === 300).callback();
assert.equal(elements.refresh.classList.contains('spin'), false);
document.hidden = true;
events.get('visibilitychange')();
now += 1000;
intervals.get(3000)();
intervals.get(1000)();
assert.equal(statusRequests().length, requestCount + 2, 'hidden sidecar skips polls');
assert.equal(timer.innerHTML, '1m6s', 'hidden sidecar skips elapsed updates');
context.window.sidecar = undefined;
await load();
assert.equal(query().get('conversationId'), 'url-fallback');
for (const button of copyButtons) {
  await button.fire('click');
  assert.equal(button.classList.contains('copied'), true);
  assert.equal(button.title, 'Copied');
}
assert.deepEqual(copied, ['/codex-worker', '/dsh-worker', '/teamwork']);

console.log('[PASS] Hub quotas, stats, preference queues, mixed SVG flow, board, visible polling, timers, and clipboard');
