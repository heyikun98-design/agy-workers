import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getStatus, loadBackend, updatePrefs, dismissUpdate } from '../plugins/workers-hub/sidecars/hub/main.mjs';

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
  return { id, fullTime, author: 'coordinator', body: `Post ${id}` };
});
const sharedPost = posts.at(-1);
const archivedPost = { fullTime: '2026-12-08 23:59:00', author: 'coordinator', summary: 'Archived post' };
const codexBoardPosts = [sharedPost, ...posts.filter(post => post.id % 2 === 0)];
const dshBoardPosts = posts.filter(post => post.id % 2 === 1);
const codexData = {
  quota: [{ bucket: '5h', remaining: 75 }],
  planType: 'pro',
  prefs: { profile: 'sol' },
  profiles: [{ id: 'sol', model: 'codex-model', available: true }],
  models: [{ slug: 'codex-model', displayName: 'Codex Model' }],
  swarm: { id: 'codex-swarm', goal: 'Codex checks' },
  displayState: 'active',
  runningCount: 1,
  displayedAgents: [{ id: 'codex-agent', profile: 'sol', status: 'running' }],
  delegationFlow: [{ id: 'codex-agent', from: 'coordinator', status: 'running' }],
  boardPosts: codexBoardPosts,
  allBoardPosts: [archivedPost, ...codexBoardPosts]
};
const dshData = {
  summary: { totalTokens: 120, cacheHitRate: 30 },
  balance: { available: true, currency: 'CNY', total: 10 },
  authMode: 'API Key',
  prefs: { tier: 'flash' },
  tiers: [{ id: 'flash', efforts: ['low', 'high', 'max'] }],
  swarm: { id: 'dsh-swarm', goal: 'DSH checks' },
  displayState: 'last',
  runningCount: 0,
  displayedAgents: [{ id: 'dsh-agent', tier: 'flash', status: 'ok' }],
  delegationFlow: [{ id: 'dsh-agent', from: 'coordinator', status: 'ok' }],
  boardPosts: dshBoardPosts,
  allBoardPosts: [...dshBoardPosts, { ...archivedPost }]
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
      assert.deepEqual(options, { ...codexOptions, updateCheck: { enabled: false } });
      await dshStarted;
      return { ...codexData, coordinator: null };
    }
  },
  dshModule: {
    getStatus(actualQuery, options) {
      assert.equal(actualQuery, query);
      assert.deepEqual(options, { ...dshOptions, updateCheck: { enabled: false } });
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
  for (const field of ['swarm', 'displayedAgents', 'delegationFlow', 'boardPosts', 'allBoardPosts']) {
    assert.equal(merged.backends[name][field], fixture[field]);
  }
}
const expectedPosts = posts.toReversed().map(post => ({
  ...post,
  backend: post === sharedPost || post.id % 2 === 0 ? 'codex' : 'dsh'
}));
assert.deepEqual(merged.board, expectedPosts.slice(0, 20));
assert.deepEqual(merged.allBoardPosts, [...expectedPosts, { ...archivedPost, backend: 'codex' }]);

const updateTmp = mkdtempSync(join(os.tmpdir(), 'workers-hub-update-'));
try {
  const cacheFile = join(updateTmp, 'update-check.json');
  const now = Date.parse('2026-12-10T00:00:00Z');
  writeFileSync(cacheFile, JSON.stringify({ latestVersion: '9.9.9', releaseUrl: 'https://example.com/releases/9.9.9', checkedAt: now }));
  const updateCheck = { cacheFile, homeDir: updateTmp, env: {}, now, enabled: true, gitExec: () => { throw new Error('no git'); } };
  const childOptions = [];
  const updated = await getStatus(query, {
    codexModule: { getStatus(actualQuery, options) { childOptions.push(options); return codexData; } },
    dshModule: { getStatus(actualQuery, options) { childOptions.push(options); return dshStatus; } },
    updateCheck
  });
  assert.equal(updated.update.available, true);
  assert.equal(updated.update.latestVersion, '9.9.9');
  assert.equal(updated.update.currentVersion, '0.2.0');
  assert.equal(updated.update.releaseUrl, 'https://example.com/releases/9.9.9');
  assert.equal(updated.update.updateCommand, 'git pull && bash scripts/install.sh --copy');
  assert.equal('update' in updated.backends.codex, false);
  assert.equal('update' in updated.backends.dsh, false);
  assert.deepEqual(childOptions, [{ updateCheck: { enabled: false } }, { updateCheck: { enabled: false } }]);
  assert.deepEqual(dismissUpdate({ version: '9.9.9' }, { updateCheck: { cacheFile } }), { ok: true, dismissedVersion: '9.9.9' });
  const dismissed = await getStatus(query, {
    codexModule: statusModule(codexData),
    dshModule: statusModule(dshStatus),
    updateCheck
  });
  assert.equal('update' in dismissed, false);
  assert.deepEqual(dismissUpdate({ version: 'not-a-version' }), { error: 'Invalid version' });
} finally {
  rmSync(updateTmp, { recursive: true, force: true });
}

const withLegacyBoard = await getStatus(query, {
  codexModule: statusModule({ boardPosts: [sharedPost], allBoardPosts: [] }),
  dshModule: statusModule({ boardPosts: [sharedPost] })
});
assert.deepEqual(withLegacyBoard.board, [{ ...sharedPost, backend: 'codex' }]);
assert.deepEqual(withLegacyBoard.allBoardPosts, [{ ...sharedPost, backend: 'dsh' }]);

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

const prefsOptions = {
  codex: codexOptions,
  dsh: dshOptions,
  codexModule: {
    async updatePrefs(patch, options) {
      assert.deepEqual(patch, { profile: 'sol' });
      assert.equal(options, codexOptions);
      return { ok: true, prefs: codexData.prefs, profiles: codexData.profiles, models: codexData.models };
    }
  },
  dshModule: {
    updatePrefs(patch, options) {
      assert.deepEqual(patch, { tier: 'flash' });
      assert.equal(options, dshOptions);
      return { ok: true, prefs: dshData.prefs, tiers: dshData.tiers };
    }
  }
};
assert.deepEqual(await updatePrefs({ backend: 'codex', profile: 'sol' }, prefsOptions), {
  backend: 'codex', ok: true, prefs: codexData.prefs, profiles: codexData.profiles, models: codexData.models
});
assert.deepEqual(await updatePrefs({ backend: 'dsh', tier: 'flash' }, prefsOptions), {
  backend: 'dsh', ok: true, prefs: dshData.prefs, tiers: dshData.tiers
});
const profileSwitch = await updatePrefs({ backend: 'dsh', authProfile: 'desktop' }, {
  dshModule: { updatePrefs(patch) { assert.deepEqual(patch, { authProfile: 'desktop' }); return { ok: true, authProfile: 'desktop', authProfiles: [{ id: 'desktop', label: 'Desktop' }] }; } }
});
assert.equal(profileSwitch.backend, 'dsh');
assert.equal(profileSwitch.authProfile, 'desktop');
const profileStatus = await getStatus(query, { codexModule: statusModule({}), dshModule: statusModule({ ...dshStatus, authProfile: 'desktop', authProfiles: profileSwitch.authProfiles }) });
assert.equal(profileStatus.backends.dsh.authProfile, 'desktop');
assert.deepEqual(profileStatus.backends.dsh.authProfiles, profileSwitch.authProfiles);
assert.deepEqual(await updatePrefs({ backend: 'other' }), { error: 'Invalid backend' });
assert.deepEqual(await updatePrefs(), { error: 'Invalid backend' });
assert.deepEqual(await updatePrefs({ backend: 'dsh' }, { dshModule }), { error: 'backend unavailable' });
assert.deepEqual(await updatePrefs({ backend: 'codex' }, {
  codexModule: { updatePrefs: () => ({ error: 'Invalid profile' }) }
}), { error: 'Invalid profile' });
assert.deepEqual(await updatePrefs({ backend: 'dsh' }, {
  dshModule: { updatePrefs: () => ({ ok: false }) }
}), { error: 'Failed to update preferences' });

const tmp = mkdtempSync(join(os.tmpdir(), 'workers-hub-'));
const originalHomedir = os.homedir;
const overrideKeys = ['AGY_WORKERS_HUB_CODEX_SIDECAR', 'AGY_WORKERS_HUB_DSH_SIDECAR'];
const overrideValues = overrideKeys.map(key => process.env[key]);
try {
  for (const key of overrideKeys) delete process.env[key];

  const detachedEntry = join(tmp, 'plugins', 'workers-hub', 'sidecars', 'hub', 'main.mjs');
  mkdirSync(dirname(detachedEntry), { recursive: true });
  copyFileSync(fileURLToPath(new URL('../plugins/workers-hub/sidecars/hub/main.mjs', import.meta.url)), detachedEntry);
  const detachedLib = join(tmp, 'plugins', 'workers-hub', 'lib', 'update-check.mjs');
  mkdirSync(dirname(detachedLib), { recursive: true });
  copyFileSync(fileURLToPath(new URL('../plugins/workers-hub/lib/update-check.mjs', import.meta.url)), detachedLib);
  const detachedHub = await import(pathToFileURL(detachedEntry).href);
  const fakeHome = join(tmp, 'home');
  os.homedir = () => fakeHome;
  syncBuiltinESMExports();

  process.env.AGY_WORKERS_HUB_CODEX_SIDECAR = join(tmp, 'missing.mjs');
  const missing = await detachedHub.getStatus(query, { dshModule });
  assert.deepEqual(missing.backends.codex, { available: false, error: 'not installed' });
  assert.deepEqual(missing.backends.dsh, availableDsh);
  assert.equal(missing.coordinator, dshCoordinator);
  assert.deepEqual(await detachedHub.updatePrefs({ backend: 'codex' }), { error: 'not installed' });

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
  const realOptions = {
    codex: { codexHome, appDataDirs: [] },
    dsh: { dshHome, appDataDirs: [], apiKey: '' }
  };
  const codexPrefs = await updatePrefs({ backend: 'codex', profile: 'sol', reasoningEffort: 'high' }, realOptions);
  const dshPrefs = await updatePrefs({ backend: 'dsh', tier: 'flash', effort: 'low' }, realOptions);
  assert.equal(codexPrefs.ok, true, codexPrefs.error);
  assert.equal(codexPrefs.backend, 'codex');
  assert.equal(codexPrefs.prefs.profile, 'sol');
  assert.equal(codexPrefs.prefs.reasoningEffort, 'high');
  assert.equal(dshPrefs.ok, true, dshPrefs.error);
  assert.equal(dshPrefs.backend, 'dsh');
  assert.equal(dshPrefs.prefs.tier, 'flash');
  assert.equal(dshPrefs.prefs.effort, 'low');

  const real = await getStatus(query, realOptions);
  assert.equal(real.backends.codex.available, true, real.backends.codex.error);
  assert.equal(real.backends.dsh.available, true, real.backends.dsh.error);
  assert.deepEqual(real.backends.codex.prefs, codexPrefs.prefs);
  assert.deepEqual(real.backends.codex.profiles, codexPrefs.profiles);
  assert.deepEqual(real.backends.codex.models, codexPrefs.models);
  assert.deepEqual(real.backends.dsh.prefs, dshPrefs.prefs);
  assert.deepEqual(real.backends.dsh.tiers, dshPrefs.tiers);
  assert.deepEqual(real.backends.codex.quota, []);
  assert.equal(real.backends.dsh.authMode, 'Desktop');
  assert.equal(real.backends.dsh.balance, null);
  assert.equal(real.coordinator, null);
  assert.deepEqual(real.board, []);
  assert.deepEqual(real.allBoardPosts, []);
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

console.log('[PASS] Workers Hub status, board deduplication, preference routing, failure isolation, and real sibling imports');
