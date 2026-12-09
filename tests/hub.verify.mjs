import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getStatus, loadBackend } from '../plugins/workers-hub/sidecars/hub/main.mjs';

const query = { conversationId: 'hub-test', workspaces: JSON.stringify(['/example/workspace']) };
const codexCoordinator = { id: 'codex-model', name: 'Codex Model', effort: 'High' };
const dshCoordinator = { id: 'dsh-model', name: 'DSH Model', effort: 'Max' };
const codexOptions = { codexHome: '/example/codex' };
const dshOptions = { dshHome: '/example/dsh' };
const statusModule = status => ({ getStatus: () => status });

const posts = Array.from({ length: 24 }, (_, id) => {
  const seconds = String(id).padStart(2, '0');
  const fullTime = id % 2 === 0
    ? `2026-12-09 00:00:${seconds}`
    : `2026-12-09T01:00:${seconds}+01:00`;
  return { id, fullTime, body: `Post ${id}` };
});
const codexData = {
  quota: [{ bucket: '5h', remaining: 75 }],
  planType: 'pro',
  swarm: { id: 'codex-swarm', goal: 'Codex checks' },
  displayState: 'active',
  runningCount: 1,
  displayedAgents: [{ id: 'codex-agent', profile: 'sol', status: 'running' }],
  boardPosts: posts.filter(post => post.id % 2 === 0)
};
const dshData = {
  summary: { totalTokens: 120, cacheHitRate: 30 },
  balance: { available: true, currency: 'CNY', total: 10 },
  authMode: 'API Key',
  swarm: { id: 'dsh-swarm', goal: 'DSH checks' },
  displayState: 'last',
  runningCount: 0,
  displayedAgents: [{ id: 'dsh-agent', tier: 'flash', status: 'ok' }],
  boardPosts: posts.filter(post => post.id % 2 === 1)
};
const dshStatus = { ...dshData, coordinator: dshCoordinator };
const dshModule = statusModule(dshStatus);
const availableDsh = { available: true, ...dshData };

let markDshStarted;
const dshStarted = new Promise(resolve => { markDshStarted = resolve; });
const merged = await getStatus(query, {
  codex: codexOptions,
  dsh: dshOptions,
  codexModule: {
    async getStatus(actualQuery, options) {
      assert.equal(actualQuery, query);
      assert.equal(options, codexOptions);
      await dshStarted;
      return { ...codexData, coordinator: null, prefs: { profile: 'sol' } };
    }
  },
  dshModule: {
    getStatus(actualQuery, options) {
      assert.equal(actualQuery, query);
      assert.equal(options, dshOptions);
      markDshStarted();
      return dshStatus;
    }
  }
});
assert.equal(merged.conversationId, query.conversationId);
assert.equal(merged.updatedAt, new Date(merged.updatedAt).toISOString());
assert.equal(merged.coordinator, dshCoordinator);
assert.deepEqual(merged.backends, { codex: { available: true, ...codexData }, dsh: availableDsh });
for (const [name, fixture] of Object.entries({ codex: codexData, dsh: dshData })) {
  for (const field of ['swarm', 'displayedAgents', 'boardPosts']) {
    assert.equal(merged.backends[name][field], fixture[field]);
  }
}
assert.deepEqual(merged.board, posts.slice(4).reverse().map(post => ({
  ...post,
  backend: post.id % 2 === 0 ? 'codex' : 'dsh'
})));
const preferred = await getStatus(query, {
  codexModule: statusModule({ ...codexData, coordinator: codexCoordinator }),
  dshModule
});
assert.equal(preferred.coordinator, codexCoordinator);

const failed = await getStatus(query, {
  codexModule: { getStatus() { throw new Error('codex failed'); } },
  dshModule
});
assert.deepEqual(failed.backends.codex, { available: false, error: 'codex failed' });
assert.deepEqual(failed.backends.dsh, availableDsh);
assert.equal(failed.coordinator, dshCoordinator);
assert.equal(failed.board.length, dshData.boardPosts.length);
assert.ok(failed.board.every(post => post.backend === 'dsh'));

const timeoutMs = 40;
const startedAt = performance.now();
const timedOut = await getStatus(query, {
  codexModule: { getStatus: () => new Promise(() => {}) },
  dshModule,
  timeoutMs
});
const elapsed = performance.now() - startedAt;
assert.ok(elapsed >= timeoutMs - 5 && elapsed < timeoutMs + 500, `timed out in ${elapsed}ms`);
assert.deepEqual(timedOut.backends.codex, { available: false, error: `timed out after ${timeoutMs}ms` });
assert.deepEqual(timedOut.backends.dsh, availableDsh);

const tmp = mkdtempSync(join(os.tmpdir(), 'workers-hub-'));
const originalHomedir = os.homedir;
const overrideKeys = ['AGY_WORKERS_HUB_CODEX_SIDECAR', 'AGY_WORKERS_HUB_DSH_SIDECAR'];
const overrideValues = overrideKeys.map(key => process.env[key]);
try {
  for (const key of overrideKeys) delete process.env[key];

  const detachedEntry = join(tmp, 'plugins', 'workers-hub', 'sidecars', 'hub', 'main.mjs');
  mkdirSync(dirname(detachedEntry), { recursive: true });
  copyFileSync(fileURLToPath(new URL('../plugins/workers-hub/sidecars/hub/main.mjs', import.meta.url)), detachedEntry);
  const detachedHub = await import(pathToFileURL(detachedEntry).href);
  const fakeHome = join(tmp, 'home');
  os.homedir = () => fakeHome;
  syncBuiltinESMExports();

  process.env.AGY_WORKERS_HUB_CODEX_SIDECAR = join(tmp, 'missing.mjs');
  const missing = await detachedHub.getStatus(query, { dshModule });
  assert.deepEqual(missing.backends.codex, { available: false, error: 'not installed' });
  assert.deepEqual(missing.backends.dsh, availableDsh);
  assert.equal(missing.coordinator, dshCoordinator);

  const installedEntry = join(fakeHome, '.gemini', 'config', 'plugins', 'codex-worker', 'sidecars', 'codex', 'main.mjs');
  mkdirSync(dirname(installedEntry), { recursive: true });
  writeFileSync(installedEntry, 'export const source = "installed";\n');
  assert.equal((await detachedHub.loadBackend('codex')).source, 'installed');
  assert.equal(typeof (await loadBackend('codex')).getStatus, 'function');

  const overrideEntry = join(tmp, 'explicit sidecar.mjs');
  writeFileSync(overrideEntry, 'export const source = "override";\n');
  process.env.AGY_WORKERS_HUB_CODEX_SIDECAR = overrideEntry;
  assert.equal((await loadBackend('codex')).source, 'override');
  const injected = statusModule(codexData);
  assert.equal(await loadBackend('codex', { codexModule: injected }), injected);
  delete process.env.AGY_WORKERS_HUB_CODEX_SIDECAR;

  const codexHome = join(tmp, 'codex-home');
  const dshHome = join(tmp, 'dsh-home');
  mkdirSync(codexHome);
  mkdirSync(dshHome);
  const real = await getStatus(query, {
    codex: { codexHome, appDataDirs: [] },
    dsh: { dshHome, appDataDirs: [], apiKey: '' }
  });
  assert.equal(real.backends.codex.available, true, real.backends.codex.error);
  assert.equal(real.backends.dsh.available, true, real.backends.dsh.error);
  assert.deepEqual(real.backends.codex.quota, []);
  assert.equal(real.backends.dsh.authMode, 'Desktop');
  assert.equal(real.backends.dsh.balance, null);
  assert.equal(real.coordinator, null);
  assert.deepEqual(real.board, []);
} finally {
  os.homedir = originalHomedir;
  syncBuiltinESMExports();
  for (const [i, key] of overrideKeys.entries()) {
    const value = overrideValues[i];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
}

console.log('[PASS] Workers Hub status, backend resolution, failure isolation, and real sibling imports');
