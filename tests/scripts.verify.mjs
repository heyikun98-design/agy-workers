#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const root = mkdtempSync(join(tmpdir(), 'agy-scripts-verify-'));
const home = join(root, 'test home');
const plugins = join(home, '.gemini/config/plugins');
const rules = join(home, '.gemini/config/rules');
const config = join(home, '.gemini/config/config.json');
const ruleSource = join(repo, 'examples/rules');
const temp = join(root, 'smoke temp');
const mockDir = join(root, 'mock bin');
const calls = join(root, 'calls');
const missing = join(root, 'missing-bin');
const pluginNames = ['codex-worker', 'dsh-worker', 'workers-hub'];
const ruleNames = ['worker-swarm-routing.md', 'no-custom-agents.md', 'worker-delegation-hygiene.md'];
const env = {
  ...process.env,
  AGY_WORKERS_NO_UPDATE_CHECK: '1',
  HOME: home,
  PATH: `${mockDir}:${process.env.PATH}`,
  TMPDIR: temp,
  AGY_PLUGINS_DIR: '',
  AGY_RULES_DIR: '',
  AGY_CONFIG_FILE: '',
  CODEX_HOME: join(home, '.codex'),
  DSH_HOME: join(home, '.dsh'),
  CODEX_STATE_FILE: join(home, 'codex-state.json'),
  DSH_STATE_FILE: join(home, 'dsh-state.json'),
  CODEX_BIN: 'mock bin/fake-codex',
  DSH_BIN: 'fake-dsh',
  CODEX_SANDBOX_EXEC_BIN: '/usr/bin/true',
  DSH_PATCH_PATH: '',
  DSH_USE_ENV_AUTH: '1',
  DEEPSEEK_API_KEY: '',
  DEEPSEEK_BASE_URL: '',
  MOCK_CALLS: calls,
  MOCK_RESULT: 'pass',
};

function run(script, args = [], expected = 0, overrides = {}) {
  const { status, stdout, stderr, error } = spawnSync(
    'bash', [join(repo, 'scripts', `${script}.sh`), ...args],
    { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 10000 },
  );
  assert.ifError(error);
  const output = stdout + stderr;
  assert.equal(status, expected, `${script} ${args.join(' ')}\n${output}`);
  return output;
}

function assertLinks(names, targetDir, sourceDir) {
  for (const name of names) {
    const target = join(targetDir, name);
    assert.equal(lstatSync(target).isSymbolicLink(), true, target);
    assert.equal(realpathSync(target), realpathSync(join(sourceDir, name)));
  }
}

const mock = String.raw`#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const codex = process.argv[1].endsWith('fake-codex');
const name = codex ? 'codex' : 'dsh';
const args = process.argv.slice(2);
const flag = codex ? '--sandbox' : '--permission-mode';
assert.ok(args.includes(flag));
assert.equal(args[args.indexOf(flag) + 1], 'read-only');
if (codex) {
  assert.equal(args[0], 'exec');
  assert.ok(args.some((a, i) => a === '-c' && args[i + 1] === 'approval_policy="never"'));
} else {
  assert.equal(args[args.indexOf('--approval-policy') + 1], 'never');
}
assert.ok(args.includes('--json'));
assert.equal(args.at(-1), '-');
if (codex) {
  assert.ok(args.includes('--skip-git-repo-check'));
  assert.ok(!args.includes('-p'));
}
assert.match(fs.readFileSync(0, 'utf8'), /Do not use tools.*status: PASS/);
assert.equal(process.cwd(), fs.realpathSync(path.join(process.env.TMPDIR, 'workspace')));
assert.deepEqual(fs.readdirSync(process.cwd()), []);
const stateFile = process.env[codex ? 'CODEX_STATE_FILE' : 'DSH_STATE_FILE'];
assert.equal(path.dirname(stateFile), process.env.TMPDIR);
assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).tasks[0].status, 'running');
fs.appendFileSync(process.env.MOCK_CALLS, name + '\n');
const result = process.env.MOCK_RESULT;
if (result === 'auth') {
  console.error('401 Unauthorized account');
  process.exit(1);
}
if (result === 'quota') {
  console.error('429 Too many requests');
  process.exit(1);
}
if (result === 'stderr-pass') {
  console.error('status: PASS');
  process.exit(0);
}
if (result === 'write') fs.writeFileSync('.unexpected', 'test');
const text = ({ blocked: 'status: BLOCKED', mixed: 'status: BLOCKED\nstatus: PASS', invalid: 'status: PASSING' })[result] || 'status: PASS';
console.log(JSON.stringify(codex ? {type: 'item.completed', item: {type: 'agent_message', text}} : {type: 'final', text}));
if (result === 'exit') process.exit(1);
`;

try {
  mkdirSync(mockDir);
  mkdirSync(temp);
  for (const name of ['fake-codex', 'fake-dsh']) {
    writeFileSync(join(mockDir, name), mock, { mode: 0o755 });
  }
  const nested = join(mockDir, 'nested-seatbelt');
  writeFileSync(nested, '#!/bin/sh\nexit 71\n', { mode: 0o755 });

  assert.match(run('install', ['--help']), /--with-rules/);
  assert.match(run('install', ['--with-rules', '--dry-run']), /Would symlink .*worker-delegation-hygiene\.md/);
  assert.match(run('install', ['--dry-run', '--copy', '--with-rules']), /Would copy .*no-custom-agents\.md/);
  assert.equal(existsSync(home), false);
  const install = run('install');
  assert.match(install, /Customizations → Installed/);
  assert.match(install, /--with-rules.*\/teamwork.*1x/);
  assert.match(install, /bash scripts\/doctor\.sh --smoke/);
  assertLinks(pluginNames, plugins, join(repo, 'plugins'));
  assert.equal(existsSync(rules), false);
  assert.equal((run('install').match(/Already installed/g) ?? []).length, pluginNames.length);

  // Exercise direct startup through the actual installer links. Import-only tests skip the SDK.
  const appData = join(home, 'app data');
  for (const [sdkRoot, absolute] of [[join(home, '.gemini/config'), false], [join(appData, 'lib'), true]]) {
    const sdk = join(sdkRoot, 'node_modules', 'sidecar_sdk');
    mkdirSync(sdk, { recursive: true });
    writeFileSync(join(sdk, 'index.mjs'), `
      export class Response {}
      export class SidecarApp {
        page() {}
        api() {}
        run() { console.log('sidecar started'); }
      }
    `);
    for (const name of pluginNames) {
      const cwd = join(plugins, name, 'sidecars', name === 'workers-hub' ? 'hub' : name.replace('-worker', ''));
      const { command, args } = JSON.parse(readFileSync(join(cwd, 'sidecar.json'), 'utf8'));
      assert.equal(command, 'node');
      const result = spawnSync(process.execPath, absolute ? [join(cwd, args[0])] : args, {
        cwd, env: { ...env, NODE_OPTIONS: '', NODE_PATH: '', ANTIGRAVITY_APP_DATA_DIR: appData },
        encoding: 'utf8', timeout: 5000,
      });
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      assert.equal(result.stdout.trim(), 'sidecar started', name);
    }
    rmSync(sdk, { recursive: true });
  }

  const staticMissing = run('doctor');
  assert.match(staticMissing, /OK +Plugin workers-hub: installed from this checkout/);
  assert.match(staticMissing, /WARN Antigravity config: missing/);
  assert.match(staticMissing, /WARN Rule worker-swarm-routing\.md: missing;.*--with-rules.*\/teamwork/);
  assert.match(staticMissing, /INFO Rule no-custom-agents\.md: optional rule missing/);
  assert.match(staticMissing, /INFO Rule worker-delegation-hygiene\.md: optional rule missing/);
  assert.match(staticMissing, /Optional Codex profiles: none/);

  rmSync(join(plugins, 'workers-hub'));
  assert.match(run('doctor'), /WARN Plugin workers-hub: optional plugin missing/);
  run('install', ['--with-rules']);
  assertLinks(ruleNames, rules, ruleSource);
  assert.equal((run('install', ['--with-rules']).match(/Already installed/g) ?? []).length, pluginNames.length + ruleNames.length);
  writeFileSync(config, JSON.stringify({ plugins: {
    'codex-worker': { enabled: true }, 'dsh-worker': { enabled: 'true' },
  } }));
  const staticMixed = run('doctor');
  assert.match(staticMixed, /OK +Antigravity plugin codex-worker: enabled/);
  assert.match(staticMixed, /WARN Antigravity plugin dsh-worker: enable it under Customizations → Installed/);
  for (const name of ruleNames) assert.ok(staticMixed.includes(`Rule ${name}: installed`));

  const customConfig = join(root, 'custom config.json');
  writeFileSync(customConfig, JSON.stringify({ plugins: Object.fromEntries(
    pluginNames.map(name => [name, { enabled: true }]),
  ) }));
  assert.match(run('doctor', [], 0, { AGY_CONFIG_FILE: customConfig }), /OK +Antigravity plugin dsh-worker: enabled/);
  writeFileSync(config, '{invalid');
  assert.match(run('doctor'), /WARN Antigravity config: could not read JSON/);
  assert.match(run('doctor', ['-h']), /--engine auto\|codex\|dsh\|all/);
  for (const args of [['--unknown'], ['--engine'], ['--engine', 'invalid']]) run('doctor', args, 2);

  for (const [args, expected, overrides] of [
    [['--smoke'], 'codex\ndsh\n', {}],
    [['--smoke', '--engine', 'all'], 'codex\ndsh\n', {}],
    [['--smoke'], 'dsh\n', { CODEX_BIN: missing }],
    [['--smoke', '--engine', 'codex'], 'codex\n', {}],
    [['--smoke', '--engine', 'dsh'], 'dsh\n', {}],
  ]) {
    writeFileSync(calls, '');
    const output = run('doctor', args, 0, overrides);
    assert.equal(readFileSync(calls, 'utf8'), expected);
    for (const name of expected.trim().split('\n')) assert.match(output, new RegExp(`OK +Smoke ${name}: status: PASS`));
  }
  writeFileSync(calls, '');
  assert.match(run('doctor', ['--smoke', '--engine', 'all'], 1, { DSH_BIN: missing }), /FAIL Smoke dsh: requested CLI is unavailable/);
  assert.match(run('doctor', ['--smoke'], 1, { CODEX_BIN: missing, DSH_BIN: missing }), /FAIL No executable Codex or dsh CLI/);
  assert.match(run('doctor', ['--smoke'], 1, { AGY_PLUGINS_DIR: join(root, 'uninstalled') }), /FAIL Plugin codex-worker: missing/);
  assert.match(run('doctor', ['--smoke', '--engine', 'codex'], 1, { CODEX_SANDBOX_EXEC_BIN: nested }), /FAIL Smoke codex:.*macOS Seatbelt.*exit 71/);
  assert.equal(readFileSync(calls, 'utf8'), '');

  for (const [result, reason] of [
    ['blocked', /reported BLOCKED/], ['mixed', /reported BLOCKED/],
    ['invalid', /required YAML receipt/], ['stderr-pass', /required YAML receipt/],
    ['auth', /authentication failed/], ['quota', /quota or rate limit/],
    ['exit', /dispatcher exited 1/], ['write', /changed the smoke workspace/],
  ]) {
    assert.match(run('doctor', ['--smoke', '--engine', 'dsh'], 1, { MOCK_RESULT: result }), reason);
  }
  assert.deepEqual(readdirSync(temp), []);
  for (const name of ['CODEX_HOME', 'DSH_HOME', 'CODEX_STATE_FILE', 'DSH_STATE_FILE']) {
    assert.equal(existsSync(env[name]), false, env[name]);
  }

  const alias = join(root, 'protected alias');
  mkdirSync(env.CODEX_HOME);
  symlinkSync(env.CODEX_HOME, alias);
  for (const dir of [ruleSource, join(ruleSource, 'child'), join(repo, 'examples'), alias, join(env.DSH_HOME, 'child'), home, '/']) {
    assert.match(run('uninstall', ['--with-rules'], 1, { AGY_RULES_DIR: dir }), /Refusing unsafe rule directory/);
    assertLinks(pluginNames, plugins, join(repo, 'plugins'));
  }
  assert.match(run('uninstall', [], 1, { AGY_PLUGINS_DIR: join(repo, 'plugins') }), /Refusing unsafe plugin directory/);
  assert.match(run('uninstall', ['--dry-run', '--with-rules']), /Would remove .*worker-swarm-routing\.md/);
  assertLinks(pluginNames, plugins, join(repo, 'plugins'));
  assertLinks(ruleNames, rules, ruleSource);
  assert.match(run('uninstall'), /Rules were kept.*--with-rules/);
  assert.deepEqual(readdirSync(plugins), []);
  assertLinks(ruleNames, rules, ruleSource);
  writeFileSync(join(rules, 'personal.md'), 'custom rule');
  run('uninstall', ['--with-rules']);
  assert.deepEqual(readdirSync(rules), ['personal.md']);

  const override = { AGY_PLUGINS_DIR: join(root, 'copied plugins'), AGY_RULES_DIR: join(root, 'copied rules') };
  run('install', ['--copy', '--with-rules'], 0, override);
  for (const name of pluginNames) assert.equal(lstatSync(join(override.AGY_PLUGINS_DIR, name)).isDirectory(), true);
  for (const name of ruleNames) {
    const target = join(override.AGY_RULES_DIR, name);
    assert.equal(lstatSync(target).isFile(), true);
    assert.deepEqual(readFileSync(target), readFileSync(join(ruleSource, name)));
  }
  assert.equal((run('install', ['--copy', '--with-rules'], 0, override).match(/Already installed/g) ?? []).length, pluginNames.length + ruleNames.length);
  // Fresh local cache: no GitHub traffic, independent of the source checkout's git config.
  const updateCache = join(root, 'update-cache.json');
  writeFileSync(updateCache, JSON.stringify({ checkedAt: Date.now(), latestVersion: '99.0.0', releaseUrl: 'https://example.test/release', source: 'release' }));
  const updateEnv = { ...override, AGY_WORKERS_NO_UPDATE_CHECK: '', AGY_WORKERS_UPDATE_CHECK: '1',
    AGY_WORKERS_CONFIG_DIR: join(root, 'update-config'), AGY_WORKERS_UPDATE_CACHE_FILE: updateCache };
  const installed = JSON.parse(readFileSync(join(override.AGY_PLUGINS_DIR, 'codex-worker', 'plugin.json'), 'utf8'));
  const updateLine = () => run('doctor', [], 0, updateEnv).split('\n').find(line => line.startsWith('INFO Update:'));
  const updateSuffix = 'Run: git pull && bash scripts/install.sh --copy (https://example.test/release)';
  assert.equal(updateLine(), `INFO Update: agy-workers v99.0.0 is available (installed v${installed.version}). ${updateSuffix}`);
  writeFileSync(updateCache, JSON.stringify({ checkedAt: Date.now(), latestVersion: '99.0.0-beta.1', releaseUrl: 'https://example.test/release', source: 'release' }));
  assert.equal(updateLine(), `INFO Update: agy-workers v99.0.0-beta.1 (beta, optional) is available (installed v${installed.version}). ${updateSuffix}`);
  assert.doesNotMatch(run('doctor', [], 0, { ...updateEnv, AGY_WORKERS_NO_UPDATE_CHECK: '1' }), /INFO Update:/);
  assert.doesNotMatch(run('doctor', ['--no-update-check'], 0, updateEnv), /INFO Update:/);
  writeFileSync(join(override.AGY_PLUGINS_DIR, 'dsh-worker', 'plugin.json'), 'modified');
  assert.match(run('install', ['--copy', '--with-rules'], 1, override), /refusing to overwrite.*dsh-worker/);
  const ruleDir = join(override.AGY_RULES_DIR, 'no-custom-agents.md');
  rmSync(ruleDir);
  mkdirSync(ruleDir);
  mkdirSync(join(override.AGY_PLUGINS_DIR, 'personal-plugin'));
  run('uninstall', ['--with-rules'], 0, override);
  assert.deepEqual(readdirSync(override.AGY_PLUGINS_DIR), ['personal-plugin']);
  assert.deepEqual(readdirSync(override.AGY_RULES_DIR), ['no-custom-agents.md']);

  // Runtime smoke for a self-contained --copy install in an isolated HOME.
  const runtimeHome = join(root, 'runtime home');
  const runtimePlugins = join(runtimeHome, '.gemini', 'config', 'plugins');
  const runtimeRules = join(runtimeHome, '.gemini', 'config', 'rules');
  const runtimeCwd = join(root, 'runtime cwd');
  mkdirSync(runtimeCwd);
  const runtimeEnv = {
    HOME: runtimeHome,
    AGY_PLUGINS_DIR: runtimePlugins,
    AGY_RULES_DIR: runtimeRules,
    AGY_WORKERS_HUB_CODEX_SIDECAR: '',
    AGY_WORKERS_HUB_DSH_SIDECAR: '',
  };
  assert.match(run('install', ['--copy'], 0, runtimeEnv), /Copied codex-worker/);
  const runtimeWorkerEnv = { ...env, ...runtimeEnv };
  const assertNoSymlinks = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      assert.equal(lstatSync(target).isSymbolicLink(), false, `${target} must be a copy, not a symlink`);
      if (entry.isDirectory()) assertNoSymlinks(target);
    }
  };
  for (const name of pluginNames) {
    assert.equal(lstatSync(join(runtimePlugins, name)).isDirectory(), true);
    assertNoSymlinks(join(runtimePlugins, name));
  }

  // Run a locally authored contract through copied plugins with no repository fixtures.
  const contractWorkspace = join(root, 'contract workspace');
  mkdirSync(contractWorkspace);
  const checker = join(contractWorkspace, 'checker.mjs');
  writeFileSync(checker, "import { readFileSync } from 'node:fs'; if (readFileSync('input.txt', 'utf8') !== 'expected') process.exit(1);\n");
  writeFileSync(join(contractWorkspace, 'input.txt'), 'expected');
  const contractPath = join(contractWorkspace, 'contract.json');
  writeFileSync(contractPath, JSON.stringify({ version: 1, goalId: 'copy-install', inputs: ['input.txt'], checks: [{
    id: 'check', kind: 'local', required: true, checkerId: 'copy-test',
    runner: { type: 'node_script', entry: 'checker.mjs', entrySha256: createHash('sha256').update(readFileSync(checker)).digest('hex'), args: [], expectExitCode: 0 },
  }] }));
  function verifyCopiedPlugin(pluginDir, engine, isolatedHome, conversation) {
    const engineEnv = { ...env, ...runtimeEnv, HOME: isolatedHome, CODEX_HOME: join(isolatedHome, '.codex'), DSH_HOME: join(isolatedHome, '.dsh'), CODEX_SWARM_ROOT: join(isolatedHome, '.codex', 'swarms'), DSH_SWARM_ROOT: join(isolatedHome, '.dsh', 'swarms'), ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_PROJECT_ID: '', ANTIGRAVITY_SOURCE_METADATA: '{}' };
    const dispatch = join(pluginDir, 'bin', `${engine}-dispatch.mjs`);
    const command = (...args) => {
      const result = spawnSync(process.execPath, [dispatch, 'swarm', ...args], { cwd: contractWorkspace, env: engineEnv, encoding: 'utf8', timeout: 15000 });
      assert.equal(result.status, 0, `${engine} ${args.join(' ')}: ${result.stdout}${result.stderr}`);
      return result.stdout;
    };
    command('init', '--cwd', contractWorkspace, '--swarm', 'copy-test', '--conversation', conversation, '--contract', contractPath);
    command('verify', '--swarm', 'copy-test', '--check', 'check');
    assert.match(command('status', '--swarm', 'copy-test'), /State: VERIFIED \(1\/1\)/);
  }
  for (const engine of ['codex', 'dsh']) {
    const isolatedHome = join(root, `single-${engine}-home`);
    const isolatedPlugins = join(isolatedHome, '.gemini', 'config', 'plugins');
    mkdirSync(isolatedPlugins, { recursive: true });
    const pluginDir = join(isolatedPlugins, `${engine}-worker`);
    cpSync(join(repo, 'plugins', `${engine}-worker`), pluginDir, { recursive: true });
    assert.deepEqual(readdirSync(isolatedPlugins), [`${engine}-worker`]);
    assertNoSymlinks(pluginDir);
    verifyCopiedPlugin(pluginDir, engine, isolatedHome, `single-${engine}`);
  }
  for (const engine of ['codex', 'dsh']) verifyCopiedPlugin(join(runtimePlugins, `${engine}-worker`), engine, runtimeHome, 'copied-hub');
  const copiedHubEntry = pathToFileURL(join(runtimePlugins, 'workers-hub', 'sidecars', 'hub', 'main.mjs')).href;
  const copiedHubScript = `
const { getStatus } = await import(${JSON.stringify(copiedHubEntry)});
const status = await getStatus({ conversationId: 'copied-hub' }, {
  codex: { codexHome: ${JSON.stringify(join(runtimeHome, '.codex'))}, appDataDirs: [] },
  dsh: { dshHome: ${JSON.stringify(join(runtimeHome, '.dsh'))}, appDataDirs: [], apiKey: null }, timeoutMs: 5000,
});
console.log(JSON.stringify(status.backends));`;
  const copiedHub = spawnSync(process.execPath, ['--input-type=module', '-e', copiedHubScript], { cwd: runtimeCwd, env: { ...runtimeWorkerEnv, CODEX_HOME: join(runtimeHome, '.codex'), DSH_HOME: join(runtimeHome, '.dsh') }, encoding: 'utf8', timeout: 15000 });
  assert.equal(copiedHub.status, 0, `${copiedHub.stdout}${copiedHub.stderr}`);
  const copiedBackends = JSON.parse(copiedHub.stdout);
  for (const engine of ['codex', 'dsh']) {
    assert.equal(copiedBackends[engine].available, true);
    assert.equal(copiedBackends[engine].swarm.verification.state, 'VERIFIED');
    assert.equal(copiedBackends[engine].swarm.verification.verifiedCount, 1);
  }

  // Copied dispatchers must print help without the source checkout on disk.
  for (const [name, dispatchName] of [['codex-worker', 'codex-dispatch.mjs'], ['dsh-worker', 'dsh-dispatch.mjs']]) {
    for (const args of [['--help'], ['swarm', '--help']]) {
      const help = spawnSync(process.execPath, [join(runtimePlugins, name, 'bin', dispatchName), ...args], {
        cwd: runtimeCwd, env: runtimeWorkerEnv, encoding: 'utf8', timeout: 15000,
      });
      assert.equal(help.status, 0, `${name} ${args.join(' ')}\n${help.stdout}${help.stderr}`);
      assert.match(help.stdout, new RegExp(`Usage: ${dispatchName}`));
    }
  }

  // Copied sidecars must import and expose their API from the copied tree only.
  const sidecarEntries = ['codex-worker', 'dsh-worker'].map(name => pathToFileURL(
    join(runtimePlugins, name, 'sidecars', name.replace('-worker', ''), 'main.mjs'),
  ).href);
  const importScript = `
import os from 'node:os';
const entries = ${JSON.stringify(sidecarEntries)};
for (const entry of entries) {
  const mod = await import(entry);
  if (typeof mod.getStatus !== 'function' || typeof mod.updatePrefs !== 'function') {
    throw new Error('missing sidecar exports: ' + entry);
  }
}
console.log(JSON.stringify({ home: os.homedir(), count: entries.length }));
`;
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', importScript], {
    cwd: runtimeCwd, env: runtimeWorkerEnv, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(imported.status, 0, `${imported.stdout}${imported.stderr}`);
  const importedResult = JSON.parse(imported.stdout.trim());
  assert.equal(importedResult.home, runtimeHome);
  assert.equal(importedResult.count, sidecarEntries.length);

  // A missing sibling must resolve to "not installed", never to the host user's real home.
  rmSync(join(runtimePlugins, 'codex-worker'), { recursive: true, force: true });
  const hubEntry = pathToFileURL(join(runtimePlugins, 'workers-hub', 'sidecars', 'hub', 'main.mjs')).href;
  const hubScript = `
import os from 'node:os';
const { getStatus } = await import(${JSON.stringify(hubEntry)});
const status = await getStatus({ conversationId: 'missing-sibling' }, {
  codex: { codexHome: ${JSON.stringify(join(runtimeHome, '.codex'))}, appDataDirs: [] },
  dsh: { dshHome: ${JSON.stringify(join(runtimeHome, '.dsh'))}, appDataDirs: [], apiKey: null },
  timeoutMs: 5000,
});
console.log(JSON.stringify({
  home: os.homedir(),
  codex: status.backends.codex,
  dshAvailable: status.backends.dsh.available,
  board: status.board,
}));
`;
  const hubSmoke = spawnSync(process.execPath, ['--input-type=module', '-e', hubScript], {
    cwd: runtimeCwd, env: runtimeWorkerEnv, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(hubSmoke.status, 0, `${hubSmoke.stdout}${hubSmoke.stderr}`);
  const hubResult = JSON.parse(hubSmoke.stdout.trim());
  assert.equal(hubResult.home, runtimeHome);
  assert.deepEqual(hubResult.codex, { available: false, error: 'not installed' });
  assert.equal(hubResult.dshAvailable, true);
  assert.deepEqual(hubResult.board, []);

  const conflict = join(rules, ruleNames.at(-1));
  symlinkSync(join(root, 'not-found'), conflict);
  assert.match(run('install', ['--with-rules'], 1), /refusing to overwrite.*worker-delegation-hygiene\.md/);
  assert.deepEqual(readdirSync(plugins), []);
  assert.equal(existsSync(join(rules, ruleNames[0])), false);
  const pluginConflict = join(plugins, 'dsh-worker');
  writeFileSync(pluginConflict, 'keep this');
  assert.match(run('install', [], 1), /refusing to overwrite.*dsh-worker/);
  assert.equal(existsSync(join(plugins, 'codex-worker')), false);
  assert.equal(readFileSync(pluginConflict, 'utf8'), 'keep this');
  assert.match(run('install', ['--with-rules'], 1, { ...override, AGY_RULES_DIR: pluginConflict }), /installation directory is blocked/);
  assert.deepEqual(readdirSync(override.AGY_PLUGINS_DIR), ['personal-plugin']);

  console.log('[PASS] install, uninstall, doctor, and read-only smoke checks');
} finally {
  rmSync(root, { recursive: true, force: true });
}
