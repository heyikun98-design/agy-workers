#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseSemver, compareSemver, resolveConfigDir, resolveCachePath, resolveNoCheckMarker,
  detectSuppression, fetchLatestVersion, getUpdateStatus, dismissUpdateVersion,
  CACHE_TTL_MS, FAILURE_COOLDOWN_MS, CHANGELOG_URL, RELEASE_API_URL, MANIFEST_RAW_URL,
} from '../plugins/codex-worker/lib/update-check.mjs';

const root = mkdtempSync(join(tmpdir(), 'agy-update-verify-'));
const pluginRoot = join(root, 'copy');
const cacheFile = join(root, 'state', 'cache.json');
const env = { PATH: process.env.PATH, HOME: root, AGY_WORKERS_CONFIG_DIR: join(root, 'config'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'no-gitconfig') };
const opts = { env, homeDir: root, cacheFile };
const write = value => { mkdirSync(join(root, 'state'), { recursive: true }); writeFileSync(cacheFile, JSON.stringify(value)); };
const read = () => JSON.parse(readFileSync(cacheFile, 'utf8'));
const response = data => ({ ok: true, json: async () => data });
const remote = (release = '2.0.0', manifest = '2.0.0') => async url => response(url.includes('releases')
  ? { tag_name: release, html_url: 'https://example.test/release' } : { version: manifest });
const offline = async () => { throw new Error('offline'); };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

try {
  mkdirSync(pluginRoot);
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'codex-worker', version: '1.0.0' }));
  assert.deepEqual(parseSemver('v1.2.3-alpha.1+build.2'), { major: 1, minor: 2, patch: 3, prerelease: 'alpha.1', normalized: '1.2.3-alpha.1' });
  assert.equal(parseSemver('1.2.3').prerelease, '');
  for (const value of [null, 123, {}, '', '1.2', '1.2.3.4', '01.2.3', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-a..b', '1.2.3+', '1.2.3-α', ' 1.2.3', '1.2.3\n', '9007199254740992.0.0']) assert.equal(parseSemver(value), null, String(value));
  const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.1.0', '2.0.0'];
  for (let i = 1; i < ordered.length; i++) {
    assert.equal(compareSemver(ordered[i - 1], ordered[i]), -1);
    assert.equal(compareSemver(ordered[i], ordered[i - 1]), 1);
  }
  assert.equal(compareSemver('1.0.0-99999999999999999999', '1.0.0-99999999999999999998'), 1);
  assert.equal(compareSemver('v1.0.0+x', '1.0.0+y'), 0);
  assert.equal(compareSemver('invalid', '1.0.0'), null);
  assert.equal(compareSemver('1.0.0', 'invalid'), null);
  assert.equal(resolveConfigDir({ env: {}, homeDir: root }), join(root, '.config/agy-workers'));
  assert.equal(resolveConfigDir({ env: { XDG_CONFIG_HOME: root } }), join(root, 'agy-workers'));
  assert.equal(resolveConfigDir(opts), env.AGY_WORKERS_CONFIG_DIR);
  assert.equal(resolveCachePath({ ...opts, env: { ...env, AGY_WORKERS_UPDATE_CACHE_FILE: 'env-cache' } }), cacheFile);
  assert.equal(resolveCachePath({ env: { AGY_WORKERS_UPDATE_CACHE_FILE: 'env-cache' } }), 'env-cache');
  assert.equal(resolveCachePath({ env, homeDir: root }), join(env.AGY_WORKERS_CONFIG_DIR, 'update-check.json'));

  for (const [release, manifest, latestVersion, source] of [
    ['v2.0.0', '3.0.0', '3.0.0', 'manifest'], ['3.0.0', '2.0.0', '3.0.0', 'release'],
    ['2.0.0', '2.0.0', '2.0.0', 'release'], ['2.0.0-rc.1', '2.0.0', '2.0.0', 'manifest'],
    ['bad', '2.0.0', '2.0.0', 'manifest'], ['2.0.0', 'bad', '2.0.0', 'release'],
  ]) {
    const result = await fetchLatestVersion({ pluginName: 'codex-worker', env: {}, fetchImpl: remote(release, manifest) });
    assert.equal(result.latestVersion, latestVersion); assert.equal(result.source, source);
    assert.equal(result.releaseUrl, source === 'release' ? 'https://example.test/release' : CHANGELOG_URL);
  }
  for (const status of [403, 404]) {
    for (const failedSource of ['release', 'manifest']) {
      const result = await fetchLatestVersion({ pluginName: 'codex-worker', fetchImpl: async url =>
        url.includes('releases') === (failedSource === 'release') ? { ok: false, status } : remote()(url) });
      assert.equal(result.source, failedSource === 'release' ? 'manifest' : 'release');
    }
  }
  for (const fetchImpl of [offline, async () => response({}), async () => ({ ok: true, json: async () => { throw Error(); } })]) {
    assert.equal(await fetchLatestVersion({ fetchImpl }), null);
  }
  assert.equal((await fetchLatestVersion({ fetchImpl: async url => url.includes('releases')
    ? response({ tag_name: '9.0.0', html_url: 'javascript:bad' }) : response({ version: '2.0.0' }) })).source, 'manifest');
  const seen = [];
  await fetchLatestVersion({ pluginName: 'codex-worker', env: {}, fetchImpl: async url => { seen.push(url); return response({}); } });
  assert.deepEqual(seen, [RELEASE_API_URL, MANIFEST_RAW_URL('codex-worker')]);
  for (const explicit of [false, true]) {
    seen.length = 0;
    await fetchLatestVersion({ env: { AGY_WORKERS_UPDATE_RELEASE_URL: 'env-release', AGY_WORKERS_UPDATE_MANIFEST_URL: 'env-manifest' },
      ...(explicit ? { releaseUrl: 'release', manifestUrl: 'manifest' } : {}),
      fetchImpl: async url => { seen.push(url); return response({}); } });
    assert.deepEqual(seen, explicit ? ['release', 'manifest'] : ['env-release', 'env-manifest']);
  }
  let signals = [];
  assert.equal(await fetchLatestVersion({ timeoutMs: 15, fetchImpl: (_, { signal }) => { signals.push(signal); return new Promise(() => {}); } }), null);
  assert.equal(signals.length, 2); assert.ok(signals.every(signal => signal.aborted));

  for (const [key, values] of Object.entries({ AGY_WORKERS_NO_UPDATE_CHECK: ['1', 'TRUE', 'yes'], AGY_WORKERS_UPDATE_CHECK: ['0', 'FALSE', 'no'] })) {
    for (const value of values) {
      let gitCalls = 0;
      const options = { ...opts, env: { ...env, [key]: value }, pluginRoot,
        gitExec() { gitCalls++; throw Error('must not run git'); } };
      assert.deepEqual(detectSuppression(options), { suppressed: true, reason: 'env_opt_out', isGitCheckout: false });
      assert.equal(gitCalls, 0);
      assert.equal(await getUpdateStatus(pluginRoot, { ...options, fetchImpl: offline }), null);
    }
  }
  mkdirSync(env.AGY_WORKERS_CONFIG_DIR);
  writeFileSync(resolveNoCheckMarker(opts), '');
  assert.equal(detectSuppression({ ...opts, pluginRoot }).reason, 'marker_file');
  rmSync(resolveNoCheckMarker(opts));
  assert.deepEqual(detectSuppression({ ...opts, pluginRoot }), { suppressed: false, reason: '', isGitCheckout: false });
  const clone = join(root, 'clone'); mkdirSync(clone);
  git(clone, 'init', '-b', 'main');
  git(clone, 'config', 'user.name', 'Test'); git(clone, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(clone, 'plugin.json'), readFileSync(join(pluginRoot, 'plugin.json')));
  git(clone, 'add', '.'); git(clone, 'commit', '-m', 'initial');
  git(clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const link = join(root, 'symlink'); symlinkSync(clone, link);
  assert.deepEqual(detectSuppression({ ...opts, pluginRoot: link }), { suppressed: false, reason: '', isGitCheckout: true });
  git(clone, 'config', 'agy-workers.updateCheck', 'false');
  assert.equal(detectSuppression({ ...opts, pluginRoot: link }).reason, 'git_config');
  git(clone, 'config', 'agy-workers.updateCheck', '0');
  assert.equal(detectSuppression({ ...opts, pluginRoot: link }).reason, 'git_config');
  git(clone, 'config', '--unset', 'agy-workers.updateCheck');
  git(clone, 'commit', '--allow-empty', '-m', 'ahead');
  assert.equal(detectSuppression({ ...opts, pluginRoot: link }).reason, 'local_ahead');
  git(clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(clone, 'config', 'branch.main.remote', '.'); git(clone, 'config', 'branch.main.merge', 'refs/remotes/origin/main');
  assert.equal(detectSuppression({ ...opts, pluginRoot: link }).suppressed, false);
  git(clone, 'commit', '--allow-empty', '-m', 'upstream ahead');
  assert.equal(detectSuppression({ ...opts, pluginRoot: link }).reason, 'local_ahead');
  git(clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

  let calls = 0;
  const counted = async url => { calls++; return remote()(url); };
  const now = Date.now();
  write({ checkedAt: now - CACHE_TTL_MS + 1, latestVersion: '2.0.0', releaseUrl: 'http://unsafe' });
  let result = await getUpdateStatus(pluginRoot, { ...opts, now, fetchImpl: counted, awaitCheck: true });
  assert.equal(calls, 0); assert.equal(result.releaseUrl, CHANGELOG_URL);
  assert.equal(result.updateCommand, 'git pull && bash scripts/install.sh --copy');
  assert.equal((await getUpdateStatus(link, { ...opts, now, fetchImpl: counted })).updateCommand, 'git pull');
  write({ checkedAt: now - CACHE_TTL_MS, latestVersion: '1.5.0' });
  result = await getUpdateStatus(pluginRoot, { ...opts, now, fetchImpl: counted, awaitCheck: true });
  assert.equal(calls, 2); assert.equal(result.latestVersion, '2.0.0');
  write({ failedAt: now - FAILURE_COOLDOWN_MS + 1, latestVersion: '2.0.0' });
  await getUpdateStatus(pluginRoot, { ...opts, now, fetchImpl: counted, awaitCheck: true });
  assert.equal(calls, 2);
  write({ failedAt: now - FAILURE_COOLDOWN_MS, latestVersion: '2.0.0' });
  await getUpdateStatus(pluginRoot, { ...opts, now, fetchImpl: counted, awaitCheck: true });
  assert.equal(calls, 4); assert.equal(read().failedAt, undefined);
  write({ latestVersion: '2.0.0', dismissedVersion: '1.5.0' });
  await getUpdateStatus(pluginRoot, { ...opts, fetchImpl: offline, awaitCheck: true });
  assert.ok(read().failedAt >= now); assert.equal(read().latestVersion, '2.0.0'); assert.equal(read().dismissedVersion, '1.5.0');
  for (const version of ['0.9.0', '1.0.0']) {
    write({ checkedAt: now, latestVersion: version });
    assert.equal(await getUpdateStatus(pluginRoot, { ...opts, fetchImpl: counted }), null);
  }
  write({ checkedAt: now, latestVersion: '2.0.0' });
  assert.deepEqual(dismissUpdateVersion('v2.0.0+build', opts), { ok: true, dismissedVersion: '2.0.0' });
  assert.equal(read().checkedAt, now);
  assert.equal(await getUpdateStatus(pluginRoot, opts), null);
  assert.throws(() => dismissUpdateVersion('bad', opts), /Invalid version/);
  write({ ...read(), checkedAt: 0 });
  result = await getUpdateStatus(pluginRoot, { ...opts, awaitCheck: true, fetchImpl: remote('3.0.0', '3.0.0') });
  assert.equal(result.latestVersion, '3.0.0'); assert.equal(read().dismissedVersion, '2.0.0');

  // A pending fetch cannot delay SWR; both callers share one pair of requests.
  write({ latestVersion: '2.0.0' });
  const releases = []; let swrCalls = 0;
  const pendingFetch = url => { swrCalls++; return new Promise(resolve => releases.push(() => resolve(remote('3.0.0', '3.0.0')(url)))); };
  const status = await Promise.race([
    getUpdateStatus(pluginRoot, { ...opts, fetchImpl: pendingFetch }),
    new Promise(resolve => { const timer = setTimeout(() => resolve('blocked'), 200); timer.unref(); }),
  ]);
  assert.equal(status.latestVersion, '2.0.0');
  const waiting = getUpdateStatus(pluginRoot, { ...opts, fetchImpl: pendingFetch, awaitCheck: true });
  assert.equal(swrCalls, 2);
  dismissUpdateVersion('3.0.0', opts);
  for (const release of releases) release();
  assert.equal(await waiting, null); assert.equal(read().dismissedVersion, '3.0.0');
  assert.deepEqual(readdirSync(join(root, 'state')), ['cache.json']);
  assert.equal(await getUpdateStatus(null, { enabled: false }), null);
  assert.equal(await getUpdateStatus(join(root, 'missing'), opts), null);
  writeFileSync(join(pluginRoot, 'plugin.json'), '{invalid');
  assert.equal(await getUpdateStatus(pluginRoot, opts), null);
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'codex-worker', version: 'bad' }));
  assert.equal(await getUpdateStatus(pluginRoot, opts), null);
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'codex-worker', version: '1.0.0' }));
  writeFileSync(cacheFile, '{invalid');
  assert.equal((await getUpdateStatus(pluginRoot, { ...opts, awaitCheck: true, fetchImpl: counted })).latestVersion, '2.0.0');
  assert.equal(await getUpdateStatus(pluginRoot, { ...opts, cacheFile: pluginRoot, awaitCheck: true, fetchImpl: counted }), null);

  // A newer prerelease is offered as an optional beta; dismissal stays scoped to that exact version.
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'codex-worker', version: '0.2.0' }));
  const betaNow = Date.now();
  write({ checkedAt: betaNow, latestVersion: '0.3.0-beta.1', releaseUrl: 'https://example.test/release' });
  result = await getUpdateStatus(pluginRoot, { ...opts, now: betaNow, fetchImpl: offline });
  assert.equal(result.available, true);
  assert.equal(result.currentVersion, '0.2.0');
  assert.equal(result.latestVersion, '0.3.0-beta.1');
  assert.deepEqual(dismissUpdateVersion('0.3.0-beta.1', opts), { ok: true, dismissedVersion: '0.3.0-beta.1' });
  assert.equal(await getUpdateStatus(pluginRoot, { ...opts, now: betaNow, fetchImpl: offline }), null);
  write({ ...read(), latestVersion: '0.3.0-beta.2' });
  result = await getUpdateStatus(pluginRoot, { ...opts, now: betaNow, fetchImpl: offline });
  assert.equal(result.available, true);
  assert.equal(result.latestVersion, '0.3.0-beta.2');
  write({ ...read(), latestVersion: '0.3.0' });
  result = await getUpdateStatus(pluginRoot, { ...opts, now: betaNow, fetchImpl: offline });
  assert.equal(result.available, true);
  assert.equal(result.latestVersion, '0.3.0');

  const entry = fileURLToPath(new URL('../plugins/codex-worker/lib/update-check.mjs', import.meta.url));
  for (const name of ['dsh-worker', 'workers-hub']) assert.deepEqual(readFileSync(entry), readFileSync(new URL(`../plugins/${name}/lib/update-check.mjs`, import.meta.url)));
  write({ checkedAt: Date.now(), latestVersion: '2.0.0', releaseUrl: 'https://example.test/release' });
  const cli = (args = [], extra = {}) => {
    const out = spawnSync(process.execPath, [entry, '--plugin-root', pluginRoot, ...args], {
      env: { ...env, AGY_WORKERS_UPDATE_CACHE_FILE: cacheFile, ...extra }, encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(out.error); assert.equal(out.status, 0); assert.equal(out.stderr, ''); return out.stdout;
  };
  assert.equal(JSON.parse(cli(['--json'])).latestVersion, '2.0.0');
  assert.match(cli(), /Update: agy-workers v2\.0\.0/);
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'codex-worker', version: '0.2.0' }));
  write({ checkedAt: Date.now(), latestVersion: '0.3.0-beta.1', releaseUrl: 'https://example.test/release' });
  assert.match(cli(), /Update: agy-workers v0\.3\.0-beta\.1 \(beta, optional\) is available \(installed v0\.2\.0\)/);
  assert.equal(cli([], { AGY_WORKERS_NO_UPDATE_CHECK: '1' }), '');
  assert.equal(cli(['--json'], { AGY_WORKERS_NO_UPDATE_CHECK: '1' }).trim(), 'null');
  write({});
  assert.equal(cli(['--json', '--timeout', '20'], {
    AGY_WORKERS_UPDATE_RELEASE_URL: 'http://127.0.0.1:1/release', AGY_WORKERS_UPDATE_MANIFEST_URL: 'http://127.0.0.1:1/manifest',
  }).trim(), 'null');
  console.log('[PASS] offline update checks: semver, fetch, suppression, cache, SWR, dismissal, CLI, three identical copies');
} finally { rmSync(root, { recursive: true, force: true }); }
