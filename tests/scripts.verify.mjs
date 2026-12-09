#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
assert.equal(args[args.indexOf(codex ? '-a' : '--approval-policy') + 1], 'never');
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
  assert.match(install, /--with-rules.*\/swarm.*1x/);
  assert.match(install, /bash scripts\/doctor\.sh --smoke/);
  assertLinks(pluginNames, plugins, join(repo, 'plugins'));
  assert.equal(existsSync(rules), false);
  assert.equal((run('install').match(/Already installed/g) ?? []).length, pluginNames.length);

  const staticMissing = run('doctor');
  assert.match(staticMissing, /OK +Plugin workers-hub: installed from this checkout/);
  assert.match(staticMissing, /WARN Antigravity config: missing/);
  assert.match(staticMissing, /WARN Rule worker-swarm-routing\.md: missing;.*--with-rules/);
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
  writeFileSync(join(override.AGY_PLUGINS_DIR, 'dsh-worker', 'plugin.json'), 'modified');
  assert.match(run('install', ['--copy', '--with-rules'], 1, override), /refusing to overwrite.*dsh-worker/);
  const ruleDir = join(override.AGY_RULES_DIR, 'no-custom-agents.md');
  rmSync(ruleDir);
  mkdirSync(ruleDir);
  mkdirSync(join(override.AGY_PLUGINS_DIR, 'personal-plugin'));
  run('uninstall', ['--with-rules'], 0, override);
  assert.deepEqual(readdirSync(override.AGY_PLUGINS_DIR), ['personal-plugin']);
  assert.deepEqual(readdirSync(override.AGY_RULES_DIR), ['no-custom-agents.md']);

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
