#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { estimateCostCny, isPeakBeijing, resolveAuthConfig, fetchApiBalance, getStatus, updatePrefs as updateDshPrefs } from '../plugins/dsh-worker/sidecars/dsh/main.mjs';
import { readPrefs as readDshPrefs, writePrefs as writeDshPrefs, readTierCatalog, resolveWorkerSelection as resolveDshSelection } from '../plugins/dsh-worker/lib/prefs.mjs';

const require = createRequire(import.meta.url);
const { Logs } = require('../plugins/codex-worker/lib/logs.cjs');
const CODEX_DISPATCH = fileURLToPath(new URL('../plugins/codex-worker/bin/codex-dispatch.mjs', import.meta.url));
const DSH_DISPATCH = fileURLToPath(new URL('../plugins/dsh-worker/bin/dsh-dispatch.mjs', import.meta.url));
const CODEX_STATUS = fileURLToPath(new URL('../plugins/codex-worker/bin/codex-status.cjs', import.meta.url));
const CODEX_MAIN = fileURLToPath(new URL('../plugins/codex-worker/sidecars/codex/main.mjs', import.meta.url));
const DSH_MAIN = fileURLToPath(new URL('../plugins/dsh-worker/sidecars/dsh/main.mjs', import.meta.url));

function codexConfig(args, key) {
  return args.filter((arg, i) => args[i - 1] === '-c' && arg.startsWith(key + '='));
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env || {}) },
    encoding: 'utf8',
    input: opts.input,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  return {
    code: res.error ? 1 : (res.status ?? 1),
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || '')
  };
}

function runAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}) },
      stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (opts.input !== undefined) child.stdin.end(opts.input);
  });
}

function makeTestRevision(cwd, message) {
  const tree = run('git', ['write-tree'], { cwd });
  assert.equal(tree.code, 0);
  const parent = run('git', ['rev-parse', '--verify', 'HEAD'], { cwd });
  const args = ['commit-tree', tree.stdout.trim(), '-m', message];
  if (parent.code === 0) args.push('-p', parent.stdout.trim());
  const revision = run('git', args, { cwd });
  assert.equal(revision.code, 0, revision.stderr);
  assert.equal(run('git', ['update-ref', 'HEAD', revision.stdout.trim()], { cwd }).code, 0);
}

function initTempGitRepo(root) {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  assert.equal(run('git', ['init', '-b', 'main'], { cwd: repo }).code, 0);
  assert.equal(run('git', ['config', 'user.email', 'test@example.com'], { cwd: repo }).code, 0);
  assert.equal(run('git', ['config', 'user.name', 'Test User'], { cwd: repo }).code, 0);
  writeFileSync(join(repo, 'keep.txt'), 'initial keep\n');
  writeFileSync(join(repo, 'staged-edit.txt'), 'before staged edit\n');
  writeFileSync(join(repo, 'committed-edit.txt'), 'before commit\n');
  writeFileSync(join(repo, 'to-delete.txt'), 'delete me\n');
  writeFileSync(join(repo, 'script.sh'), '#!/bin/sh\necho hi\n');
  chmodSync(join(repo, 'script.sh'), 0o644);
  writeFileSync(join(repo, 'unrelated.txt'), 'base unrelated\n');
  assert.equal(run('git', ['add', '.'], { cwd: repo }).code, 0);
  makeTestRevision(repo, 'init');
  const baseSha = run('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  return { repo, baseSha };
}

function addFakeWorktreeWorker(homeDir, swarmId, repo, name, baseSha, extra = {}) {
  const swarmDir = join(homeDir, 'swarms', swarmId);
  const wtPath = join(swarmDir, 'worktrees', name);
  assert.equal(run('git', ['worktree', 'add', '--detach', wtPath, baseSha], { cwd: repo }).code, 0);
  const sf = join(swarmDir, 'swarm.json');
  const data = JSON.parse(readFileSync(sf, 'utf8'));
  data.workers[name] = {
    name,
    profile: 'luna',
    tier: 'flash',
    effort: 'high',
    sandbox: 'workspace-write',
    mode: 'workspace-write',
    workspace: 'share',
    cwd: wtPath,
    worktreePath: wtPath,
    baseSha,
    worktreeCreatedAt: Date.now(),
    wakeCount: 0,
    runAttempt: 0,
    receipt: { present: true, valid: true, status: 'PASS', scopeCompliance: 'PASS', changedFiles: [], checksExecuted: [], checksPassed: [], checksFailed: [], checksNotRun: [], remainingRisks: [], blockers: [], nestedSandbox: false, errors: [] },
    receiptOutcome: 'pass',
    completionSnapshot: null,
    previewSnapshot: null,
    landEligible: true,
    landBlockReasons: [],
    landReceipt: null,
    state: 'waiting',
    pid: null,
    sessionId: 'sess-1',
    usage: { totalTokens: 0 },
    startedAt: Date.now(),
    updatedAt: Date.now(),
    elapsedSec: '1.0',
    ...extra
  };
  writeFileSync(sf, JSON.stringify(data, null, 2));
  return { wtPath, sf };
}

async function testEngine(label, dispatchPath, homeEnvKey) {
  console.log(`\n=== Testing ${label} ===`);
  const tmp = mkdtempSync(join(tmpdir(), `p1-test-${label}-`));
  try {
    const homeDir = join(tmp, 'home');
    const env = { [homeEnvKey]: homeDir };
    const { repo, baseSha } = initTempGitRepo(tmp);

    // 1. Init swarm with custom shared board
    const sharedBoard = join(tmp, 'shared', 'board.md');
    const initRes = run('node', [dispatchPath, 'swarm', 'init', '--cwd', repo, '--title', 'Test Swarm', '--goal', 'Verify P1', '--board', sharedBoard], { env });
    assert.equal(initRes.code, 0, `init failed: ${initRes.stderr}`);
    const m = initRes.stdout.match(/swarm:\s+(\S+)/i);
    assert.ok(m, `could not parse swarmId from: ${initRes.stdout}`);
    const swarmId = m[1];
    assert.ok(existsSync(sharedBoard), 'sharedBoard not created');
    const swarmJson = JSON.parse(readFileSync(join(homeDir, 'swarms', swarmId, 'swarm.json'), 'utf8'));
    assert.equal(swarmJson.boardFile, sharedBoard, 'swarm.json boardFile mismatch');
    console.log(`  [PASS] init --board (${swarmId})`);

    // 2. Worker w1 with ALL 8 mutation classes
    const { wtPath: wt1 } = addFakeWorktreeWorker(homeDir, swarmId, repo, 'w1', baseSha);
    // a. unstaged edit
    writeFileSync(join(wt1, 'keep.txt'), 'edited unstaged\n');
    // b. staged edit
    writeFileSync(join(wt1, 'staged-edit.txt'), 'after staged edit\n');
    assert.equal(run('git', ['add', 'staged-edit.txt'], { cwd: wt1 }).code, 0);
    // c. staged new file
    writeFileSync(join(wt1, 'staged-new.txt'), 'brand new staged file\n');
    assert.equal(run('git', ['add', 'staged-new.txt'], { cwd: wt1 }).code, 0);
    // d. untracked file with spaces & Chinese
    mkdirSync(join(wt1, 'dir with space'), { recursive: true });
    writeFileSync(join(wt1, 'dir with space', '测试 文件.txt'), '中文内容\n');
    // e. deleted tracked file
    rmSync(join(wt1, 'to-delete.txt'));
    // f. mode change +x
    chmodSync(join(wt1, 'script.sh'), 0o755);
    // g. binary untracked file
    const binBytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47, 0x00]);
    writeFileSync(join(wt1, 'bin.dat'), binBytes);
    // h. illegal worker commit
    writeFileSync(join(wt1, 'committed-edit.txt'), 'edited via illegal commit\n');
    assert.equal(run('git', ['add', 'committed-edit.txt'], { cwd: wt1 }).code, 0);
    makeTestRevision(wt1, 'illegal worker commit');

    // Record real index BEFORE snapshot/land/kill
    const realIndexBefore = run('git', ['diff', '--cached', '--name-only'], { cwd: wt1 }).stdout;

    // 3. >5MB untracked file guard
    const bigFile = join(wt1, 'huge.bin');
    writeFileSync(bigFile, Buffer.alloc(5 * 1024 * 1024 + 1024, 0x41));
    const bigRes = run('node', [dispatchPath, 'swarm', 'land', '--swarm', swarmId, '--name', 'w1'], { env });
    assert.notEqual(bigRes.code, 0, 'land should block >5MB untracked file');
    rmSync(bigFile);
    console.log('  [PASS] >5MB untracked file blocked');

    // 4. Safe kill before land MUST fail
    const earlyKill = run('node', [dispatchPath, 'swarm', 'kill', '--swarm', swarmId, '--name', 'w1'], { env });
    assert.notEqual(earlyKill.code, 0, 'kill before land must fail');
    assert.ok(existsSync(wt1), 'wt1 should still exist after refused kill');
    console.log('  [PASS] unlanded kill blocked');

    // Verify real index was NOT mutated by snapshot checks!
    const realIndexAfter = run('git', ['diff', '--cached', '--name-only'], { cwd: wt1 }).stdout;
    assert.equal(realIndexAfter, realIndexBefore, `real index was mutated! before=${realIndexBefore} after=${realIndexAfter}`);
    console.log('  [PASS] real worktree index untouched');

    // 5. Status shows ahead, untracked, age, drift
    const statusRes = run('node', [dispatchPath, 'swarm', 'status', '--swarm', swarmId], { env });
    assert.equal(statusRes.code, 0, `status failed: ${statusRes.stderr}`);
    assert.match(statusRes.stdout, /ahead/i, `status missing ahead: ${statusRes.stdout}`);
    assert.match(statusRes.stdout, /untracked/i, `status missing untracked: ${statusRes.stdout}`);
    console.log('  [PASS] status displays worktree telemetry');

    // 6. Main repo colliding path guard
    writeFileSync(join(repo, 'keep.txt'), 'local colliding edit\n');
    const colRes = run('node', [dispatchPath, 'swarm', 'land', '--swarm', swarmId, '--name', 'w1', '--apply'], { env });
    assert.notEqual(colRes.code, 0, 'land --apply must refuse colliding dirty path in main repo');
    assert.equal(run('git', ['checkout', '--', 'keep.txt'], { cwd: repo }).code, 0);
    console.log('  [PASS] colliding main-repo dirty path blocked');

    // 7. Main repo HEAD drift guard
    writeFileSync(join(repo, 'unrelated.txt'), 'main moved ahead\n');
    assert.equal(run('git', ['add', 'unrelated.txt'], { cwd: repo }).code, 0);
    makeTestRevision(repo, 'main drift');
    const driftRes = run('node', [dispatchPath, 'swarm', 'land', '--swarm', swarmId, '--name', 'w1', '--apply'], { env });
    assert.notEqual(driftRes.code, 0, 'land --apply must refuse HEAD drift without --allow-drift');
    console.log('  [PASS] main HEAD drift blocked by default');

    // 8. Unrelated dirty file allowed with warning + --allow-drift succeeds
    writeFileSync(join(repo, 'unrelated.txt'), 'main unrelated dirty\n');
    const applyRes = run('node', [dispatchPath, 'swarm', 'land', '--swarm', swarmId, '--name', 'w1', '--apply', '--allow-drift'], { env });
    assert.equal(applyRes.code, 0, `land --apply --allow-drift failed: ${applyRes.stdout}\n${applyRes.stderr}`);
    assert.equal(readFileSync(join(repo, 'keep.txt'), 'utf8'), 'edited unstaged\n');
    assert.equal(readFileSync(join(repo, 'staged-edit.txt'), 'utf8'), 'after staged edit\n');
    assert.equal(readFileSync(join(repo, 'staged-new.txt'), 'utf8'), 'brand new staged file\n');
    assert.equal(readFileSync(join(repo, 'dir with space', '测试 文件.txt'), 'utf8'), '中文内容\n');
    assert.equal(existsSync(join(repo, 'to-delete.txt')), false, 'deleted file still exists');
    assert.equal(statSync(join(repo, 'script.sh')).mode & 0o111, 0o111, 'exec bit not applied');
    assert.deepEqual(readFileSync(join(repo, 'bin.dat')), binBytes, 'binary bytes corrupted');
    assert.equal(readFileSync(join(repo, 'committed-edit.txt'), 'utf8'), 'edited via illegal commit\n');
    console.log('  [PASS] all 8 mutation types landed accurately');

    // 9. Safe kill right after land --apply MUST succeed without --force
    const postLandKill = run('node', [dispatchPath, 'swarm', 'kill', '--swarm', swarmId, '--name', 'w1'], { env });
    assert.equal(postLandKill.code, 0, `safe kill after land failed: ${postLandKill.stdout}\n${postLandKill.stderr}`);
    assert.equal(existsSync(wt1), false, 'wt1 should be removed after safe kill');
    console.log('  [PASS] safe kill succeeded after land --apply without --force');

    // 10. Post-land edit guard: modify 1 byte after land -> kill blocked -> --force succeeds
    assert.equal(run('git', ['reset', '--hard', baseSha], { cwd: repo }).code, 0);
    assert.equal(run('git', ['clean', '-fd'], { cwd: repo }).code, 0);
    const { wtPath: wt2 } = addFakeWorktreeWorker(homeDir, swarmId, repo, 'w2', baseSha);
    writeFileSync(join(wt2, 'keep.txt'), 'w2 v1\n');
    assert.equal(run('node', [dispatchPath, 'swarm', 'land', '--swarm', swarmId, '--name', 'w2', '--apply'], { env }).code, 0);
    writeFileSync(join(wt2, 'keep.txt'), 'w2 v2 after land\n');
    const blockedKill2 = run('node', [dispatchPath, 'swarm', 'kill', '--swarm', swarmId, '--name', 'w2'], { env });
    assert.notEqual(blockedKill2.code, 0, 'kill after post-land edit must be blocked');
    const forceKill2 = run('node', [dispatchPath, 'swarm', 'kill', '--swarm', swarmId, '--name', 'w2', '--force'], { env });
    assert.equal(forceKill2.code, 0, `kill --force failed: ${forceKill2.stderr}`);
    assert.equal(existsSync(wt2), false, 'wt2 should be removed after --force');
    console.log('  [PASS] post-land edit blocked kill, --force succeeded');

    // 11. Empty commit guard
    assert.equal(run('git', ['reset', '--hard', baseSha], { cwd: repo }).code, 0);
    const { wtPath: wt3 } = addFakeWorktreeWorker(homeDir, swarmId, repo, 'w3', baseSha);
    makeTestRevision(wt3, 'empty worker commit');
    const emptyLand = run('node', [dispatchPath, 'swarm', 'land', '--swarm', swarmId, '--name', 'w3', '--apply'], { env });
    assert.notEqual(emptyLand.code, 0, 'land --apply on empty commit ahead must fail/warn');
    const emptyKill = run('node', [dispatchPath, 'swarm', 'kill', '--swarm', swarmId, '--name', 'w3'], { env });
    assert.notEqual(emptyKill.code, 0, 'kill on empty commit ahead must be blocked');
    assert.equal(run('node', [dispatchPath, 'swarm', 'kill', '--swarm', swarmId, '--name', 'w3', '--force'], { env }).code, 0);
    console.log('  [PASS] empty commit guard blocked silent drop');

    // 12. Prune --stale (clean old pruned, killed leftover pruned, dirty old preserved)
    const oldTs = Date.now() - 48 * 3600 * 1000;
    const { wtPath: wtClean } = addFakeWorktreeWorker(homeDir, swarmId, repo, 'stale-clean', baseSha, { worktreeCreatedAt: oldTs });
    const { wtPath: wtDirty } = addFakeWorktreeWorker(homeDir, swarmId, repo, 'stale-dirty', baseSha, { worktreeCreatedAt: oldTs });
    writeFileSync(join(wtDirty, 'keep.txt'), 'unsaved work\n');
    const { wtPath: wtKilled } = addFakeWorktreeWorker(homeDir, swarmId, repo, 'leftover-killed', baseSha, { state: 'killed', worktreeCreatedAt: oldTs });

    const pruneRes = run('node', [dispatchPath, 'swarm', 'prune', '--stale', '--max-age-hours', '24', '--swarm', swarmId], { env });
    assert.equal(pruneRes.code, 0, `prune failed: ${pruneRes.stderr}`);
    assert.equal(existsSync(wtClean), false, 'stale clean worktree should be pruned');
    assert.equal(existsSync(wtKilled), false, 'killed leftover worktree should be pruned');
    assert.equal(existsSync(wtDirty), true, 'stale dirty worktree MUST be preserved');
    console.log('  [PASS] prune --stale cleaned safe/killed and preserved dirty');

    // 13. Subdir cwd + hostile .gitconfig (diff.noprefix, mnemonicPrefix, relative, apply.whitespace=error)
    assert.equal(run('git', ['reset', '--hard', baseSha], { cwd: repo }).code, 0);
    assert.equal(run('git', ['clean', '-fd'], { cwd: repo }).code, 0);
    mkdirSync(join(repo, 'packages', 'app'), { recursive: true });
    mkdirSync(join(repo, 'packages', 'other'), { recursive: true });
    writeFileSync(join(repo, 'packages', 'app', 'inside.txt'), 'app base\n');
    writeFileSync(join(repo, 'packages', 'other', 'outside.txt'), 'other base\n');
    assert.equal(run('git', ['add', '.'], { cwd: repo }).code, 0);
    makeTestRevision(repo, 'monorepo dirs');
    const monoBase = run('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
    assert.equal(run('git', ['config', 'diff.noprefix', 'true'], { cwd: repo }).code, 0);
    assert.equal(run('git', ['config', 'diff.mnemonicPrefix', 'true'], { cwd: repo }).code, 0);
    assert.equal(run('git', ['config', 'diff.relative', 'true'], { cwd: repo }).code, 0);
    assert.equal(run('git', ['config', 'apply.whitespace', 'error'], { cwd: repo }).code, 0);

    const subInit = run('node', [dispatchPath, 'swarm', 'init', '--cwd', join(repo, 'packages', 'app'), '--title', 'Subdir Swarm', '--goal', 'Monorepo subdir land'], { env });
    assert.equal(subInit.code, 0, `subdir init failed: ${subInit.stderr}`);
    const subId = subInit.stdout.match(/swarm:\s+(\S+)/i)[1];
    const { wtPath: wtSub } = addFakeWorktreeWorker(homeDir, subId, repo, 'wsub', monoBase);
    writeFileSync(join(wtSub, 'packages', 'app', 'inside.txt'), 'app updated   \n');
    writeFileSync(join(wtSub, 'packages', 'other', 'outside.txt'), 'other updated   \n');
    const subApply = run('node', [dispatchPath, 'swarm', 'land', '--swarm', subId, '--name', 'wsub', '--apply'], { env });
    assert.equal(subApply.code, 0, `subdir hostile-gitconfig land failed: ${subApply.stdout}\n${subApply.stderr}`);
    assert.equal(readFileSync(join(repo, 'packages', 'app', 'inside.txt'), 'utf8'), 'app updated   \n');
    assert.equal(readFileSync(join(repo, 'packages', 'other', 'outside.txt'), 'utf8'), 'other updated   \n');
    const subKill = run('node', [dispatchPath, 'swarm', 'kill', '--swarm', subId, '--name', 'wsub'], { env });
    assert.equal(subKill.code, 0, `subdir safe kill failed: ${subKill.stderr}`);
    console.log('  [PASS] subdir cwd + hostile .gitconfig (noprefix/relative/whitespace=error) landed & killed safely');

    // 14. --help exits 0 and advertises `run`
    const helpRes = run('node', [dispatchPath, 'swarm', '--help'], { env });
    assert.equal(helpRes.code, 0, `swarm --help exited ${helpRes.code}`);
    assert.match(helpRes.stdout, /\brun\b/, `swarm --help missing run: ${helpRes.stdout}`);
    console.log('  [PASS] swarm --help exits 0 and includes run');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testLandKillAndOutputCaps(label, dispatchPath, homeEnvKey) {
  console.log(`\n=== Testing ${label} land --apply --kill and output caps ===`);
  const tmp = mkdtempSync(join(tmpdir(), `p1-land-kill-${label}-`));
  try {
    const homeDir = join(tmp, 'home');
    const env = { [homeEnvKey]: homeDir };
    const { repo } = initTempGitRepo(tmp);

    // 20 tracked files make diff --stat exceed the 15-file display cap.
    for (let i = 0; i < 20; i++) {
      writeFileSync(join(repo, `cap-${String(i).padStart(2, '0')}.txt`), `base ${i}\n`);
    }
    assert.equal(run('git', ['add', '.'], { cwd: repo }).code, 0);
    makeTestRevision(repo, 'cap fixtures');
    const baseSha = run('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

    const boardFile = join(tmp, 'board.md');
    const initRes = run('node', [dispatchPath, 'swarm', 'init', '--cwd', repo, '--title', 'Land Kill Test', '--goal', 'Verify land --apply --kill', '--board', boardFile], { env });
    assert.equal(initRes.code, 0, `init failed: ${initRes.stderr}`);
    const swarmId = initRes.stdout.match(/swarm:\s+(\S+)/i)[1];

    // (a) dirty worktree: land --apply --kill merges, removes worktree, marks killed.
    const { wtPath: wtLand } = addFakeWorktreeWorker(homeDir, swarmId, repo, 'wland', baseSha);
    writeFileSync(join(wtLand, 'keep.txt'), 'landed via --kill\n');
    const landRes = run('node', [dispatchPath, 'swarm', 'land', '--swarm', swarmId, '--name', 'wland', '--apply', '--kill'], { env });
    assert.equal(landRes.code, 0, `land --apply --kill failed: ${landRes.stdout}\n${landRes.stderr}`);
    assert.equal(readFileSync(join(repo, 'keep.txt'), 'utf8'), 'landed via --kill\n', 'landed content missing');
    assert.equal(existsSync(wtLand), false, 'worktree should be removed by --kill');
    let swarmData = JSON.parse(readFileSync(join(homeDir, 'swarms', swarmId, 'swarm.json'), 'utf8'));
    assert.equal(swarmData.workers.wland.state, 'killed', 'worker should be marked killed');
    assert.equal(swarmData.workers.wland.landReceipt?.state, 'applied', 'land receipt should be applied');
    console.log('  [PASS] dirty land --apply --kill merged, removed worktree, marked killed');

    // (b) empty worktree with 0 ahead commits: clean up and exit 0.
    const { wtPath: wtEmpty } = addFakeWorktreeWorker(homeDir, swarmId, repo, 'wempty', baseSha);
    const emptyRes = run('node', [dispatchPath, 'swarm', 'land', '--swarm', swarmId, '--name', 'wempty', '--apply', '--kill'], { env });
    assert.equal(emptyRes.code, 0, `empty land --apply --kill failed: ${emptyRes.stdout}\n${emptyRes.stderr}`);
    assert.match(emptyRes.stdout, /No changes/i);
    assert.equal(existsSync(wtEmpty), false, 'empty worktree should be removed');
    swarmData = JSON.parse(readFileSync(join(homeDir, 'swarms', swarmId, 'swarm.json'), 'utf8'));
    assert.equal(swarmData.workers.wempty.state, 'killed');
    console.log('  [PASS] empty 0-ahead land --apply --kill cleaned up with exit 0');

    // (c) land --kill without --apply is rejected and preserves the worktree.
    const { wtPath: wtNoApply } = addFakeWorktreeWorker(homeDir, swarmId, repo, 'wnoapply', baseSha);
    writeFileSync(join(wtNoApply, 'keep.txt'), 'must survive\n');
    const refused = run('node', [dispatchPath, 'swarm', 'land', '--swarm', swarmId, '--name', 'wnoapply', '--kill'], { env });
    assert.notEqual(refused.code, 0, 'land --kill without --apply must fail');
    assert.match(refused.stderr, /--kill requires --apply/, `unexpected stderr: ${refused.stderr}`);
    assert.equal(existsSync(wtNoApply), true, 'worktree must survive refused --kill');
    console.log('  [PASS] land --kill without --apply rejected and worktree preserved');

    // (d) status shows the last 3 complete multi-line board entries.
    const boardSwarmId = `board-${label}`;
    const boardInit = run('node', [dispatchPath, 'swarm', 'init', '--swarm', boardSwarmId, '--cwd', repo, '--title', 'Board Tail Test', '--goal', 'Verify board tail', '--board', join(tmp, 'board-tail.md')], { env });
    assert.equal(boardInit.code, 0, `board init failed: ${boardInit.stderr}`);
    for (let i = 1; i <= 5; i++) {
      const post = run('node', [dispatchPath, 'swarm', 'post', '--swarm', boardSwarmId, '--author', `e${i}`, '-m', `ENTRY_${i}_LINE1\nENTRY_${i}_LINE2`], { env });
      assert.equal(post.code, 0, `post ${i} failed: ${post.stderr}`);
    }
    const statusRes = run('node', [dispatchPath, 'swarm', 'status', '--swarm', boardSwarmId], { env });
    assert.equal(statusRes.code, 0, `status failed: ${statusRes.stderr}`);
    assert.match(statusRes.stdout, /\(\+2 older entries\)/, `missing older count: ${statusRes.stdout}`);
    for (const i of [3, 4, 5]) {
      assert.ok(statusRes.stdout.includes(`ENTRY_${i}_LINE1\nENTRY_${i}_LINE2`), `missing complete entry ${i}: ${statusRes.stdout}`);
    }
    assert.ok(!statusRes.stdout.includes('ENTRY_1_LINE1'), 'old entry 1 should be trimmed');
    assert.ok(!statusRes.stdout.includes('ENTRY_2_LINE1'), 'old entry 2 should be trimmed');
    console.log('  [PASS] status shows 3 complete entries with (+2 older entries)');

    // (e) diff --stat caps at 15 file lines, keeps the total, and posts diffstat to board.
    const { wtPath: wtDiff } = addFakeWorktreeWorker(homeDir, swarmId, repo, 'wdiff', baseSha);
    const fakeBin = join(tmp, label.startsWith('codex') ? 'fake-codex' : 'fake-dsh');
    const fakeBody = label.startsWith('codex')
      ? `console.log(JSON.stringify({ type: 'thread.started', thread_id: 't-1' }));\nconsole.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));`
      : `console.log(JSON.stringify({ type: 'session', sessionId: 's-1' }));\nconsole.log(JSON.stringify({ type: 'final', text: 'done' }));`;
    writeFileSync(fakeBin, `#!/usr/bin/env node\nconst fs = require('fs');\nfor (let i = 0; i < 20; i++) fs.writeFileSync('cap-' + String(i).padStart(2, '0') + '.txt', 'changed ' + i + '\\n');\n${fakeBody}\n`);
    chmodSync(fakeBin, 0o755);
    const wakeEnv = { ...env, ...(label.startsWith('codex') ? { CODEX_BIN: fakeBin } : { DSH_BIN: fakeBin }) };
    const wakeRes = run('node', [dispatchPath, 'swarm', 'wake', '--swarm', swarmId, '--name', 'wdiff', '-m', 'write capped diff'], { env: wakeEnv });
    assert.equal(wakeRes.code, 0, `wake failed: ${wakeRes.stdout}\n${wakeRes.stderr}`);
    const diffSection = wakeRes.stdout.split('**Worktree diff:**\n```\n')[1]?.split('\n```')[0];
    assert.ok(diffSection, `missing worktree diff section: ${wakeRes.stdout}`);
    const diffLines = diffSection.split('\n');
    const fileLines = diffLines.map(l => l.trim()).filter(l => /^cap-\d{2}\.txt \|/.test(l));
    assert.equal(fileLines.length, 15, `diff stat should cap at 15 files: ${diffSection}`);
    assert.match(diffSection, /\.\.\. \(\+5 more files\)/, `missing collapse marker: ${diffSection}`);
    assert.match(diffLines[diffLines.length - 1], /20 files changed,/, `summary line lost: ${diffSection}`);
    const boardAfterWake = readFileSync(boardFile, 'utf8');
    assert.match(boardAfterWake, /diffstat: 20 files changed,/, `board receipt missing diffstat: ${boardAfterWake}`);
    assert.equal(existsSync(wtDiff), true, 'wdiff worktree should still exist');
    console.log('  [PASS] diff --stat caps at 15 files, keeps total, board receipt has diffstat');

    // Help advertises the land --kill switch.
    const helpRes = run('node', [dispatchPath, 'swarm', '--help'], { env });
    assert.equal(helpRes.code, 0, `swarm --help exited ${helpRes.code}`);
    assert.match(helpRes.stdout, /--kill requires --apply/, `help missing --kill: ${helpRes.stdout}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testSwarmRunValidation(label, dispatchPath, homeEnvKey, cases) {
  console.log(`\n=== Testing ${label} swarm run validation ===`);
  const tmp = mkdtempSync(join(tmpdir(), `p1-run-${label}-`));
  try {
    const homeDir = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    const env = { [homeEnvKey]: homeDir };
    for (const c of cases) {
      const res = run('node', [dispatchPath, 'swarm', 'run', '--cwd', repo, ...(c.extra || []), '-'], { env, input: c.input });
      assert.notEqual(res.code, 0, `${label} run must reject ${c.label}: ${res.stdout}\n${res.stderr}`);
      assert.match(res.stderr, c.pattern, `${label} run ${c.label} stderr: ${res.stderr}`);
      const shells = existsSync(join(homeDir, 'swarms'))
        ? readdirSync(join(homeDir, 'swarms'), { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'by-conversation').map((e) => e.name)
        : [];
      assert.deepEqual(shells, [], `${label} run left a shell swarm dir after ${c.label}: ${shells.join(', ')}`);
    }
    console.log(`  [PASS] ${label} run rejects bad JSON/tier/effort before creating swarm dirs`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testCodexProQuotaAndPrefs() {
  console.log('\n=== Testing Codex Pro quota, preferences, and dispatch overrides ===');
  const tmp = mkdtempSync(join(tmpdir(), 'p1-codex-pro-'));
  const now = Date.now();
  const makeLimits = (planType, primary, secondary) => ({ plan_type: planType, primary, secondary });
  const fiveHour = { window_minutes: 300, used_percent: 20, resets_at: Math.floor((now + 60 * 60_000) / 1000) };
  const week = { window_minutes: 10080, used_percent: 35, resets_at: Math.floor((now + 24 * 60 * 60_000) / 1000) };
  const proLimits = makeLimits('prolite', { ...week }, null);
  const plusLimits = makeLimits('plus', { ...fiveHour }, { ...week });
  const writeSession = (home, name, events, mtime = now) => {
    const dir = join(home, 'sessions', '2026', '12', '07');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${name}.jsonl`);
    const rows = [
      { type: 'session_meta', timestamp: new Date(mtime - 1000).toISOString(), payload: { id: name, cwd: tmp, source: 'exec' } },
      ...events.map(({ limits, observed }) => ({ type: 'event_msg', timestamp: new Date(observed).toISOString(), payload: { type: 'token_count', info: {}, rate_limits: limits } }))
    ];
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    utimesSync(file, new Date(mtime), new Date(mtime));
    return file;
  };
  const quotaEvent = (limits, observed) => ({ limits, observed });
  const assertQuota = (snapshot, expected, planType) => {
    assert.deepEqual(Object.keys(snapshot.quota).sort(), expected.slice().sort());
    assert.equal(snapshot.planType, planType);
  };
  try {
    const quotaHome = join(tmp, 'quota-home');
    writeSession(quotaHome, 'old-plus', [quotaEvent(plusLimits, now - 3000)], now - 3000);
    writeSession(quotaHome, 'new-pro', [quotaEvent(proLimits, now - 2000)], now - 2000);
    const proSnapshot = await new Logs(quotaHome).scan(now);
    assertQuota(proSnapshot, ['Week'], 'prolite');

    const reverseHome = join(tmp, 'reverse-home');
    writeSession(reverseHome, 'old-pro', [quotaEvent(proLimits, now - 3000)], now - 3000);
    writeSession(reverseHome, 'new-plus', [quotaEvent(plusLimits, now - 2000)], now - 2000);
    const plusSnapshot = await new Logs(reverseHome).scan(now);
    assertQuota(plusSnapshot, ['5h', 'Week'], 'plus');

    const emptyHome = join(tmp, 'empty-event-home');
    writeSession(emptyHome, 'same-session', [
      quotaEvent(plusLimits, now - 2000),
      quotaEvent(makeLimits('prolite', null, null), now - 1000)
    ], now - 1000);
    const emptyGuardSnapshot = await new Logs(emptyHome).scan(now);
    assertQuota(emptyGuardSnapshot, ['5h', 'Week'], 'plus');
    console.log('  [PASS] Logs.scan keeps only the newest valid whole quota snapshot');

    const statusHome = join(tmp, 'status-home');
    writeSession(statusHome, 'pro-status', [quotaEvent(proLimits, now - 1000)], now - 1000);
    const status = run('node', [fileURLToPath(new URL('../plugins/codex-worker/bin/codex-status.cjs', import.meta.url))], { env: { CODEX_HOME: statusHome } });
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /Week\s+35%/);
    assert.doesNotMatch(status.stdout, /5h/);
    const noData = run('node', [fileURLToPath(new URL('../plugins/codex-worker/bin/codex-status.cjs', import.meta.url))], { env: { CODEX_HOME: join(tmp, 'no-log-home') } });
    assert.equal(noData.code, 0, noData.stderr);
    assert.match(noData.stdout, /暂无额度数据/);
    console.log('  [PASS] codex-status shows Pro Week only and handles empty logs');

    const codexHome = join(tmp, 'sidecar-home');
    writeSession(codexHome, 'sidecar-pro', [quotaEvent(proLimits, now - 1000)], now - 1000);
    const configs = {
      'config.toml': 'model = "default-model-real"\nmodel_reasoning_effort = "medium"\n',
      'luna.config.toml': 'model = "luna-model-real"\nmodel_reasoning_effort = "low"\n',
      'terra.config.toml': 'model = "terra-model-real"\nmodel_reasoning_effort = "high"\n',
      'sol.config.toml': 'model = "sol-model-real"\nmodel_reasoning_effort = "xhigh"\n'
    };
    for (const [name, content] of Object.entries(configs)) writeFileSync(join(codexHome, name), content);
    const { getStatus, updatePrefs } = await import(CODEX_MAIN);
    const sidecar = await getStatus({}, { codexHome });
    assert.equal(sidecar.planType, 'prolite');
    assert.deepEqual(sidecar.quota.map(({ bucket }) => bucket), ['Week']);
    assert.equal(typeof sidecar.quota[0].resetDelay, 'string');
    assert.notEqual(sidecar.quota[0].resetDelay, '待更新');
    assert.match(sidecar.quota[0].label, /^剩余 65% \(.+后重置\)$/);
    const staleHome = join(tmp, 'stale-quota-home');
    writeSession(staleHome, 'stale-pro', [quotaEvent(makeLimits('prolite', { ...week, resets_at: Math.floor((now - 60_000) / 1000) }, null), now - 500)], now - 500);
    assert.deepEqual((await getStatus({}, { codexHome: staleHome })).quota, [
      { bucket: 'Week', title: '一周剩余', remaining: 100, label: '待更新', resetDelay: '待更新' }
    ]);
    console.log('  [PASS] quota keeps string resetDelay and marks stale windows');
    assert.deepEqual(sidecar.profiles.map(({ id, model, available }) => ({ id, model, available })), [
      { id: 'default', model: 'default-model-real', available: true },
      { id: 'luna', model: 'luna-model-real', available: true },
      { id: 'terra', model: 'terra-model-real', available: true },
      { id: 'sol', model: 'sol-model-real', available: true }
    ]);
    rmSync(join(codexHome, 'sol.config.toml'));
    const missingProfile = (await getStatus({}, { codexHome })).profiles.find(({ id }) => id === 'sol');
    assert.deepEqual(missingProfile, { id: 'sol', model: '', defaultEffort: '', available: false });
    const updated = updatePrefs({ profile: 'terra', reasoningEffort: 'high' }, { codexHome });
    assert.equal(updated.ok, true);
    assert.deepEqual(JSON.parse(readFileSync(join(codexHome, 'worker-prefs.json'), 'utf8')), updated.prefs);
    assert.equal(updatePrefs({ reasoningEffort: 'max' }, { codexHome }).prefs.reasoningEffort, 'max');
    const rejected = updatePrefs({ profile: 'invalid-profile' }, { codexHome });
    assert.match(rejected.error, /Invalid profile/);
    console.log('  [PASS] sidecar returns Pro/profile data and persists validated preferences');

    const dispatchHome = join(tmp, 'dispatch-home');
    mkdirSync(dispatchHome, { recursive: true });
    for (const name of Object.keys(configs)) writeFileSync(join(dispatchHome, name), configs[name]);
    const repo = initTempGitRepo(tmp).repo;
    const fakeBin = join(tmp, 'fake-codex.cjs');
    const argsLog = join(tmp, 'codex-args.jsonl');
    writeFileSync(fakeBin, `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(process.env.ARGS_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.log(JSON.stringify({type:'thread.started',thread_id:'fake-thread'}));\nconsole.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}}));\n`);
    chmodSync(fakeBin, 0o755);
    const dispatchEnv = { CODEX_HOME: dispatchHome, CODEX_BIN: fakeBin, ARGS_LOG: argsLog, CODEX_SANDBOX_EXEC_BIN: '/usr/bin/true' };
    const assertArgsSelection = (args, profile, effort) => {
      const profileIndex = args.indexOf('-p');
      assert.notEqual(profileIndex, -1, `missing -p in ${JSON.stringify(args)}`);
      assert.equal(args[profileIndex + 1], profile);
      assert.deepEqual(codexConfig(args, 'model_reasoning_effort'), [`model_reasoning_effort=${effort}`]);
    };
    writeFileSync(join(dispatchHome, 'worker-prefs.json'), JSON.stringify({ profile: 'terra', reasoningEffort: 'high' }));
    const singleForced = run('node', [CODEX_DISPATCH, 'single', '--cwd', repo, '--skip-git-repo-check', '--profile', 'luna', '--effort', 'low'], { env: dispatchEnv, input: 'single preference override\n' });
    assert.equal(singleForced.code, 0, `${singleForced.stdout}\n${singleForced.stderr}`);
    const swarmInit = run('node', [CODEX_DISPATCH, 'swarm', 'init', '--cwd', repo, '--title', 'Preference Test'], { env: dispatchEnv });
    assert.equal(swarmInit.code, 0, swarmInit.stderr);
    const swarmId = swarmInit.stdout.match(/swarm:\s+(\S+)/i)[1];
    const swarmForced = run('node', [CODEX_DISPATCH, 'swarm', 'add', '--swarm', swarmId, '-'], { env: dispatchEnv, input: JSON.stringify([{ name: 'pref-worker', profile: 'luna', reasoningEffort: 'low', sandbox: 'read-only', workspace: 'inherit', brief: 'preference override' }]) });
    assert.equal(swarmForced.code, 0, `${swarmForced.stdout}\n${swarmForced.stderr}`);
    let calls = readFileSync(argsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.length, 2);
    assertArgsSelection(calls[0], 'terra', 'high');
    assertArgsSelection(calls[1], 'terra', 'high');

    writeFileSync(join(dispatchHome, 'worker-prefs.json'), JSON.stringify({ profile: 'auto', reasoningEffort: '' }));
    const singleRestored = run('node', [CODEX_DISPATCH, 'single', '--cwd', repo, '--skip-git-repo-check', '--profile', 'luna', '--effort', 'low'], { env: dispatchEnv, input: 'single restored caller selection\n' });
    assert.equal(singleRestored.code, 0, `${singleRestored.stdout}\n${singleRestored.stderr}`);
    const swarmRestored = run('node', [CODEX_DISPATCH, 'swarm', 'add', '--swarm', swarmId, '-'], { env: dispatchEnv, input: JSON.stringify([{ name: 'restored-worker', profile: 'luna', reasoningEffort: 'low', sandbox: 'read-only', workspace: 'inherit', brief: 'restored caller selection' }]) });
    assert.equal(swarmRestored.code, 0, `${swarmRestored.stdout}\n${swarmRestored.stderr}`);
    calls = readFileSync(argsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.length, 4);
    assertArgsSelection(calls[2], 'luna', 'low');
    assertArgsSelection(calls[3], 'luna', 'low');
    const singleMax = run('node', [CODEX_DISPATCH, 'single', '--cwd', repo, '--skip-git-repo-check', '--profile', 'luna', '--effort', 'max'], { env: dispatchEnv, input: 'max effort\n' });
    assert.equal(singleMax.code, 0, `${singleMax.stdout}\n${singleMax.stderr}`);
    calls = readFileSync(argsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assertArgsSelection(calls[4], 'luna', 'max');
    console.log('  [PASS] single and swarm add honor and restore caller selection');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testCodexModelPreferences() {
  console.log('\n=== Testing Codex model catalog and preferences ===');
  const tmp = mkdtempSync(join(tmpdir(), 'codex-model-prefs-'));
  try {
    const prefs = require('../plugins/codex-worker/lib/prefs.cjs');
    const cache = join(tmp, 'models_cache.json');
    writeFileSync(join(tmp, 'config.toml'), 'model = "profile-only"\n');
    writeFileSync(join(tmp, 'terra.config.toml'), 'model = "model-a"\n');
    writeFileSync(join(tmp, 'sol.config.toml'), 'model = "profile-only"\n');
    const fallback = [{ slug: 'profile-only', displayName: 'profile-only' }, { slug: 'model-a', displayName: 'model-a' }];
    assert.deepEqual(prefs.readModelCatalog(tmp), fallback);
    writeFileSync(cache, '{bad'); assert.deepEqual(prefs.readModelCatalog(tmp), fallback);
    writeFileSync(cache, JSON.stringify({ models: [
      { slug: 'model-b', display_name: 'Model B', visibility: 'list', priority: 2 },
      { slug: 'hidden', visibility: 'hide', priority: 0 },
      { slug: 'other-visibility', visibility: 'api', priority: 0 },
      { slug: 'model-a', display_name: 'Model A', visibility: 'list', priority: 1 },
      { slug: 'no-priority', display_name: 'No priority' },
      { slug: 'model-a', display_name: 'Duplicate', priority: 5 },
      { slug: 'bad slug', visibility: 'list', priority: -1 }, null
    ] }));
    const catalog = [
      { slug: 'model-a', displayName: 'Model A' }, { slug: 'model-b', displayName: 'Model B' },
      { slug: 'no-priority', displayName: 'No priority' }, { slug: 'profile-only', displayName: 'profile-only' }
    ];
    assert.deepEqual(prefs.readModelCatalog(tmp), catalog);
    assert.equal(prefs.readPrefs(tmp).model, '');
    assert.equal(prefs.writePrefs(tmp, { model: 'future/model-v8' }).model, 'future/model-v8');
    assert.equal(prefs.readPrefs(tmp).model, 'future/model-v8');
    assert.equal(prefs.resolveWorkerSelection(tmp, { model: 'caller' }).model, 'future/model-v8');
    assert.equal(prefs.resolveWorkerSelection(tmp, { model: 'caller' }).overriddenByPrefs.model, true);
    for (const invalid of [' ', ' leading', 'x y', 'x\ny', '-model', null, 42]) assert.throws(() => prefs.writePrefs(tmp, { model: invalid }), /Invalid model/);
    assert.equal(prefs.readPrefs(tmp).model, 'future/model-v8');
    assert.equal(prefs.writePrefs(tmp, { model: '' }).model, '');
    assert.equal(prefs.resolveWorkerSelection(tmp, { model: 'caller' }).model, 'caller');
    assert.equal(prefs.resolveWorkerSelection(tmp, {}).model, '');
    assert.equal(prefs.resolveWorkerSelection(tmp, {}).overriddenByPrefs.model, false);
    const sidecar = await import(CODEX_MAIN);
    const options = { codexHome: tmp, appDataDirs: [] };
    assert.deepEqual((await sidecar.getStatus({}, options)).models, catalog);
    const response = sidecar.updatePrefs({ model: 'missing-from-cache' }, options);
    assert.equal(response.prefs.model, 'missing-from-cache'); assert.deepEqual(response.models, catalog);
    assert.match(sidecar.updatePrefs({ model: 'bad model' }, options).error, /Invalid model/);
    assert.equal((await sidecar.getStatus({}, options)).prefs.model, 'missing-from-cache');

    // Execute the real controls and POST queue with the real preferences API.
    const html = readFileSync(fileURLToPath(new URL('../plugins/codex-worker/sidecars/codex/index.html', import.meta.url)), 'utf8');
    assert.match(html, /<select id="modelSelect"/);
    assert.doesNotMatch(html, /id="profiles"|data-profile/);
    assert.equal((html.match(/class="model-row"/g) || []).length, 2);
    const script = html.split('<script>')[1].split('const getConversationId')[0];
    const elements = Object.fromEntries(['efforts', 'modelSelect', 'modelStatus', 'modelSummary', 'modelBody', 'modelToggle', 'modelError', 'resetPrefs'].map(id => [id, { setAttribute() {} }]));
    const patches = [];
    const context = { document: { getElementById: id => elements[id] }, window: {},
      fetch: async (url, request) => {
        assert.equal(url, '/api/prefs');
        assert.equal(request.method, 'POST');
        const patch = JSON.parse(request.body);
        patches.push(patch);
        return { ok: true, json: async () => sidecar.updatePrefs(patch, options) };
      } };
    runInNewContext(script, context);
    const render = (profile, model, reasoningEffort = '') => runInNewContext(`
      prefs = ${JSON.stringify({ profile, model, reasoningEffort })};
      profiles = [{id:'default', available:true}, {id:'luna', model:'model-a', available:true}, {id:'terra', available:false}, {id:'sol', model:'<model&>', available:true}];
      models = ${JSON.stringify(catalog)}; renderPrefs();`, context);
    const check = (value, summary, status) => {
      assert.equal(elements.modelSelect.value, value);
      assert.equal(elements.modelSummary.textContent, summary);
      assert.equal(elements.modelStatus.innerHTML.split(' <button')[0], status);
    };
    render('auto', '');
    check('auto', 'Auto', '自动按任务选档');
    assert.match(elements.modelSelect.innerHTML, /<option value="auto">Auto（按任务选档）<\/option><optgroup label="Profiles">/);
    assert.match(elements.modelSelect.innerHTML, /value="profile:default">default<\/option>/);
    assert.match(elements.modelSelect.innerHTML, /value="profile:luna">luna · model-a/);
    assert.match(elements.modelSelect.innerHTML, /value="profile:terra" disabled>terra（不可用）/);
    assert.match(elements.modelSelect.innerHTML, /sol · &lt;model&amp;&gt;/);
    assert.match(elements.modelSelect.innerHTML, /<optgroup label="Models">/);
    assert.match(elements.modelSelect.innerHTML, /value="model:model-a">Model A \(model-a\)/);
    assert.equal((elements.modelSelect.innerHTML.match(/value="model:model-a"/g) || []).length, 1);
    render('luna', '');
    check('profile:luna', 'luna · Auto', '覆盖生效：luna (model-a) · 默认');
    render('default', '', 'high');
    check('profile:default', 'default · high', '覆盖生效：default · high');
    render('auto', '', 'high');
    check('auto', 'Auto · high', '覆盖生效：Auto · high');
    render('luna', 'missing-from-cache');
    check('model:missing-from-cache', 'missing-from-cache · Auto', '覆盖生效：missing-from-cache · 默认');
    assert.match(elements.modelSelect.innerHTML, /value="model:missing-from-cache">missing-from-cache/);
    render('auto', 'model-a', 'max');
    check('model:model-a', 'model-a · max', '覆盖生效：model-a · max');

    sidecar.updatePrefs({ profile:'luna', model:'old-model', reasoningEffort:'high' }, options);
    render('luna', 'old-model', 'high');
    for (const [value, patch] of [
      ['profile:sol', {profile:'sol', model:''}],
      ['model:future/model:v8', {profile:'auto', model:'future/model:v8'}],
      ['auto', {profile:'auto', model:''}]
    ]) {
      const before = patches.length;
      await elements.modelSelect.onchange({ target: { value } });
      assert.equal(patches.length, before + 1, 'one atomic POST per selection');
      assert.deepEqual(patches.at(-1), patch);
      assert.deepEqual(prefs.readPrefs(tmp), { ...patch, reasoningEffort:'high', updatedAt:prefs.readPrefs(tmp).updatedAt });
      assert.equal(elements.modelSelect.value, value);
    }
    await elements.resetPrefs.onclick();
    assert.deepEqual(patches.at(-1), { profile:'auto', model:'', reasoningEffort:'' });
    check('auto', 'Auto', '自动按任务选档');

    // Agent pills describe recorded execution, independently of current overrides.
    elements.agents = {}; elements.flow = {};
    runInNewContext(html.slice(html.indexOf('function renderAgents()'), html.indexOf("for (const id of ['agents', 'flow'])")), context);
    for (const [profile, model, label, pillClass, title] of [
      ['luna', 'gpt-6.2-sol', 'gpt-6.2-sol', 'pill sol', 'gpt-6.2-sol (profile: luna)'],
      ['sol', 'explicit-model', 'explicit-model', 'pill', 'explicit-model (profile: sol)'],
      ['sol', 'gpt-6.2-luna', 'gpt-6.2-luna', 'pill', 'gpt-6.2-luna (profile: sol)'],
      ['sol', '', 'sol', 'pill sol', 'sol'],
      ['luna', '', 'luna', 'pill', 'luna'],
      ['', '', 'codex', 'pill', 'codex'],
      ['default', 'provider/SOL-preview', 'provider/SOL-preview', 'pill sol', 'provider/SOL-preview'],
      ['sol', 'sol', 'sol', 'pill sol', 'sol'],
      ['luna', 'provider/<model&">', 'provider/&lt;model&amp;&quot;&gt;', 'pill', 'provider/&lt;model&amp;&quot;&gt; (profile: luna)']
    ]) {
      const agent = { id: 'worker', profile, model, status: 'done' };
      runInNewContext(`agents = [${JSON.stringify(agent)}]; renderAgents();`, context);
      const pills = elements.agents.innerHTML.match(/<span class="pill\b[^>]*>[^<]*<\/span>/g);
      assert.deepEqual(pills, [`<span class="${pillClass}" title="${title}">${label}</span>`], JSON.stringify(agent));
    }
    console.log('  [PASS] catalog, validated preferences, selector rendering, and single Agent model pills');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function testCodexRawWorkerModels() {
  console.log('\n=== Testing Codex raw worker model display data ===');
  const codexHome = mkdtempSync(join(tmpdir(), 'worker-log-model-'));
  try {
    const { getStatus } = await import(CODEX_MAIN);
    const sessions = join(codexHome, 'sessions');
    mkdirSync(sessions);
    const file = join(sessions, 'worker.jsonl');
    const timestamp = new Date().toISOString();
    const sessionId = 'raw-worker';
    const writeRows = rows => writeFileSync(file, rows.map(([type, payload]) => JSON.stringify({ type, timestamp, payload })).join('\n') + '\n');
    const assertAgent = async (profile, model, status) => {
      const { displayedAgents } = await getStatus({}, { codexHome, appDataDirs: [] });
      assert.deepEqual(displayedAgents.map(a => [a.id, a.profile, a.model, a.status]), [[sessionId, profile, model, status]]);
    };
    const start = profile => [
      ['session_meta', { id: sessionId, cwd: codexHome, source: 'exec' }],
      ['event_msg', { type: 'task_started', turn_id: 'turn-1' }],
      ['event_msg', { type: 'user_message', message: `Codex Worker [${profile}]: Raw worker` }]
    ];
    const modelRow = ['turn_context', { model: 'gpt-6.2-sol' }];
    writeRows([...start('luna'), modelRow]);
    await assertAgent('luna', 'gpt-6.2-sol', 'running');
    writeRows([...start('luna'), modelRow, ['event_msg', { type: 'task_complete', turn_id: 'turn-1' }]]);
    await assertAgent('luna', 'gpt-6.2-sol', 'ok');
    writeRows([...start('default'), modelRow]);
    await assertAgent('default', 'gpt-6.2-sol', 'running');
    writeRows(start('sol'));
    await assertAgent('sol', '', 'running');
    console.log('  [PASS] running and completed raw workers expose recorded models and retain profile fallback');
  } finally { rmSync(codexHome, { recursive: true, force: true }); }
}

async function testCodexModelSelection() {
  console.log('\n=== Testing Codex model selection and inheritance ===');
  const tmp = mkdtempSync(join(tmpdir(), 'worker-model-'));
  try {
    const home = join(tmp, 'home'), log = join(tmp, 'args.jsonl'), bin = join(tmp, 'codex');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'terra.config.toml'), 'model = "profile-model"\n');
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(process.env.MODEL_TEST_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({type:'thread.started',thread_id:'model-session'}));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}}));
`);
    chmodSync(bin, 0o755);
    const env = { CODEX_HOME: home, CODEX_BIN: bin, MODEL_TEST_LOG: log, ANTIGRAVITY_CONVERSATION_ID: 'model-test' };
    const call = (args, input = 'task') => run('node', [CODEX_DISPATCH, ...args], { env, input });
    const last = () => JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1));
    const assertModel = (expected, resumed = false) => {
      const args = last(), i = args.indexOf('-m');
      if (expected) { assert.notEqual(i, -1); assert.equal(args[i + 1], expected); }
      else assert.equal(i, -1);
      assert.equal(args.includes('resume'), resumed);
    };
    let r = call(['single', '--cwd', tmp, '--profile', 'terra', '--model', 'gpt-6.2-terra']);
    assert.equal(r.code, 0, r.stderr); assertModel('gpt-6.2-terra');
    assert.equal(last()[last().indexOf('-p') + 1], 'terra');
    let tasks = JSON.parse(readFileSync(join(home, 'codex-worker-state.json'))).tasks;
    assert.equal(tasks.at(-1).model, 'gpt-6.2-terra');
    const sidecar = await import(CODEX_MAIN);
    const singleView = await sidecar.getStatus({ conversationId: 'model-test' }, { codexHome: home, appDataDirs: [] });
    assert.deepEqual(singleView.displayedAgents.map(a => [a.profile, a.model]), [['terra', 'gpt-6.2-terra']]);
    r = call(['single', '--cwd', tmp, '--resume']); assert.equal(r.code, 0, r.stderr); assertModel('gpt-6.2-terra', true);
    r = call(['single', '--cwd', tmp, '--session-id', 'model-session', '--model', 'provider/future-model']);
    assert.equal(r.code, 0, r.stderr); assertModel('provider/future-model', true);
    r = call(['single', '--cwd', tmp, '--resume']); assert.equal(r.code, 0, r.stderr); assertModel('provider/future-model', true);
    r = call(['single', '--cwd', tmp, '--profile', 'terra']); assert.equal(r.code, 0, r.stderr); assertModel(null);
    r = call(['single', '--cwd', tmp, '--model=future-model']); assert.equal(r.code, 0, r.stderr); assertModel('future-model');
    for (const args of [['single', '--model'], ['single', '--model', 'bad name'], ['single', '--model=']]) {
      r = call(args); assert.notEqual(r.code, 0); assert.match(r.stderr, /model/i);
    }
    r = call(['swarm', 'run', '--swarm', 'invalid', '--cwd', tmp], JSON.stringify([{name:'x', model:null}]));
    assert.notEqual(r.code, 0); assert.equal(existsSync(join(home, 'swarms', 'invalid')), false);
    r = call(['swarm', 'run', '--swarm', 'model-swarm', '--cwd', tmp, '--model', 'gpt-6.1-sol'], JSON.stringify([{name:'a',profile:'terra',brief:'test'}, {name:'b',model:'gpt-6.2-luna',brief:'test'}]));
    assert.equal(r.code, 0, r.stderr);
    const statePath = join(home, 'swarms', 'model-swarm', 'swarm.json');
    const state = () => JSON.parse(readFileSync(statePath));
    assert.equal(state().workers.a.model, 'gpt-6.1-sol'); assert.equal(state().workers.b.model, 'gpt-6.2-luna');
    const recent = readFileSync(log, 'utf8').trim().split('\n').slice(-2).map(JSON.parse);
    assert.deepEqual(new Set(recent.map(a => a[a.indexOf('-m')+1])), new Set(['gpt-6.1-sol','gpt-6.2-luna']));
    r = call(['swarm', 'add', '--swarm', 'model-swarm'], JSON.stringify([{name:'legacy',brief:'test'}]));
    assert.equal(r.code, 0, r.stderr); assertModel(null);
    r = call(['swarm', 'wake', '--swarm', 'model-swarm', '--name', 'a', '-m', 'continue']);
    assert.equal(r.code, 0, r.stderr); assertModel('gpt-6.1-sol', true);
    r = call(['swarm', 'wake', '--swarm', 'model-swarm', '--name', 'a', '--model', 'future-model', '--fresh', '-m', 'fresh']);
    assert.equal(r.code, 0, r.stderr); assertModel('future-model', false); assert.match(r.stdout, /model=future-model/);
    r = call(['swarm', 'wake', '--swarm', 'model-swarm', '--model', 'fallback-model'], JSON.stringify([{name:'a',model:'json-model',message:'again'}]));
    assert.equal(r.code, 0, r.stderr); assertModel('json-model', true);
    const legacyState = state(); delete legacyState.workers.legacy.model; writeFileSync(statePath, JSON.stringify(legacyState));
    r = call(['swarm', 'wake', '--swarm', 'model-swarm', '--name', 'legacy', '-m', 'old']);
    assert.equal(r.code, 0, r.stderr); assertModel(null, true);
    r = call(['swarm', 'status', '--swarm', 'model-swarm']); assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /model=json-model/);
    assert.equal(state().workers.a.model, 'json-model');
    assert.match(readFileSync(join(home, 'swarms', 'model-swarm', 'board.md'), 'utf8'), /model=json-model/);
    const view = await sidecar.getStatus({ conversationId: 'model-test' }, { codexHome: home, appDataDirs: [] });
    const swarmAgent = view.displayedAgents.find(a => a.id === 'a');
    assert.deepEqual([swarmAgent.profile, swarmAgent.model], ['terra', 'json-model']);
    const prefsApi = require('../plugins/codex-worker/lib/prefs.cjs');
    prefsApi.writePrefs(home, { model: 'locked-model' });
    r = call(['single', '--cwd', tmp, '--profile', 'terra', '--model', 'caller-model']);
    assert.equal(r.code, 0, r.stderr); assertModel('locked-model');
    r = call(['single', '--cwd', tmp, '--resume', '--model', 'resume-request']);
    assert.equal(r.code, 0, r.stderr); assertModel('locked-model', true);
    r = call(['swarm', 'add', '--swarm', 'model-swarm', '--model', 'caller-model'], JSON.stringify([{name:'locked',model:'json-model',brief:'test'}]));
    assert.equal(r.code, 0, r.stderr); assertModel('locked-model'); assert.equal(state().workers.locked.model, 'locked-model');
    r = call(['swarm', 'run', '--swarm', 'locked-run', '--cwd', tmp, '--model', 'caller-model'], JSON.stringify([{name:'x',brief:'test'}]));
    assert.equal(r.code, 0, r.stderr); assertModel('locked-model');
    r = call(['swarm', 'wake', '--swarm', 'model-swarm', '--model', 'caller-model'], JSON.stringify([{name:'a',model:'json-request',message:'test'}]));
    assert.equal(r.code, 0, r.stderr); assertModel('locked-model', true); assert.equal(state().workers.a.model, 'locked-model');
    prefsApi.writePrefs(home, { model: '' });
    r = call(['single', '--cwd', tmp, '--resume']); assert.equal(r.code, 0, r.stderr); assertModel('locked-model', true);
    r = call(['single', '--cwd', tmp, '--resume', '--model', 'restored-model']); assert.equal(r.code, 0, r.stderr); assertModel('restored-model', true);
    r = call(['swarm', 'wake', '--swarm', 'model-swarm', '--name', 'a', '-m', 'inherit']); assert.equal(r.code, 0, r.stderr); assertModel('locked-model', true);
    r = call(['swarm', 'wake', '--swarm', 'model-swarm', '--name', 'a', '--model', 'restored-model', '-m', 'override']); assert.equal(r.code, 0, r.stderr); assertModel('restored-model', true);
    r = call(['swarm', 'add', '--swarm', 'model-swarm'], JSON.stringify([{name:'restored',model:'json-restored',brief:'test'}])); assert.equal(r.code, 0, r.stderr); assertModel('json-restored');

    r = run('node', [DSH_DISPATCH, 'swarm', 'run', '--cwd', tmp, '--model', 'x'], { env: { DSH_HOME: join(tmp, 'dsh') }, input: '[]' });
    assert.notEqual(r.code, 0); assert.match(r.stderr, /model/i);
    r = run('node', [DSH_DISPATCH, 'swarm', 'run', '--cwd', tmp], { env: { DSH_HOME: join(tmp, 'dsh') }, input: JSON.stringify([{model:'x'}]) });
    assert.notEqual(r.code, 0); assert.match(r.stderr, /model/i);
    console.log('  [PASS] model arguments, state, board, wake, resume, and compatibility');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function testCodexMissingProfileFallback() {
  console.log('\n=== Testing Codex Missing Profile Fallback ===');
  const tmp = mkdtempSync(join(tmpdir(), 'p1-profile-'));
  try {
    const codexHome = join(tmp, 'empty-codex-home');
    const repo = join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    const fakeBin = join(tmp, 'fake-codex.sh');
    const argsLog = join(tmp, 'args.txt');
    writeFileSync(fakeBin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsLog}"\nprintf '{"type":"thread.started","thread_id":"t-1"}\\n{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\\n'\n`);
    chmodSync(fakeBin, 0o755);

    const env = { CODEX_HOME: codexHome, CODEX_BIN: fakeBin };
    const initRes = run('node', [CODEX_DISPATCH, 'swarm', 'init', '--cwd', repo, '--title', 'Fallback Test'], { env });
    assert.equal(initRes.code, 0, initRes.stderr);
    const sid = initRes.stdout.match(/swarm:\s+(\S+)/i)[1];

    const addChild = spawn('node', [CODEX_DISPATCH, 'swarm', 'add', '--swarm', sid, '-'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    addChild.stdout.on('data', (c) => (stdout += c));
    addChild.stderr.on('data', (c) => (stderr += c));
    addChild.stdin.write(JSON.stringify([{ name: 'p1', profile: 'luna', sandbox: 'read-only', workspace: 'inherit', brief: 'ping' }]));
    addChild.stdin.end();
    const code = await new Promise((r) => addChild.on('close', r));
    assert.equal(code, 0, `fallback add failed: ${stdout}\n${stderr}`);
    const passedArgs = readFileSync(argsLog, 'utf8');
    assert.ok(!passedArgs.split('\n').includes('-p'), `should omit -p when luna.config.toml is missing, got:\n${passedArgs}`);
    console.log('  [PASS] missing luna.config.toml fell back cleanly to default Codex config');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testCrossEngineBoardAndConcurrency() {
  console.log('\n=== Testing Cross-Engine Shared Board & Concurrent Posts ===');
  const tmp = mkdtempSync(join(tmpdir(), 'p1-cross-'));
  try {
    const codexHome = join(tmp, 'codex-home');
    const dshHome = join(tmp, 'dsh-home');
    const repo = join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    const sharedBoard = join(tmp, 'shared-board.md');

    const cInit = run('node', [CODEX_DISPATCH, 'swarm', 'init', '--cwd', repo, '--title', 'Cross Codex', '--goal', 'Shared board test', '--board', sharedBoard], { env: { CODEX_HOME: codexHome } });
    assert.equal(cInit.code, 0, cInit.stderr);
    const cId = cInit.stdout.match(/swarm:\s+(\S+)/i)[1];

    const dInit = run('node', [DSH_DISPATCH, 'swarm', 'init', '--cwd', repo, '--title', 'Cross DSH', '--goal', 'Shared board test', '--board', sharedBoard], { env: { DSH_HOME: dshHome } });
    assert.equal(dInit.code, 0, dInit.stderr);
    const dId = dInit.stdout.match(/swarm:\s+(\S+)/i)[1];

    const afterBothInit = readFileSync(sharedBoard, 'utf8');
    assert.ok(afterBothInit.includes('# Cross Codex'), 'second engine overwrote existing board!');
    console.log('  [PASS] second engine attached to existing board without overwriting');

    // 10 concurrent posts (5 Codex + 5 DSH)
    const tasks = [];
    for (let i = 0; i < 5; i++) {
      tasks.push(runAsync('node', [CODEX_DISPATCH, 'swarm', 'post', '--swarm', cId, '--author', `codex-${i}`, '-m', `MSG_CODEX_${i}`], { env: { CODEX_HOME: codexHome } }));
      tasks.push(runAsync('node', [DSH_DISPATCH, 'swarm', 'post', '--swarm', dId, '--author', `dsh-${i}`, '-m', `MSG_DSH_${i}`], { env: { DSH_HOME: dshHome } }));
    }
    const results = await Promise.all(tasks);
    for (const r of results) assert.equal(r.code, 0, `concurrent post failed: ${r.stderr}`);
    const boardContent = readFileSync(sharedBoard, 'utf8');
    for (let i = 0; i < 5; i++) {
      assert.ok(boardContent.includes(`MSG_CODEX_${i}`), `missing MSG_CODEX_${i}`);
      assert.ok(boardContent.includes(`MSG_DSH_${i}`), `missing MSG_DSH_${i}`);
    }
    console.log('  [PASS] 10 concurrent cross-engine board posts intact');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testDshPrefsAndOverride() {
  console.log('\n=== Testing DSH preferences and dispatch overrides ===');
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-prefs-'));
  try {
    const home = join(tmp, 'home');
    const prefsFile = join(home, 'worker-prefs.json');
    const defaults = { tier: 'auto', effort: '', updatedAt: null };
    const status = await getStatus({}, { dshHome: home, appDataDirs: [], apiKey: null });
    assert.deepEqual(status.prefs, defaults);
    assert.deepEqual(status.tiers, [
      { id: 'flash', model: 'deepseek-flash', efforts: ['low', 'high', 'max'], available: true },
      { id: 'pro', model: 'deepseek-v4-pro', efforts: ['high', 'max'], available: true }
    ]);
    assert.deepEqual(readTierCatalog(tmp).map(t => ({ efforts: t.efforts, available: t.available })), [
      { efforts: [], available: false }, { efforts: [], available: false }
    ]);
    mkdirSync(home, { recursive: true });
    writeFileSync(prefsFile, '{broken');
    assert.deepEqual(readDshPrefs(home), defaults);
    const updated = updateDshPrefs({ tier: 'pro', effort: 'max' }, { dshHome: home });
    assert.equal(updated.ok, true);
    assert.deepEqual(JSON.parse(readFileSync(prefsFile, 'utf8')), updated.prefs);
    assert.equal(statSync(prefsFile).mode & 0o777, 0o600);
    assert.deepEqual(resolveDshSelection(home, { tier: 'flash', effort: 'low' }), { tier: 'pro', effort: 'max', overriddenByPrefs: { tier: true, effort: true } });
    for (const patch of [{ tier: 'turbo' }, { effort: 'medium' }, { updatedAt: 'fake' }, null, []]) {
      assert.ok(updateDshPrefs(patch, { dshHome: home }).error);
      assert.deepEqual(JSON.parse(readFileSync(prefsFile, 'utf8')), updated.prefs);
    }

    // Model overrides use the same identifier validation as Codex on read and write.
    const diskPrefs = { tier: 'flash', effort: 'low', updatedAt: '2026-12-07T00:00:00.000Z' };
    for (const model of ['x y', '-legacy', 'bad\nmodel']) {
      writeFileSync(prefsFile, JSON.stringify({ ...diskPrefs, model }));
      assert.deepEqual(readDshPrefs(home), diskPrefs);
    }
    const diskBefore = readFileSync(prefsFile, 'utf8');
    for (const model of [' ', ' leading', 'trailing ', 'x y', 'x\ny', 'x\ty', '-model', 'bad\u0000model', null, 42]) {
      assert.throws(() => writeDshPrefs(home, { model }), /Invalid model/);
      assert.equal(readFileSync(prefsFile, 'utf8'), diskBefore);
      assert.deepEqual(readDshPrefs(home), diskPrefs);
    }
    const stripped = writeDshPrefs(home, { effort: 'max' });
    assert.equal(Object.hasOwn(stripped, 'model'), false);
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(prefsFile, 'utf8')), 'model'), false);
    assert.equal(writeDshPrefs(home, { model: 'future/model-v8' }).model, 'future/model-v8');
    assert.equal(readDshPrefs(home).model, 'future/model-v8');
    assert.equal(resolveDshSelection(home, { model: 'caller' }).model, 'future/model-v8');
    const cleared = writeDshPrefs(home, { model: '' });
    assert.equal(Object.hasOwn(cleared, 'model'), false);
    assert.deepEqual(readDshPrefs(home), { tier: cleared.tier, effort: cleared.effort, updatedAt: cleared.updatedAt });
    assert.equal(resolveDshSelection(home, { model: 'caller' }).model, 'caller');
    const restored = writeDshPrefs(home, { tier: 'pro', effort: 'max' });
    assert.deepEqual(readDshPrefs(home), restored);

    const repo = initTempGitRepo(tmp).repo;
    const fakeBin = join(tmp, 'fake-dsh');
    const argsLog = join(tmp, 'args.jsonl');
    writeFileSync(fakeBin, `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(process.env.ARGS_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.log(JSON.stringify({type:'final', text:'ok'}));\n`);
    chmodSync(fakeBin, 0o755);
    const env = { DSH_HOME: home, DSH_BIN: fakeBin, ARGS_LOG: argsLog, DSH_PATCH_PATH: '', DSH_USE_ENV_AUTH: '1', DEEPSEEK_API_KEY: '' };
    const call = (args, input) => {
      const result = run('node', [DSH_DISPATCH, ...args], { env, input });
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
      return result;
    };
    const spec = name => JSON.stringify([{ name, tier: 'flash', effort: 'low', brief: 'verify prefs' }]);
    call(['single', '--cwd', repo, '--tier', 'flash', '--effort', 'low', '-'], 'verify\n');
    const init = call(['swarm', 'init', '--cwd', repo, '--title', 'Preference Test']);
    const id = init.stdout.match(/swarm:\s+(\S+)/i)[1];
    call(['swarm', 'add', '--swarm', id, '-'], spec('forced'));
    call(['swarm', 'wake', '--swarm', id, '-'], JSON.stringify([{ name: 'forced', tier: 'flash', effort: 'low', message: 'wake' }]));
    call(['swarm', 'run', '--cwd', repo, '--title', 'Run preference test', '-'], spec('run-worker'));
    let calls = readFileSync(argsLog, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(calls.length, 4);
    for (const args of calls) assert.ok(args.some(arg => arg.endsWith('/pro-max.yml')), JSON.stringify(args));
    assert.equal(updateDshPrefs({ tier: 'auto', effort: '' }, { dshHome: home }).ok, true);
    call(['single', '--cwd', repo, '--tier', 'flash', '--effort', 'low', '-'], 'verify\n');
    call(['swarm', 'add', '--swarm', id, '-'], spec('restored'));
    calls = readFileSync(argsLog, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(calls.length, 6);
    for (const args of calls.slice(4)) {
      assert.ok(args.some(arg => arg.endsWith('/effort-low.yml')), JSON.stringify(args));
      assert.ok(!args.some(arg => arg.endsWith('/pro-max.yml')), JSON.stringify(args));
    }
    console.log('  [PASS] preferences, catalog, validation, and single/swarm override and restore');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function testPrefsDispatchNoticesAndPersistence() {
  console.log('\n=== Testing prefs override notices and persisted selections ===');
  const tmp = mkdtempSync(join(tmpdir(), 'prefs-dispatch-'));
  try {
    const repo = initTempGitRepo(tmp).repo;
    const codexHome = join(tmp, 'codex-home'), dshHome = join(tmp, 'dsh-home');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(dshHome, { recursive: true });
    const codexLog = join(tmp, 'codex-args.jsonl'), dshLog = join(tmp, 'dsh-args.jsonl');
    const codexBin = join(tmp, 'fake-codex.cjs'), dshBin = join(tmp, 'fake-dsh');
    writeFileSync(codexBin, `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(process.env.ARGS_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.log(JSON.stringify({type:'thread.started',thread_id:'prefs-thread'}));\nconsole.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}}));\n`);
    writeFileSync(dshBin, `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(process.env.ARGS_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.log(JSON.stringify({type:'final', text:'ok'}));\n`);
    chmodSync(codexBin, 0o755);
    chmodSync(dshBin, 0o755);
    const codexEnv = { CODEX_HOME: codexHome, CODEX_BIN: codexBin, ARGS_LOG: codexLog, CODEX_SANDBOX_EXEC_BIN: '/usr/bin/true' };
    const dshEnv = { DSH_HOME: dshHome, DSH_BIN: dshBin, ARGS_LOG: dshLog, DSH_PATCH_PATH: '', DSH_USE_ENV_AUTH: '1', DEEPSEEK_API_KEY: '', OPENCODE_API_KEY: '' };
    const codexPrefs = require('../plugins/codex-worker/lib/prefs.cjs');
    const cleanOutput = result => {
      assert.doesNotMatch(result.stderr + result.stdout, /effective=|requested=|overridden_by_prefs|prefs override/);
    };
    const codexCall = (args, input) => {
      const result = run('node', [CODEX_DISPATCH, ...args], { env: codexEnv, input });
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
      cleanOutput(result);
      return result;
    };
    const dshCall = (args, input, env = {}) => {
      const result = run('node', [DSH_DISPATCH, ...args], { env: { ...dshEnv, ...env }, input });
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
      cleanOutput(result);
      return result;
    };
    const lastArgs = log => JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1));

    // Codex: the immediate stderr notice reports the clean selected model/effort.
    codexPrefs.writePrefs(codexHome, { profile: 'terra', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' });
    const codexSingle = codexCall(['single', '--cwd', repo, '--skip-git-repo-check', '--profile', 'luna', '--effort', 'low'], 'notice\n');
    assert.match(codexSingle.stderr, /^\[codex-dispatch\] single: gpt-6\.2-sol\/xhigh$/m);
    assert.doesNotMatch(codexSingle.stderr, /swarm:/);
    let codexTasks = JSON.parse(readFileSync(join(codexHome, 'codex-worker-state.json'), 'utf8')).tasks;
    assert.equal(codexTasks.at(-1).reasoningEffort, 'xhigh');
    assert.equal(codexTasks.at(-1).overriddenByPrefs, undefined);

    codexPrefs.writePrefs(codexHome, { profile: 'auto', model: '', reasoningEffort: '' });
    const codexAuto = codexCall(['single', '--cwd', repo, '--skip-git-repo-check', '--profile', 'luna', '--effort', 'low'], 'auto\n');
    assert.doesNotMatch(codexAuto.stderr, /\[codex-dispatch\]/);

    // Codex: swarm add persists reasoningEffort and the recorded value is inherited on wake.
    codexPrefs.writePrefs(codexHome, { profile: 'terra', reasoningEffort: 'high' });
    const codexInit = codexCall(['swarm', 'init', '--cwd', repo, '--title', 'Prefs Codex']);
    const codexSwarm = codexInit.stdout.match(/swarm:\s+(\S+)/i)[1];
    const codexAdd = codexCall(['swarm', 'add', '--swarm', codexSwarm, '-'], JSON.stringify([
      { name: 'prefs-worker', profile: 'luna', reasoningEffort: 'low', sandbox: 'read-only', workspace: 'inherit', brief: 'prefs' }
    ]));
    assert.match(codexAdd.stderr, /^\[codex-dispatch\] @prefs-worker: terra\/high$/m);
    const codexStatePath = join(codexHome, 'swarms', codexSwarm, 'swarm.json');
    const codexState = () => JSON.parse(readFileSync(codexStatePath, 'utf8'));
    assert.equal(codexState().workers['prefs-worker'].reasoningEffort, 'high');
    assert.equal(codexState().workers['prefs-worker'].overriddenByPrefs, undefined);

    codexPrefs.writePrefs(codexHome, { profile: 'auto', model: '', reasoningEffort: '' });
    const codexWakeAuto = codexCall(['swarm', 'wake', '--swarm', codexSwarm, '--name', 'prefs-worker', '-m', 'continue']);
    assert.doesNotMatch(codexWakeAuto.stderr, /\[codex-dispatch\]/);
    let wakeArgs = lastArgs(codexLog);
    assert.deepEqual(codexConfig(wakeArgs, 'model_reasoning_effort'), ['model_reasoning_effort=high']);
    assert.equal(codexState().workers['prefs-worker'].reasoningEffort, 'high');

    codexPrefs.writePrefs(codexHome, { profile: 'auto', model: '', reasoningEffort: 'max' });
    const codexWakeOverridden = codexCall(['swarm', 'wake', '--swarm', codexSwarm, '--name', 'prefs-worker', '-m', 'max']);
    assert.match(codexWakeOverridden.stderr, /^\[codex-dispatch\] @prefs-worker: terra\/max$/m);
    wakeArgs = lastArgs(codexLog);
    assert.deepEqual(codexConfig(wakeArgs, 'model_reasoning_effort'), ['model_reasoning_effort=max']);
    assert.equal(codexState().workers['prefs-worker'].reasoningEffort, 'max');
    assert.equal(codexState().workers['prefs-worker'].overriddenByPrefs, undefined);
    codexCall(['swarm', 'status', '--swarm', codexSwarm]);
    const codexBoard = codexInit.stdout.match(/Board:\s+(\S+)/i)[1];
    assert.doesNotMatch(readFileSync(codexBoard, 'utf8'), /effective=|requested=|overridden_by_prefs|prefs override/);

    // DSH: model overrides are only effective (and therefore advertised) under
    // OpenCode Go auth, matching resolvePatches()'s runtime model patch.
    const patchFilesFrom = (args) => {
      const files = [];
      for (let i = 0; i < args.length; i++) if (args[i] === '--patch' && args[i + 1]) files.push(args[i + 1]);
      return files;
    };
    const patchTexts = (args) => patchFilesFrom(args).map(file => readFileSync(file, 'utf8'));

    writeDshPrefs(dshHome, { tier: 'pro', model: 'future/model-v8', effort: 'max' });
    const dshSingle = dshCall(['single', '--cwd', repo, '--tier', 'flash', '--effort', 'low', '-'], 'notice\n', { OPENCODE_API_KEY: 'test-key' });
    assert.match(dshSingle.stderr, /^\[dsh-dispatch\] single: future\/model-v8\/max$/m);
    assert.doesNotMatch(dshSingle.stderr, /swarm:/);
    const dshTasks = JSON.parse(readFileSync(join(dshHome, 'dsh-worker-state.json'), 'utf8')).tasks;
    const dshSingleTask = dshTasks.find(task => task.id === 'single');
    assert.equal(dshSingleTask.model, 'future/model-v8');
    assert.equal(dshSingleTask.overriddenByPrefs, undefined);
    const singlePatchTexts = patchTexts(lastArgs(dshLog));
    assert.ok(singlePatchTexts.some(text => text.includes('provider: opencode-go') && text.includes('future/model-v8')), 'OpenCode Go model override must generate a runtime model patch');

    // Desktop auth: the unapplied model is not announced, persisted, or patched.
    writeDshPrefs(dshHome, { tier: 'pro', model: 'future/model-v8', effort: 'max' });
    const dshSingleDesktop = dshCall(['single', '--cwd', repo, '--tier', 'flash', '--effort', 'low', '-'], 'desktop\n');
    assert.match(dshSingleDesktop.stderr, /^\[dsh-dispatch\] single: pro\/max$/m);
    assert.doesNotMatch(dshSingleDesktop.stderr, /future\/model-v8/);
    const dshDesktopTask = JSON.parse(readFileSync(join(dshHome, 'dsh-worker-state.json'), 'utf8')).tasks.find(task => task.id === 'single');
    assert.equal(dshDesktopTask.model, '');
    assert.equal(dshDesktopTask.overriddenByPrefs, undefined);
    assert.equal(patchTexts(lastArgs(dshLog)).some(text => text.includes('future/model-v8')), false);

    // Standard DeepSeek API auth (not OpenCode Go): same stripping behavior.
    writeDshPrefs(dshHome, { tier: 'pro', model: 'future/model-v8', effort: 'max' });
    const dshSingleDeepSeek = dshCall(['single', '--cwd', repo, '--tier', 'flash', '--effort', 'low', '-'], 'standard api\n', { DEEPSEEK_API_KEY: 'test-key' });
    assert.match(dshSingleDeepSeek.stderr, /^\[dsh-dispatch\] single: pro\/max$/m);
    assert.doesNotMatch(dshSingleDeepSeek.stderr, /future\/model-v8/);
    assert.equal(JSON.parse(readFileSync(join(dshHome, 'dsh-worker-state.json'), 'utf8')).tasks.find(task => task.id === 'single').model, '');

    writeDshPrefs(dshHome, { tier: 'auto', model: '', effort: '' });
    const dshAuto = dshCall(['single', '--cwd', repo, '--tier', 'flash', '--effort', 'low', '-'], 'auto\n');
    assert.doesNotMatch(dshAuto.stderr, /\[dsh-dispatch\]/);

    // DSH: swarm add/wake follow the same auth contract, and status renders
    // the recorded selection rather than live worker-prefs.json.
    writeDshPrefs(dshHome, { tier: 'pro', model: 'future/model-v8', effort: 'max' });
    const dshInit = dshCall(['swarm', 'init', '--cwd', repo, '--title', 'Prefs DSH']);
    const dshSwarm = dshInit.stdout.match(/swarm:\s+(\S+)/i)[1];
    const dshBoard = dshInit.stdout.match(/Board:\s+(\S+)/i)[1];
    const dshAdd = dshCall(['swarm', 'add', '--swarm', dshSwarm, '-'], JSON.stringify([
      { name: 'forced', tier: 'flash', effort: 'low', brief: 'prefs' }
    ]), { OPENCODE_API_KEY: 'test-key' });
    assert.match(dshAdd.stderr, /^\[dsh-dispatch\] @forced: future\/model-v8\/max$/m);
    const dshStatePath = join(dshHome, 'swarms', dshSwarm, 'swarm.json');
    const dshState = () => JSON.parse(readFileSync(dshStatePath, 'utf8'));
    assert.equal(dshState().workers.forced.model, 'future/model-v8');
    assert.equal(dshState().workers.forced.overriddenByPrefs, undefined);
    assert.ok(patchTexts(lastArgs(dshLog)).some(text => text.includes('provider: opencode-go') && text.includes('future/model-v8')), 'OpenCode Go swarm add must pass the runtime model patch');

    // Wake without OpenCode Go: strip the recorded/inherited model everywhere.
    writeDshPrefs(dshHome, { tier: 'pro', model: 'future/model-v8', effort: 'max' });
    const dshWakeDesktop = dshCall(['swarm', 'wake', '--swarm', dshSwarm, '-'], JSON.stringify([{ name: 'forced', tier: 'flash', effort: 'low', message: 'wake' }]));
    assert.match(dshWakeDesktop.stderr, /^\[dsh-dispatch\] @forced: pro\/max$/m);
    assert.doesNotMatch(dshWakeDesktop.stderr, /future\/model-v8/);
    assert.equal(dshState().workers.forced.model, '');
    assert.equal(dshState().workers.forced.overriddenByPrefs, undefined);
    assert.equal(patchTexts(lastArgs(dshLog)).some(text => text.includes('future/model-v8')), false);
    const wakeBoardLine = readFileSync(dshBoard, 'utf8').split('\n').filter(line => line.includes('@forced (')).at(-1);
    assert.match(wakeBoardLine, /\(pro\/max\): wake/);
    assert.doesNotMatch(wakeBoardLine, /future\/model-v8/);

    writeDshPrefs(dshHome, { tier: 'flash', model: '', effort: 'low' });
    const dshStatus = dshCall(['swarm', 'status', '--swarm', dshSwarm]);
    assert.match(dshStatus.stdout, /@forced \[[^\]]+\] \(pro\/max, /);
    assert.doesNotMatch(dshStatus.stdout, /future\/model-v8/);
    assert.doesNotMatch(readFileSync(dshBoard, 'utf8'), /effective=|requested=|overridden_by_prefs|prefs override/);
    for (const [home, file] of [[codexHome, 'codex-worker-state.json'], [dshHome, 'dsh-worker-state.json']]) {
      for (const task of JSON.parse(readFileSync(join(home, file), 'utf8')).tasks) assert.equal(task.overriddenByPrefs, undefined);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testStatusOnlyHook() {
  console.log('\n=== Testing status-only hook contract ===');
  for (const path of ['../plugins/dsh-worker/hooks.json', '../plugins/dsh-worker/bin/dsh-prefs-hook.mjs']) {
    assert.equal(existsSync(new URL(path, import.meta.url)), false, `${path} must remain absent`);
  }
  const home = mkdtempSync(join(tmpdir(), 'status-only-hook-'));
  try {
    require('../plugins/codex-worker/lib/prefs.cjs').writePrefs(home, { profile: 'terra', model: 'gpt-6.2-sol', reasoningEffort: 'high' });
    const hook = payload => {
      const result = run('node', [CODEX_STATUS, '--hook'], { env: { CODEX_HOME: home }, input: JSON.stringify(payload) });
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    for (const lastUserInput of ['plain prompt', '/codex-worker']) {
      for (const invocationNum of [0, 1]) {
        assert.deepEqual(hook({ lastUserInput, invocationNum, conversationId: 'status-only-test', artifactDirectoryPath: home }), {});
      }
    }
    const result = hook({ lastUserInput: '/codex-status' });
    assert.equal(result.terminationBehavior, 'terminate');
    assert.equal(result.injectSteps.length, 1);
    assert.deepEqual(Object.keys(result.injectSteps[0]), ['errorMessage']);
    assert.equal(typeof result.injectSteps[0].errorMessage.userMessage, 'string');
    assert.deepEqual(readdirSync(home), ['worker-prefs.json']);
    console.log('  [PASS] no preference hooks or state; explicit status uses errorMessage');
  } finally { rmSync(home, { recursive: true, force: true }); }
}

async function testDshSidecarPlanA() {
  console.log('\n=== Testing DSH Sidecar Plan A ===');
  const basePayload = (currency, total, granted, toppedUp) => ({
    is_available: true,
    balance_infos: [{ currency, total_balance: String(total), granted_balance: String(granted), topped_up_balance: String(toppedUp) }]
  });
  let cnyCalls = 0;
  const cnyFetch = async () => {
    cnyCalls++;
    return { ok: true, json: async () => basePayload('CNY', 12.5, 2.5, 10) };
  };
  const cny = await fetchApiBalance({ apiKey: 'verify-cny-key', fetchImpl: cnyFetch });
  assert.deepEqual(cny, { available: true, currency: 'CNY', total: 12.5, granted: 2.5, toppedUp: 10, formatted: '¥12.50' });
  assert.deepEqual(await fetchApiBalance({ apiKey: 'verify-cny-key', fetchImpl: cnyFetch }), cny);
  assert.equal(cnyCalls, 1, 'balance result should be cached for 60 seconds');
  const realNow = Date.now;
  try {
    const now = realNow();
    Date.now = () => now + 60_001;
    assert.deepEqual(await fetchApiBalance({ apiKey: 'verify-cny-key', fetchImpl: cnyFetch }), cny);
    assert.equal(cnyCalls, 2, 'balance cache should expire after 60 seconds');
  } finally { Date.now = realNow; }

  const usd = await fetchApiBalance({
    apiKey: 'verify-usd-key',
    fetchImpl: async () => ({ ok: true, json: async () => basePayload('USD', 3.75, 1, 2.75) })
  });
  assert.equal(usd.formatted, '$3.75', 'USD balance should be parsed and formatted');
  const failed = await fetchApiBalance({ apiKey: 'verify-failure-key', fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(failed, null, 'balance failures should quietly return null');
  console.log('  [PASS] CNY/USD balance parsing, 60s cache, and quiet failure');

  const tmp = mkdtempSync(join(tmpdir(), 'dsh-sidecar-plan-a-'));
  try {
    const dshHome = join(tmp, 'dsh-home');
    mkdirSync(dshHome, { recursive: true });
    writeFileSync(join(dshHome, 'dsh-worker-state.json'), JSON.stringify({ tasks: [{
      id: 'desktop-status', status: 'completed', startedAt: Date.parse('2026-12-07T01:00:00Z'), updatedAt: Date.now(),
      usage: { inputTokens: 40, cacheReadTokens: 60, outputTokens: 10 }
    }] }));
    const status = await getStatus({}, { dshHome, appDataDirs: [], apiKey: null });
    assert.equal(status.authMode, 'Desktop');
    assert.equal(status.summary.cacheHitRate, 60, 'cacheHitRate should use cacheRead / (input + cacheRead)');
    assert.equal(status.summary.totalCostCny, status.displayedAgents[0].costCny);
    assert.equal(status.summary.totalCostCny, estimateCostCny({ inputTokens: 40, cacheReadTokens: 60, outputTokens: 10 }, 'flash', Date.parse('2026-12-07T01:00:00Z')));
    assert.equal(Object.hasOwn(status.summary, 'costUsd'), false);
    assert.equal(Object.hasOwn(status.summary, 'totalCostUsd'), false);
    assert.equal(Object.hasOwn(status.displayedAgents[0], 'costUsd'), false);
    assert.equal(Object.hasOwn(status.displayedAgents[0], 'totalCostUsd'), false);
    console.log('  [PASS] Desktop status reports cacheHitRate and estimated cost');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testDshAuthAndCost() {
  console.log('\n=== Testing DSH auth and CNY costs ===');
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-auth-test-'));
  const originalKey = process.env.DEEPSEEK_API_KEY;
  const originalBase = process.env.DEEPSEEK_BASE_URL;
  try {
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_BASE_URL;
    const authFile = join(tmp, 'worker-auth.json');
    assert.equal(resolveAuthConfig(tmp).mode, 'desktop');
    writeFileSync(authFile, '{invalid');
    assert.equal(resolveAuthConfig(tmp).mode, 'desktop');
    writeFileSync(authFile, JSON.stringify({ mode: 'api', apiKey: 'fixture-file-key', baseUrl: 'https://example.invalid/v1' }));
    assert.deepEqual(resolveAuthConfig(tmp), { mode: 'api', apiKey: 'fixture-file-key', baseUrl: 'https://example.invalid/v1' });
    const payload = { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '42.50', granted_balance: '2.50', topped_up_balance: '40' }] };
    const fetchImpl = async (url, options) => {
      assert.equal(url, 'https://example.invalid/user/balance');
      assert.equal(options.headers.Authorization, 'Bearer fixture-file-key');
      return { ok: true, json: async () => payload };
    };
    let status = await getStatus({}, { dshHome: tmp, appDataDirs: [], fetchImpl });
    assert.equal(status.authMode, 'API Key');
    assert.equal(status.balance.formatted, '¥42.50');
    writeFileSync(authFile, JSON.stringify({ mode: 'desktop', apiKey: 'fixture-file-key' }));
    assert.equal(resolveAuthConfig(tmp).mode, 'desktop');
    status = await getStatus({}, { dshHome: tmp, appDataDirs: [], fetchImpl });
    assert.equal(status.authMode, 'Desktop');
    assert.equal(status.balance, null);
    process.env.DEEPSEEK_API_KEY = 'fixture-env-key';
    process.env.DEEPSEEK_BASE_URL = 'https://env.invalid';
    assert.deepEqual(resolveAuthConfig(tmp), { mode: 'api', apiKey: 'fixture-env-key', baseUrl: 'https://env.invalid' });
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_BASE_URL;

    // Profile switches preserve every key, clear stale models, and never return keys.
    const profileFile = { active: 'go', profiles: {
      go: { label: 'OpenCode Go', mode: 'api', provider: 'opencode-go', apiKey: 'oc_fixture_secret_123', baseUrl: '' },
      official: { label: 'Official', mode: 'api', apiKey: 'sk_fixture_secret_456', baseUrl: '' },
      desktop: { label: 'Desktop', mode: 'desktop' }
    } };
    writeFileSync(authFile, JSON.stringify(profileFile));
    assert.equal(resolveAuthConfig(tmp).provider, 'opencode-go');
    updateDshPrefs({ model: 'stale-model' }, { dshHome: tmp });
    const switchOptions = { dshHome: tmp, appDataDirs: [], fetchImpl: async () => ({ ok: false }) };
    const switched = await updateDshPrefs({ authProfile: 'official' }, switchOptions);
    assert.equal(switched.ok, true);
    assert.equal(switched.authProfile, 'official');
    assert.equal(switched.authMode, 'API Key');
    assert.equal(switched.prefs.model, undefined);
    assert.equal(resolveAuthConfig(tmp).apiKey, 'sk_fixture_secret_456');
    assert.deepEqual(JSON.parse(readFileSync(authFile, 'utf8')).profiles, profileFile.profiles);
    assert.equal(statSync(authFile).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(switched).includes('fixture_secret'));
    process.env.DEEPSEEK_API_KEY = 'environment_fixture_secret';
    const envStatus = await getStatus({}, switchOptions);
    assert.equal(envStatus.authOverride, 'DEEPSEEK_API_KEY');
    assert.ok(!JSON.stringify(envStatus).includes('environment_fixture_secret'));
    assert.equal(resolveAuthConfig(tmp).apiKey, 'environment_fixture_secret');
    delete process.env.DEEPSEEK_API_KEY;
    assert.ok((await updateDshPrefs({ authProfile: 'missing' }, switchOptions)).error);
    writeFileSync(authFile, JSON.stringify({ mode: 'api', apiKey: 'legacy_fixture_secret' }));
    await updateDshPrefs({ authProfile: 'desktop' }, switchOptions);
    assert.equal(resolveAuthConfig(tmp).mode, 'desktop');
    await updateDshPrefs({ authProfile: 'default' }, switchOptions);
    assert.equal(resolveAuthConfig(tmp).apiKey, 'legacy_fixture_secret');
    writeFileSync(authFile, JSON.stringify({ mode: 'desktop', apiKey: 'fixture-file-key' }));

    const fakeBin = join(tmp, 'fake-dsh');
    const observed = join(tmp, 'observed.json');
    writeFileSync(fakeBin, `#!/usr/bin/env node\nconst fs = require('fs');\nfs.writeFileSync(process.env.OBSERVED, JSON.stringify({ key: process.env.DEEPSEEK_API_KEY === 'fixture-file-key' ? 'file' : process.env.DEEPSEEK_API_KEY === 'fixture-env-key' ? 'env' : 'none', base: process.env.DEEPSEEK_BASE_URL || '', patch: process.argv.some(x => x.endsWith('account-auth.yml')) }));\nconsole.log(JSON.stringify({type:'final', text:'ok'}));\n`);
    chmodSync(fakeBin, 0o755);
    const prompt = join(tmp, 'prompt.txt');
    writeFileSync(prompt, 'test');
    const env = { DSH_HOME: tmp, DSH_BIN: fakeBin, OBSERVED: observed, DEEPSEEK_API_KEY: '', DEEPSEEK_BASE_URL: '', DSH_PATCH_PATH: '', DSH_USE_ENV_AUTH: '' };
    const invoke = (extra = {}) => {
      const result = run('node', [DSH_DISPATCH, 'single', '--cwd', tmp, prompt], { env: { ...env, ...extra } });
      assert.equal(result.code, 0, result.stderr);
      assert.ok(!result.stdout.includes('fixture-file-key') && !result.stdout.includes('fixture-env-key'));
      return JSON.parse(readFileSync(observed, 'utf8'));
    };
    assert.deepEqual(invoke(), { key: 'none', base: '', patch: true });
    writeFileSync(authFile, JSON.stringify({ mode: 'api', apiKey: 'fixture-file-key', baseUrl: 'https://example.invalid/v1' }));
    assert.deepEqual(invoke(), { key: 'file', base: 'https://example.invalid/v1', patch: false });
    assert.deepEqual(invoke({ DEEPSEEK_API_KEY: 'fixture-env-key', DEEPSEEK_BASE_URL: 'https://env.invalid' }), { key: 'env', base: 'https://env.invalid', patch: false });
    writeFileSync(authFile, JSON.stringify({ apiKey: 'fixture-file-key' }));
    assert.equal(invoke().key, 'file');
    assert.ok(!readFileSync(join(tmp, 'dsh-worker-state.json'), 'utf8').includes('fixture-file-key'));

    const usage = { inputTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6 };
    const offPeak = Date.parse('2026-12-07T00:59:59Z');
    const peak = Date.parse('2026-12-07T01:00:00Z');
    assert.equal(isPeakBeijing(peak), true);
    assert.equal(isPeakBeijing(Date.parse('2026-12-07T04:00:00Z')), false);
    assert.equal(isPeakBeijing(Date.parse('2026-12-07T06:00:00Z')), true);
    assert.equal(isPeakBeijing(Date.parse('2026-12-07T10:00:00Z')), false);
    assert.equal(isPeakBeijing(Date.parse('2026-12-06T01:00:00Z')), false);
    assert.equal(estimateCostCny(usage, 'flash', offPeak), 5.02);
    assert.equal(estimateCostCny(usage, 'deepseek-flash', peak), 10.04);
    assert.equal(estimateCostCny(usage, 'deepseek-pro', offPeak), 18.15);
    assert.equal(estimateCostCny(usage, 'pro', peak), 36.3);
    console.log('  [PASS] file, Desktop and environment authentication; CNY off-peak and peak prices');
  } finally {
    if (originalKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.DEEPSEEK_BASE_URL; else process.env.DEEPSEEK_BASE_URL = originalBase;
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testNestedSeatbeltAndBlockedStatus() {
  console.log('\n=== Testing nested Seatbelt and blocked status ===');
  const tmp = mkdtempSync(join(tmpdir(), 'worker-blocked-'));
  try {
    const fake = join(tmp, 'worker');
    const probe = join(tmp, 'probe');
    const calls = join(tmp, 'calls');
    writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(process.env.CALLS, 'x');
const text = process.env.RECEIPT || 'status: PASS';
console.log(JSON.stringify(process.env.ENGINE === 'codex' ? {type:'item.completed',item:{type:'agent_message',text}} : {type:'final',text}));
`);
    writeFileSync(probe, '#!/bin/sh\nexit "${PROBE_EXIT:-0}"\n');
    chmodSync(fake, 0o755); chmodSync(probe, 0o755);
    const base = { CODEX_HOME: join(tmp, 'codex'), DSH_HOME: join(tmp, 'dsh'), CODEX_BIN: fake, DSH_BIN: fake, CODEX_SANDBOX_EXEC_BIN: probe, CALLS: calls, ENGINE: 'codex' };
    const state = (engine) => JSON.parse(readFileSync(join(base[engine === 'codex' ? 'CODEX_HOME' : 'DSH_HOME'], `${engine}-worker-state.json`), 'utf8')).tasks.at(engine === 'codex' ? -1 : 0);
    const single = (engine, extra = {}, args = []) => run('node', [engine === 'codex' ? CODEX_DISPATCH : DSH_DISPATCH, 'single', '--cwd', tmp, ...args, '-'], { env: { ...base, ENGINE: engine, ...extra }, input: 'test' });
    for (const sandbox of ['workspace-write', 'read-only']) {
      const r = single('codex', { PROBE_EXIT: '71' }, ['--sandbox', sandbox]);
      assert.equal(r.code, 71, r.stderr); assert.equal(existsSync(calls), false);
      assert.equal(state('codex').status, 'blocked'); assert.equal(state('codex').blockedReason, 'nested_sandbox');
    }
    assert.equal(single('codex', { PROBE_EXIT: '71' }, ['--sandbox', 'danger-full-access']).code, 0);
    assert.equal(readFileSync(calls, 'utf8'), 'x');
    assert.equal(single('codex', { PROBE_EXIT: '0' }).code, 0);
    assert.equal(readFileSync(calls, 'utf8'), 'xx');
    for (const engine of ['codex', 'dsh']) {
      const env = { ...base, ENGINE: engine, PROBE_EXIT: '0', RECEIPT: 'status: BLOCKED\nscope_compliance: UNKNOWN' };
      assert.equal(single(engine, env).code, 3); assert.equal(state(engine).status, 'blocked');
      assert.equal(state(engine).blockedReason, 'worker_reported_blocked');
      const dispatch = engine === 'codex' ? CODEX_DISPATCH : DSH_DISPATCH;
      const init = run('node', [dispatch, 'swarm', 'init', '--cwd', tmp, '--title', 'blocked'], { env });
      assert.equal(init.code, 0, init.stderr);
      const sid = init.stdout.match(/swarm:\s+(\S+)/i)[1];
      const add = run('node', [dispatch, 'swarm', 'add', '--swarm', sid, '-'], { env, input: JSON.stringify([{ name: 'blocked', workspace: 'inherit', brief: 'test' }]) });
      assert.notEqual(add.code, 0, add.stderr); assert.match(add.stdout, /\[BLOCKED\(3\)\]/);
      const swarm = JSON.parse(readFileSync(join(base[engine === 'codex' ? 'CODEX_HOME' : 'DSH_HOME'], 'swarms', sid, 'swarm.json'), 'utf8'));
      assert.equal(swarm.workers.blocked.state, 'blocked');
      assert.equal(swarm.workers.blocked.blockedReason, 'worker_reported_blocked');
      assert.equal(swarm.workers.blocked.receiptOutcome, 'blocked');
      const pass = single(engine, { RECEIPT: 'status: BLOCKED\nstatus: PASS\nbody BLOCKED sandbox-exec: sandbox_apply: Operation not permitted' });
      assert.equal(pass.code, 0, pass.stderr); assert.equal(state(engine).status, 'ok'); assert.equal(state(engine).blockedReason, undefined);
      const nested = single(engine, { RECEIPT: 'sandbox-exec: sandbox_apply: Operation not permitted' });
      assert.equal(nested.code, 71); assert.equal(state(engine).blockedReason, 'nested_sandbox');
    }
    console.log('  [PASS] sandbox preflight and worker receipts');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function testSwarmSidecarContract() {
  console.log('\n=== Testing both Swarm sidecar contracts ===');
  const tmp = mkdtempSync(join(tmpdir(), 'swarm-sidecar-'));
  try {
    const now = Date.now();
    const workers = Object.fromEntries(['waiting', 'done', 'fallback', 'running'].map(name => [name, {
      name, state: name === 'running' ? 'working' : name === 'done' ? 'done' : 'waiting',
      pid: process.pid, startedAt: now - 5000, updatedAt: now, usage: { totalTokens: 0 }
    }]));
    const posts = [
      ['coordinator', '@running: old running assignment'],
      ['running', 'old running report'],
      ['coordinator', '@waiting: old waiting assignment'],
      ['waiting', 'waiting report'],
      ['coordinator', '@done: old done assignment'],
      ['done', 'done report'],
      ['coordinator', '@fallback: old fallback assignment'],
      ...Array.from({ length: 10 }, (_, i) => ['other', `filler ${i}`])
    ];
    const board = posts.map(([author, body], i) => `### [2026-12-07 08:00:${String(i).padStart(2, '0')}] @${author}\n${body}\n`).join('\n');
    const codex = await import(CODEX_MAIN);
    for (const engine of ['codex', 'dsh']) {
      const home = join(tmp, engine), dir = join(home, 'swarms', 'ui-test');
      mkdirSync(dir, { recursive: true });
      const swarm = { swarmId: 'ui-test', conversationId: 'ui-test', cwd: tmp, updatedAt: now, workers: structuredClone(workers) };
      const statePath = join(dir, 'swarm.json');
      writeFileSync(statePath, JSON.stringify(swarm));
      writeFileSync(join(dir, 'board.md'), board);
      const status = () => engine === 'codex'
        ? codex.getStatus({ conversationId: 'ui-test' }, { codexHome: home, appDataDirs: [] })
        : getStatus({ conversationId: 'ui-test' }, { dshHome: home, appDataDirs: [], apiKey: null });
      const active = await status();
      assert.equal(active.boardPosts.length, 8, engine);
      assert.equal(active.allBoardPosts.length, posts.length, engine);
      assert.deepEqual(active.boardPosts, active.allBoardPosts.slice(0, 8), engine);
      assert.deepEqual(active.boardPosts.map(p => p.summary), posts.slice(-8).reverse().map(p => p[1]), engine);
      for (const post of active.allBoardPosts) {
        for (const key of ['id', 'time', 'fullTime', 'author', 'isCoordinator', 'target', 'agentId', 'summary', 'body', 'hasMore', 'head']) assert.ok(Object.hasOwn(post, key), `${engine}: post.${key}`);
        assert.equal(post.agentId, post.isCoordinator ? post.target : post.author, engine);
      }
      assert.equal(active.delegationFlow.length, 4, engine);
      assert.equal(active.delegationFlow[0].id, 'running', engine);
      for (const node of active.delegationFlow) {
        for (const key of ['id', 'name', 'from', 'status', 'task']) assert.equal(typeof node[key], 'string', `${engine}: flow.${key}`);
        assert.equal(node.from, 'coordinator', engine);
      }
      const running = active.displayedAgents.find(a => a.id === 'running');
      assert.equal(running.dispatchedBy, 'coordinator');
      assert.equal(running.currentTask, 'old running assignment');
      assert.equal(running.lastReport, 'old running report');
      assert.equal(running.activityText, running.currentTask);
      assert.equal(active.delegationFlow.find(a => a.id === 'fallback').task, 'old fallback assignment');

      const old = now - 25 * 60_000;
      Object.assign(swarm.workers.running, { startedAt: old, updatedAt: old, pid: 2147483647,
        childPid: process.pid, effectiveTimeoutSec: 1800, lastActivity: 'Running tool', lastActivityAt: now });
      writeFileSync(statePath, JSON.stringify(swarm));
      const projected = async () => (await status()).displayedAgents.find(a => a.id === 'running');
      assert.equal((await projected()).status, 'running');
      assert.match((await projected()).activityText, /^Running tool/);
      swarm.workers.running.effectiveTimeoutSec = 1200;
      swarm.workers.running.updatedAt = now;
      writeFileSync(statePath, JSON.stringify(swarm));
      assert.notEqual((await projected()).status, 'running', 'recent updates cannot extend the wall deadline');
      swarm.workers.running.state = 'waiting';
      writeFileSync(statePath, JSON.stringify(swarm));
      const inactive = await status();
      for (const [id, task, report] of [
        ['waiting', 'old waiting assignment', 'waiting report'],
        ['done', 'old done assignment', 'done report'],
        ['fallback', 'old fallback assignment', '']
      ]) {
        const agent = inactive.displayedAgents.find(a => a.id === id);
        assert.ok(agent, `${engine}: ${id}`);
        assert.equal(agent.dispatchedBy, 'coordinator');
        assert.equal(agent.currentTask, task);
        assert.equal(agent.lastReport, report);
        assert.equal(agent.activityText, report || task);
      }

      const html = readFileSync(fileURLToPath(new URL(`../plugins/${engine}-worker/sidecars/${engine}/index.html`, import.meta.url)), 'utf8');
      assert.match(html, /prefers-reduced-motion\s*:\s*reduce/);
      assert.match(html, /id="flow"/);
      assert.match(html, /id="modelToggle"[^>]*aria-expanded="true"/);
      assert.match(html, /\.flow\s*\{[^}]*overflow:\s*hidden/);
      assert.match(html, /svg\.graph\s*\{[^}]*overflow:\s*hidden/);
      assert.match(html, /\.flow-node-label\s*\{[^}]*text-overflow:\s*ellipsis/);
      assert.match(html, /\.name\s*\{[^}]*flex:\s*0 1 auto;\s*min-width:\s*0/);
      assert.match(html, /\.pill\s*\{[^}]*flex:\s*0 0 auto/);
      const elements = new Map();
      const element = id => {
        if (!elements.has(id)) elements.set(id, { hidden: false, style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute(k, v) { this[k] = v; }, addEventListener(k, fn) { this[k] = fn; } });
        return elements.get(id);
      };
      const timers = [];
      const timerElement = { dataset: { started: String(Date.now() - 5000) }, textContent: '' };
      const context = { document: { getElementById: element, querySelectorAll: selector => ['.timer', '[data-started]'].includes(selector) ? [timerElement] : [], addEventListener() {}, hidden: false },
        window: { addEventListener() {} }, location: { search: '' }, URLSearchParams, innerWidth: 800, innerHeight: 600,
        fetch: () => new Promise(() => {}), setInterval: (fn, ms) => timers.push({ fn, ms }), setTimeout() {}, clearTimeout() {} };
      const script = html.split('<script>')[1].split('</script>')[0];
      runInNewContext(script, context);
      const body = element(engine === 'codex' ? 'modelBody' : 'modelContent');
      element('modelToggle').onclick();
      assert.equal(body.hidden, true, `${engine}: model collapses`);
      assert.equal(element('modelToggle')['aria-expanded'], 'false');
      element('modelToggle').onclick();
      assert.equal(body.hidden, false, `${engine}: model expands`);
      assert.ok(timers.some(timer => timer.ms === 1000), `${engine}: 1s timer`);
      timerElement.textContent = '';
      timers.find(timer => timer.ms === 1000).fn();
      assert.match(timerElement.textContent, /^[1-9]\d*s$/, `${engine}: timer updates from startedAt`);
      runInNewContext(`boardPosts = ${JSON.stringify(active.boardPosts)}; allBoardPosts = ${JSON.stringify(active.allBoardPosts)};`, context);
      element('agents').click({ target: { closest: () => ({ dataset: { agent: 'running' } }) } });
      assert.match(element('board').innerHTML, /old running assignment/);
      assert.match(element('board').innerHTML, /old running report/);
      assert.doesNotMatch(element('board').innerHTML, /filler 9/);
      element('agentFilter').onclick();
      assert.match(element('board').innerHTML, /filler 9/);
      assert.doesNotMatch(element('board').innerHTML, /old running assignment/);
      element('flow').click({ target: { closest: () => ({ dataset: { agent: 'waiting' } }) } });
      assert.match(element('board').innerHTML, /old waiting assignment/);

      // Long single-worker titles must stay bounded in .flow-node-label and not duplicate into .activity.
      const longTitle = 'Long single-worker task description to verify layout clamping, badge spacing, and duplicate summary suppression.';
      const agentVar = engine === 'codex' ? 'agents' : 'currentAgents';
      runInNewContext(`${agentVar} = [
        { id: 'rk-1', title: ${JSON.stringify(longTitle)}, activityText: ${JSON.stringify(longTitle.slice(0, 96))}, profile: 'default', model: 'gpt-5.4', tier: 'flash', effort: 'high', status: 'running' },
        { id: 'rk-2', title: '@worker-2', activityText: 'Distinct board report', profile: 'sol', model: 'gpt-5.4', tier: 'pro', effort: 'high', status: 'running' }
      ]; renderAgents();`, context);
      assert.match(element('flow').innerHTML, /style="--n:2"/, `${engine}: flow-nodes sets --n`);
      assert.match(element('flow').innerHTML, /class="flow-node-label"/, `${engine}: flow-node wraps label for ellipsis`);
      const agentCards = element('agents').innerHTML.split('class="agent ').slice(1);
      assert.equal(agentCards.length, 2, `${engine}: renders both cards`);
      assert.doesNotMatch(agentCards[0], /class="activity"/, `${engine}: suppresses duplicate activityText for single worker`);
      assert.match(agentCards[1], /class="activity"[^>]*>Distinct board report</, `${engine}: keeps distinct swarm activityText`);

      // Both sidecars separate compact flow briefs from card roles and independent reports.
      const renderBrief = fields => {
        const agent = { id: 'brief-case', profile: 'default', model: 'gpt-5.4', tier: 'flash', effort: 'high', status: 'running', ...fields };
        runInNewContext(`${agentVar} = [${JSON.stringify(agent)}]; renderAgents();`, context);
        const readField = (markup, className) => {
          const match = markup.match(new RegExp(`<[^>]*\\bclass="${className}"[^>]*>([^<]*)<`));
          return match ? { text: match[1], tag: match[0].slice(0, match[0].indexOf('>') + 1) } : null;
        };
        const card = element('agents').innerHTML;
        const label = readField(element('flow').innerHTML, 'flow-node-label');
        const name = readField(card, 'name');
        const activity = readField(card, 'activity');
        assert.ok(label, `${engine}: brief label exists`);
        assert.ok(name, `${engine}: card name exists`);
        assert.doesNotMatch(name.tag, /\btitle\s*=/i, `${engine}: card name has no title`);
        if (activity) assert.doesNotMatch(activity.tag, /\btitle\s*=/i, `${engine}: activity has no title`);
        return { label: label.text, name: name.text, activity: activity?.text };
      };
      const task = 'Audit config parser. Do not touch unrelated files.';
      let brief = renderBrief({ title: '@worker-2', currentTask: task, activityText: task });
      assert.equal(brief.label, 'Audit config parser', `${engine}: swarm flow shows task brief`);
      assert.equal(brief.name, 'worker-2', `${engine}: swarm card shows worker name`);
      brief = renderBrief({ title: '@worker-2', currentTask: task, activityText: 'Distinct board report' });
      assert.equal(brief.label, 'Audit config parser', `${engine}: currentTask takes precedence over report`);
      assert.equal(brief.name, 'worker-2');
      assert.equal(brief.activity, 'Distinct board report', `${engine}: preserves independent report`);
      brief = renderBrief({ title: '@worker-2' });
      assert.equal(brief.label, 'worker-2', `${engine}: missing task falls back to worker name`);

      const roleTitle = 'Read-only check (Worker 3: Inspect network rules and service startup). Do not modify files.';
      brief = renderBrief({ title: roleTitle, activityText: roleTitle });
      assert.match(brief.label, /^Inspect network rules.*…$/, `${engine}: compact English task brief`);
      assert.doesNotMatch(brief.label, /Worker 3|Read-only|Do not modify/);
      assert.equal(brief.name, 'Worker 3');
      assert.equal(brief.activity, 'Inspect network rules and service startup');

      brief = renderBrief({ title: '只读核查（Worker 4: 多模块配置同步与界面布局核查）。禁止修改文件。' });
      assert.match(brief.label, /^多模块配置同步与.*…$/, `${engine}: compact Chinese task brief`);
      assert.ok(Array.from(brief.label).length <= 13, `${engine}: Chinese brief respects display width`);
      assert.doesNotMatch(brief.label, /Worker 4|禁止修改/);
      assert.equal(brief.name, 'Worker 4');
      assert.equal(brief.activity, '多模块配置同步与界面布局核查');

      brief = renderBrief({ title: '[audit] Review layout; Scope: a.ts' });
      assert.equal(brief.label, 'Review layout');
      assert.equal(brief.name, 'audit');
      assert.equal(brief.activity, 'Review layout');

      const structuredTitle = '目标：修复某问题；范围：a.ts；验收：npm test';
      brief = renderBrief({ title: structuredTitle, activityText: structuredTitle });
      assert.equal(brief.label, '修复某问题');
      assert.equal(brief.name, '修复某问题');
      assert.equal(brief.activity, undefined, `${engine}: suppresses duplicate structured activity`);
      assert.doesNotMatch([brief.label, brief.name, brief.activity || ''].join(' '), /范围：|验收：/);

      // Concurrent single tasks must receive distinct IDs (runKey) rather than colliding on 'single'.
      const singleHome = join(tmp, `${engine}-singles`);
      mkdirSync(singleHome, { recursive: true });
      const singleTasks = [
        { runKey: 'run-a', id: 'single', title: 'Task A', conversationId: 'conv-single', pid: process.pid, status: 'running', startedAt: now - 2000, updatedAt: now, usage: { totalTokens: 0 } },
        { runKey: 'run-b', id: 'single', title: 'Task B', conversationId: 'conv-single', pid: process.pid, status: 'running', startedAt: now - 1000, updatedAt: now, usage: { totalTokens: 0 } }
      ];
      Object.assign(singleTasks[0], { startedAt: old, updatedAt: old, effectiveTimeoutSec: 1800 });
      writeFileSync(join(singleHome, `${engine}-worker-state.json`), JSON.stringify({ tasks: singleTasks }));
      const singleStatus = engine === 'codex'
        ? await codex.getStatus({ conversationId: 'conv-single' }, { codexHome: singleHome, appDataDirs: [] })
        : await getStatus({ conversationId: 'conv-single' }, { dshHome: singleHome, appDataDirs: [], apiKey: null });
      assert.equal(singleStatus.displayedAgents.find(a => a.id === 'run-a')?.status, 'running');
      assert.deepEqual(new Set(singleStatus.displayedAgents.map(a => a.id)), new Set(['run-a', 'run-b']), `${engine}: concurrent singles have distinct ids`);
      console.log(`  [PASS] ${engine}: history, flow, recent posts and sidebar interactions`);
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function testReceiptAndLandingGate() {
  console.log('\n=== Testing receipt and landing gate (both engines) ===');
  const moduleUrls = ['codex', 'dsh'].map(engine => new URL(`../plugins/${engine}-worker/bin/receipt-gate.mjs`, import.meta.url));
  assert.deepEqual(readFileSync(moduleUrls[0]), readFileSync(moduleUrls[1]), 'receipt gate copies must be byte-identical');
  const lockUrls = ['codex', 'dsh'].map(engine => new URL(`../plugins/${engine}-worker/lib/dir-lock.mjs`, import.meta.url));
  assert.deepEqual(readFileSync(lockUrls[0]), readFileSync(lockUrls[1]), 'directory lock copies must be byte-identical');
  const updateUrls = ['codex-worker', 'dsh-worker', 'workers-hub'].map(name => new URL(`../plugins/${name}/lib/update-check.mjs`, import.meta.url));
  for (const url of updateUrls.slice(1)) assert.deepEqual(readFileSync(url), readFileSync(updateUrls[0]), 'update check copies must be byte-identical');
  const gate = await import(moduleUrls[0].href);
  const { parseWorkerReceipt: parse, classifyWorkerOutput: classify, captureSnapshotMeta, snapshotsMatch, evaluateWorkerCompletion, evaluateLandingGate } = gate;
  const pass = 'status: PASS\nchanged_files: [keep.txt]\nscope_compliance: PASS\nchecks_passed: [unit-test]\nchecks_failed: []\nblockers: []';
  const partial = pass.replace('status: PASS', 'status: PARTIAL');
  const nested = 'sandbox-exec: sandbox_apply: Operation not permitted';
  for (const language of ['yaml', 'yml', '']) {
    const receipt = parse(`Earlier text\n\`\`\`${language}\n${pass}\n\`\`\`\nLater text`);
    assert.equal(receipt.valid, true);
    assert.equal(receipt.status, 'PASS');
    assert.deepEqual(receipt.changedFiles, ['keep.txt']);
  }
  assert.equal(parse(`\`\`\`yaml\nstatus: BLOCKED\n\`\`\`\n\`\`\`yaml\n${pass}\n\`\`\``).status, 'PASS');
  assert.equal(parse(`status: BLOCKED\n${pass}`).status, 'PASS', 'last unfenced status wins');
  const duplicate = parse(`\`\`\`yaml\n${pass}\nscope_compliance: PASS\n\`\`\``);
  assert.equal(duplicate.valid, false);
  assert.ok(duplicate.errors.includes('duplicate_key:scope_compliance'));
  assert.equal(classify('```yaml\nstatus: PASS\nstatus: PASS\n```').outcome, 'invalid');
  for (const [text, outcome] of [
    [pass, 'pass'], [partial, 'partial'], [pass.replace('status: PASS', 'status: BLOCKED'), 'blocked'],
    [pass.replace('scope_compliance: PASS', 'scope_compliance: FAIL'), 'scope_fail'],
    [pass.replace('checks_failed: []', 'checks_failed: [unit-test]'), 'checks_failed'],
    [pass.replace('checks_failed: []', 'checks_failed:\n  - unit-test'), 'checks_failed'],
    [pass.replace('blockers: []', 'blockers: [dependency]'), 'blockers_present'],
    ['A plain answer.', 'missing'], ['status: UNKNOWN', 'invalid'], ['status: PASS\nscope_compliance: UNKNOWN', 'invalid']
  ]) assert.equal(classify(text).outcome, outcome, text);
  assert.deepEqual(parse('status: PASS\nchecks_failed:\n  - unit-test\n  - lint').checksFailed, ['unit-test', 'lint']);
  assert.equal(classify(nested).blockedReason, 'nested_sandbox');
  assert.equal(parse(nested).nestedSandbox, true);
  assert.equal(parse(`status: BLOCKED\nstatus: PASS\nbody BLOCKED ${nested}`).nestedSandbox, false);
  assert.equal(classify(`status: BLOCKED\nstatus: PASS\nbody BLOCKED ${nested}`).outcome, 'pass');
  for (const text of ['status: BLOCKED\nscope_compliance: UNKNOWN', '```yaml\nstatus: BLOCKED\nstatus: PASS\n```']) {
    const result = classify(text);
    assert.equal(result.receipt.reportedBlocked, true);
    assert.equal(result.blocked, true);
    assert.equal(result.blockedReason, 'worker_reported_blocked');
    assert.equal(result.outcome, 'blocked');
  }
  assert.equal(parse('```yaml\nstatus: BLOCKED\nstatus: UNKNOWN\n```').reportedBlocked, false);
  const snapshot = { baseSha: 'base', sourceHead: 'head', patchSha256: 'digest', isEmpty: false, commitsAhead: 0, touchedPaths: ['keep.txt'] };
  const meta = captureSnapshotMeta(snapshot, 1);
  assert.equal(meta.attempt, 1);
  assert.deepEqual(meta.touchedPaths, snapshot.touchedPaths);
  assert.notEqual(meta.touchedPaths, snapshot.touchedPaths);
  assert.equal(snapshotsMatch(meta, snapshot), true);
  for (const key of ['baseSha', 'sourceHead', 'patchSha256']) assert.equal(snapshotsMatch(meta, { ...snapshot, [key]: 'changed' }), false);
  const worker = { state: 'waiting', workspace: 'share', runAttempt: 1, receipt: parse(pass), completionSnapshot: meta, previewSnapshot: null };
  assert.equal(evaluateWorkerCompletion(worker).eligible, true);
  assert.equal(evaluateWorkerCompletion({ ...worker, completionSnapshot: null }).eligible, false);
  assert.equal(evaluateWorkerCompletion({ ...worker, runAttempt: 2 }).eligible, false);
  assert.equal(evaluateWorkerCompletion({ ...worker, receipt: parse('status: PASS') }).eligible, false);
  assert.equal(evaluateLandingGate(worker, snapshot).ok, true);
  assert.equal(evaluateLandingGate({ ...worker, receipt: null }, snapshot).ok, false);
  const previewGate = evaluateLandingGate({ ...worker, previewSnapshot: { ...meta, patchSha256: 'old' } }, snapshot);
  assert.equal(previewGate.ok, false);
  assert.ok(previewGate.reasons.includes('worktree_drifted_since_preview'));
  const completionGate = evaluateLandingGate(worker, { ...snapshot, patchSha256: 'changed' });
  assert.ok(completionGate.reasons.includes('worktree_drifted_since_completion'));
  for (const state of ['working', 'killed']) assert.equal(evaluateLandingGate({ ...worker, state }, snapshot, { allowUnverified: true }).ok, false);
  assert.equal(evaluateLandingGate(worker, snapshot, { allowUnverified: true, expectedPatchSha256: 'wrong' }).ok, false);
  assert.ok(Array.isArray(gate.SWARM_RECEIPT_PROMPT_LINES));
  assert.equal(gate.formatGateTag({ landEligible: true }), 'eligible');

  for (const [engine, dispatch, homeKey] of [['codex', CODEX_DISPATCH, 'CODEX_HOME'], ['dsh', DSH_DISPATCH, 'DSH_HOME']]) {
    const cases = ['pass', 'partial', 'scope', 'checks', 'missing', 'blocked', 'completion-drift', 'preview-drift', 'expected-hash', 'expected-equals', 'preview-race', 'apply-race', 'killed', 'wake', 'working', 'override-partial', 'override-drift', 'single'];
    for (const scenario of cases) {
      const tmp = mkdtempSync(join(tmpdir(), `receipt-${engine}-${scenario}-`));
      try {
        const { repo } = initTempGitRepo(tmp);
        const home = join(tmp, 'home');
        const fake = join(tmp, 'fake-worker');
        writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.env.GATE_EDIT === '1') fs.writeFileSync('keep.txt', process.env.GATE_CONTENT || 'worker update\\n');
const text = process.env.GATE_RECEIPT;
console.log(JSON.stringify(process.env.GATE_ENGINE === 'codex' ? { type: 'thread.started', thread_id: 'test-session' } : { type: 'session', sessionId: 'test-session' }));
console.log(JSON.stringify(process.env.GATE_ENGINE === 'codex' ? { type: 'item.completed', item: { type: 'agent_message', text } } : { type: 'final', text }));
`);
        chmodSync(fake, 0o755);
        const env = { [homeKey]: home, CODEX_BIN: fake, DSH_BIN: fake, CODEX_SANDBOX_EXEC_BIN: '/usr/bin/true', GATE_ENGINE: engine, GATE_RECEIPT: pass, GATE_EDIT: '1' };
        const call = (args, input, extra = {}) => run('node', [dispatch, ...args], { cwd: repo, env: { ...env, ...extra }, input });
        const ok = result => assert.equal(result.code, 0, `${engine}/${scenario}: ${result.stdout}\n${result.stderr}`);
        if (scenario === 'single') {
          ok(call(['single', '--cwd', repo, '-'], 'Answer a simple question.', { GATE_RECEIPT: 'A plain answer.', GATE_EDIT: '0' }));
          const tasks = JSON.parse(readFileSync(join(home, `${engine}-worker-state.json`), 'utf8')).tasks;
          assert.equal(tasks.length, 1);
          assert.equal(tasks[0].status, 'ok');
          assert.equal(tasks[0].receiptOutcome, 'missing');
          continue;
        }
        const init = call(['swarm', 'init', '--cwd', repo, '--title', 'Receipt test', '--goal', 'Verify landing gate']);
        ok(init);
        const sid = init.stdout.match(/swarm:\s+(\S+)/i)[1];
        const sf = join(home, 'swarms', sid, 'swarm.json');
        const state = () => JSON.parse(readFileSync(sf, 'utf8')).workers.worker;
        const receipt = {
          partial, 'override-partial': partial,
          scope: pass.replace('scope_compliance: PASS', 'scope_compliance: FAIL'),
          checks: pass.replace('checks_failed: []', 'checks_failed: [unit-test]'),
          missing: 'A plain answer.', blocked: pass.replace('status: PASS', 'status: BLOCKED')
        }[scenario] || pass;
        const add = call(['swarm', 'add', '--swarm', sid, '-'], JSON.stringify([{ name: 'worker', workspace: 'share', brief: 'Update keep.txt and report checks.' }]), { GATE_RECEIPT: receipt });
        if (scenario === 'blocked') assert.notEqual(add.code, 0); else ok(add);
        const original = state();
        assert.equal(original.runAttempt, 1);
        const land = (...args) => call(['swarm', 'land', '--swarm', sid, '--name', 'worker', ...args]);
        const unchanged = () => {
          assert.equal(readFileSync(join(repo, 'keep.txt'), 'utf8'), 'initial keep\n');
          assert.equal(run('git', ['status', '--porcelain'], { cwd: repo }).stdout, '');
          assert.equal(state().landReceipt, null);
        };
        const refused = result => { assert.notEqual(result.code, 0, `${engine}/${scenario}: should refuse landing`); unchanged(); };
        if (['partial', 'scope', 'checks', 'missing', 'blocked'].includes(scenario)) {
          refused(land('--apply'));
          continue;
        }
        if (['completion-drift', 'preview-drift', 'override-drift'].includes(scenario)) {
          if (scenario === 'preview-drift') {
            ok(land());
            assert.equal(state().previewSnapshot.patchSha256, original.completionSnapshot.patchSha256);
          }
          writeFileSync(join(original.worktreePath, 'keep.txt'), 'after completion\n');
          const rejected = land('--apply');
          refused(rejected);
          assert.match(rejected.stdout + rejected.stderr, /drift/i);
          const status = call(['swarm', 'status', '--swarm', sid]);
          ok(status);
          assert.match(status.stdout, /gate=blocked\([^)]*worktree_drifted_since_completion/);
          if (scenario !== 'override-drift') continue;
        }
        if (scenario === 'working') {
          const data = JSON.parse(readFileSync(sf, 'utf8'));
          data.workers.worker.state = 'working';
          writeFileSync(sf, JSON.stringify(data));
          refused(land('--apply', '--allow-unverified'));
          continue;
        }
        if (scenario === 'killed') {
          const data = JSON.parse(readFileSync(sf, 'utf8'));
          data.workers.worker.state = 'killed';
          writeFileSync(sf, JSON.stringify(data));
          refused(land());
          assert.match(call(['swarm', 'status', '--swarm', sid]).stdout, /gate=blocked\([^)]*worker_not_active/);
          continue;
        }
        if (scenario === 'preview-race' || scenario === 'apply-race') {
          // Deterministically inject a newer wake during Git snapshot capture.
          const bin = join(tmp, 'bin');
          mkdirSync(bin);
          const realGit = run('which', ['git']).stdout.trim();
          const gitWrapper = join(bin, 'git');
          writeFileSync(gitWrapper, `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('--binary')) {
  const data = JSON.parse(fs.readFileSync(process.env.RACE_STATE, 'utf8'));
  Object.assign(data.workers.worker, JSON.parse(process.env.RACE_PATCH));
  fs.writeFileSync(process.env.RACE_STATE, JSON.stringify(data));
}
const result = cp.spawnSync(process.env.REAL_GIT, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`);
          chmodSync(gitWrapper, 0o755);
          const patch = { runAttempt: 2, state: 'working', receipt: null, completionSnapshot: null, previewSnapshot: null, landReceipt: { state: 'newer' } };
          const raced = call(['swarm', 'land', '--swarm', sid, '--name', 'worker', ...(scenario === 'apply-race' ? ['--apply'] : [])], undefined,
            { PATH: `${bin}:${process.env.PATH}`, REAL_GIT: realGit, RACE_STATE: sf, RACE_PATCH: JSON.stringify(patch) });
          if (scenario === 'preview-race') ok(raced);
          else {
            assert.notEqual(raced.code, 0);
            assert.match(raced.stderr, /changed during landing snapshot/);
            assert.equal(readFileSync(join(repo, 'keep.txt'), 'utf8'), 'initial keep\n');
          }
          for (const [key, value] of Object.entries(patch)) assert.deepEqual(state()[key], value, key);
          continue;
        }
        if (scenario === 'expected-equals') {
          const hash = original.completionSnapshot.patchSha256;
          const typo = land('--expected-patch-sha25', hash);
          refused(typo);
          assert.match(typo.stderr, /Unknown option for swarm land: --expected-patch-sha25/);
          refused(land('--expected-patch-sha256=invalid'));
          refused(land('--expected-patch-sha256', 'invalid'));
          const wrongPreview = land(`--expected-patch-sha256=${'0'.repeat(64)}`);
          ok(wrongPreview);
          assert.match(wrongPreview.stdout, /Gate: BLOCKED \(expected_patch_sha256_mismatch\)/);
          const exactPreview = land(`--expected-patch-sha256=${hash}`);
          ok(exactPreview);
          assert.doesNotMatch(exactPreview.stdout, /Gate: BLOCKED/);
          refused(land('--apply', `--expected-patch-sha256=${'0'.repeat(64)}`));
          ok(land('--apply', `--expected-patch-sha256=${hash}`));
        } else if (scenario === 'expected-hash') {
          refused(land('--apply', '--expected-patch-sha256', '0'.repeat(64)));
          refused(land('--apply', '--expected-patch-sha256', '0'.repeat(64), '--allow-unverified'));
          ok(land('--apply', '--expected-patch-sha256', original.completionSnapshot.patchSha256));
        } else if (scenario === 'wake') {
          ok(land());
          const wake = (text, content) => call(['swarm', 'wake', '--swarm', sid, '--name', 'worker', '-m', 'Continue the update.'], undefined, { GATE_RECEIPT: text, GATE_CONTENT: content });
          ok(wake(partial, 'partial update\n'));
          assert.equal(state().runAttempt, 2);
          assert.equal(state().landEligible, false);
          assert.equal(state().previewSnapshot, null);
          refused(land('--apply'));
          ok(wake(pass, 'final update\n'));
          assert.equal(state().runAttempt, 3);
          assert.equal(state().completionSnapshot.attempt, 3);
          assert.notEqual(state().completionSnapshot.patchSha256, original.completionSnapshot.patchSha256);
          assert.equal(state().landEligible, true);
          ok(land('--apply'));
        } else if (scenario.startsWith('override-')) {
          if (scenario === 'override-partial') refused(land('--apply'));
          ok(land('--apply', '--allow-unverified'));
        } else {
          // Direct apply: no preview or manual verification command required.
          ok(land('--apply'));
        }
        const landed = state();
        assert.equal(landed.landReceipt.attempt, landed.runAttempt);
        assert.equal(landed.landReceipt.receiptStatus, scenario === 'override-partial' ? 'PARTIAL' : 'PASS');
        assert.equal(landed.landReceipt.unverifiedOverride, scenario.startsWith('override-'));
        assert.equal(readFileSync(join(repo, 'keep.txt'), 'utf8'), scenario === 'wake' ? 'final update\n' : scenario === 'override-drift' ? 'after completion\n' : 'worker update\n');
      } finally { rmSync(tmp, { recursive: true, force: true }); }
      console.log(`  [PASS] ${engine}: ${scenario}`);
    }
  }
}

function testSkippedCheckSummaries(gate, dir, pass, secret) {
  const inline = `${pass}\nchecks_not_run: [集成测试 ${secret}, UI, smoke]`;
  const { receipt, outcome } = gate.classifyWorkerOutput(inline);
  const worker = { name: 'demo', workspace: 'inherit', state: 'waiting', receipt, runAttempt: 1 };
  worker.landEligible = gate.evaluateWorkerCompletion(worker).eligible;
  assert.equal(outcome, 'pass');
  assert.equal(worker.landEligible, true);
  const result = { name: 'demo', receipt, receiptOutcome: outcome, exitCode: 0, outputPath: 'demo.md' };
  const ctx = { dir, data: { workers: { demo: worker } } };
  assert.equal(gate.renderSwarmBatch(inline, [result], ctx), inline.replace(secret, 'REDACTED'));

  const skippedLine = checksNotRun => gate.compactWorkerResult(worker, {
    ...result, receipt: { ...receipt, checksNotRun }
  }).split('\n').find(line => line.startsWith('checks_not_run:'));
  const thumbnail = skippedLine(['preview', 'thumbnail']);
  const replay = skippedLine(['preview', 'replay']);
  assert.notEqual(thumbnail, replay);
  assert.equal(thumbnail, 'checks_not_run: 2 | preview; thumbnail');
  assert.equal(replay, 'checks_not_run: 2 | preview; replay');

  const lead = '🧪'.repeat(97); // 194 UTF-16 code units
  const overlong = '长'.repeat(201);
  const truncated = '长'.repeat(199) + '…';
  for (const [checks, expected] of [
    [[lead, 'tail'], `${lead}; tail`],
    [[lead, 'tails'], `${lead} (+1 more)`],
    [['预览', 'UI', '预览', overlong, 'x'], '预览; UI; 预览 (+2 more)'],
    [['图'.repeat(190), secret], '图'.repeat(190) + '; REDACTED'],
    [['preview', '集成\r\n\x07测试'], 'preview; 集成 测试'],
    [[overlong], truncated],
    [[overlong, 'UI', 'smoke'], truncated + ' (+2 more)']
  ]) assert.equal(skippedLine(checks), `checks_not_run: ${checks.length} | ${expected}`);

  // Exercise the renderer with a stored reason that still needs sanitation.
  const controls = '\r\n\t\x00\x07\x1b\x7f\u0085\u2028\u2029';
  result.receipt = { ...receipt, checksNotRun: [`集成测试 ${secret}${controls}原因 ${'长'.repeat(9000)}末尾`, 'UI', 'smoke'] };
  const compact = gate.compactWorkerResult(worker, result);
  assert.equal(compact.split('\n')[0], 'status: PASS | scope: PASS | gate: eligible');
  assert.match(compact, /^Output: demo\.md$/m);
  assert.match(compact, /^checks_not_run: 3 .*集成测试 REDACTED 原因 .*\(\+2 more\)$/m);
  assert.doesNotMatch(compact, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]|末尾/);
  assert.ok(!compact.includes(secret) && compact.length < 1000);
  const long = 'x'.repeat(8100);
  assert.equal(gate.renderSwarmBatch(long, [result], ctx), `### @demo\n${compact}`);

  const mixed = gate.classifyWorkerOutput(inline.replace('checks_failed: []', 'checks_failed: [unit]').replace('blockers: []', 'blockers: [offline]'));
  const other = { ...worker, name: 'other', receipt: { ...mixed.receipt, checksNotRun: ['网络'] } };
  other.landEligible = gate.evaluateWorkerCompletion(other).eligible;
  assert.equal(mixed.outcome, 'checks_failed');
  assert.equal(other.landEligible, false);
  ctx.data.workers.other = other;
  const otherResult = { name: 'other', receiptOutcome: mixed.outcome, exitCode: 0, outputError: 'disk full' };
  const otherCompact = gate.compactWorkerResult(other, otherResult);
  for (const line of ['Output-Error: disk full', 'checks_failed: unit', 'blockers: offline', 'checks_not_run: 1']) assert.ok(otherCompact.includes(line));
  const oversized = [{ ...result, outputPath: 'p'.repeat(8000) }, otherResult];
  const indexed = gate.renderSwarmBatch(long, oversized, ctx);
  assert.match(indexed, /checks_not_run: 4\b/);
  assert.ok(indexed.length + 1 <= 8000);
  const index = readFileSync(indexed.match(/^Batch-Index: (.+)$/m)[1], 'utf8');
  assert.match(index, /### @demo\n[^#]*checks_not_run: 3 .*集成测试 REDACTED/m);
  assert.ok(index.includes(`### @other\n${otherCompact}`));
  assert.ok(!index.includes(secret));
  const error = gate.renderSwarmBatch(long, oversized, { ...ctx, dir: join(dir, 'swarm.json') });
  assert.match(error, /checks_not_run: 4\b/);
  assert.match(error, /^Batch-Index-Error: .*ENOTDIR/m);
  assert.ok(error.length + 1 <= 8000);
  assert.doesNotMatch(gate.compactWorkerResult(worker, { ...result, receipt: gate.parseWorkerReceipt(pass + '\nchecks_not_run: []') }), /checks_not_run/);
}

async function testPhaseTwoOutputs() {
  console.log('\n=== Phase 2 output matrix (both engines) ===');
  for (const [engine, dispatch, homeKey, main] of [['codex', CODEX_DISPATCH, 'CODEX_HOME', CODEX_MAIN], ['dsh', DSH_DISPATCH, 'DSH_HOME', DSH_MAIN]]) {
    const tmp = mkdtempSync(join(tmpdir(), `phase2-${engine}-`));
    try {
      const { repo } = initTempGitRepo(tmp);
      const home = join(tmp, 'home'), fake = join(tmp, 'fake-worker');
      const secret = 'sk-phase2Secret123456789';
      const pass = 'status: PASS\nscope_compliance: PASS\nchanged_files: []\nchecks_passed: [unit]\nchecks_failed: []\nblockers: []';
      writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
const codex = process.env.P2_ENGINE === 'codex';
console.log(JSON.stringify(codex ? {type:'thread.started',thread_id:'phase2-session'} : {type:'session',sessionId:'phase2-session'}));
if (process.env.P2_EDIT) fs.writeFileSync('keep.txt', 'phase2 update\\n');
console.log(JSON.stringify(codex ? {type:'item.completed',item:{type:'agent_message',text:process.env.P2_TEXT}} : {type:'final',text:process.env.P2_TEXT}));
if (process.env.P2_STDERR) console.error(process.env.P2_STDERR);
if (process.env.P2_TIMEOUT) setTimeout(() => {}, 30000);
else process.exit(Number(process.env.P2_EXIT || 0));
`);
      chmodSync(fake, 0o755);
      const env = { [homeKey]: home, CODEX_BIN: fake, DSH_BIN: fake, CODEX_SANDBOX_EXEC_BIN: '/usr/bin/true', P2_ENGINE: engine, P2_TEXT: pass, P2_SHORT_TOKEN: 'pass', P2_ZERO_SECRET: '0', P2_ONE_API_KEY: '1', TMPDIR: tmp };
      const call = (args, input, extra = {}) => run('node', [dispatch, ...args], { cwd: repo, env: { ...env, ...extra }, input });
      const ok = r => assert.equal(r.code, 0, `${engine}: ${r.stdout}\n${r.stderr}`);
      const init = call(['swarm', 'init', '--cwd', repo, '--title', 'Phase 2']); ok(init);
      const sid = init.stdout.match(/swarm:\s+(\S+)/i)[1];
      const dir = join(home, 'swarms', sid), sf = join(dir, 'swarm.json');
      const state = () => JSON.parse(readFileSync(sf, 'utf8')).workers;
      const add = (names, text = pass, extra = {}, workspace = 'inherit') => call(['swarm', 'add', '--swarm', sid, '--concurrency', '8', '-'], JSON.stringify(names.map(name => ({ name, workspace, brief: 'Verify output contract', timeout: extra.P2_TIMEOUT ? 2 : 30 }))), { P2_TEXT: text, ...extra });
      const output = name => readFileSync(state()[name].outputPath, 'utf8');
      const short = add(['one']); ok(short);
      assert.ok(short.stdout.includes(pass), `${engine}: N=1 stays inline`);
      assert.ok(short.stdout.length <= 8000);
      const fields = ['state', 'executionId', 'runAttempt', 'receiptOutcome', 'landEligible', 'outputPath', 'updatedAt', 'usage'];
      for (const key of fields) assert.ok(Object.hasOwn(state().one, key), `${engine}: ${key}`);
      assert.equal(state().one.state, 'waiting');
      assert.equal(state().one.receiptOutcome, 'pass');
      assert.equal(state().one.landEligible, true);
      assert.match(state().one.outputPath, /outputs\/one-[a-z0-9]+-a1\.md$/);
      assert.equal(output('one'), pass);
      const long = `Evidence ${secret}\n${'complete evidence 🧪 '.repeat(600)}\n${pass}`;
      const gate = await import(`../plugins/${engine}-worker/bin/receipt-gate.mjs`);
      testSkippedCheckSummaries(gate, dir, pass, secret);
      assert.ok(!Object.hasOwn(state().one.receipt, 'reviewVerdict'));
      assert.doesNotMatch(gate.compactWorkerResult(state().one, {}), /verdict:|remaining_risks:/);
      const invalid = gate.classifyWorkerOutput(pass + '\nreview_verdict: MAYBE');
      assert.equal(invalid.outcome, 'invalid');
      assert.equal(invalid.receipt.status, 'INVALID');
      assert.deepEqual(invalid.receipt.errors, ['invalid_review_verdict']);
      for (const verdict of ['SHIP', 'SHIP_WITH_NOTES', 'HOLD']) {
        const review = long + '\nreview_verdict: ' + verdict.toLowerCase() + '\nremaining_risks: [schema drift ' + secret + ']';
        const name = verdict.toLowerCase();
        const response = add([name], review); ok(response);
        const worker = state()[name];
        assert.equal(worker.receipt.reviewVerdict, verdict);
        assert.equal(worker.receipt.status, 'PASS');
        assert.equal(worker.receiptOutcome, 'pass');
        assert.equal(worker.landEligible, true);
        assert.deepEqual(gate.evaluateWorkerCompletion(worker), { eligible: true, reasons: [] });
        for (const body of [response.stdout, gate.compactWorkerResult(worker, {})]) {
          assert.ok(body.includes('verdict: ' + verdict));
          assert.match(body, /remaining_risks: 1 \| schema drift REDACTED/);
          assert.ok(!body.includes(secret));
        }
      }
      const hold = pass + '\nreview_verdict: HoLd\nremaining_risks: [schema drift]';
      assert.equal(gate.classifyWorkerOutput(hold.replace('checks_failed: []', 'checks_failed: [unit]')).outcome, 'checks_failed');
      assert.equal(gate.classifyWorkerOutput(hold + '\nchecks_not_run: [required: replay]').outcome, 'partial');
      const indexed = gate.renderSwarmBatch(long, [{ name: 'hold', exitCode: 0, outputPath: 'p'.repeat(7000) }], { dir, data: { workers: state() } }, '', 1500);
      assert.match(indexed, /verdict: HOLD.*\nremaining_risks: 1 \| schema drift REDACTED\nBatch-Index:/);
      const redacted = gate.redactCredentials(pass.replace('[unit]', '[sk-abc123:tail, ab12, abc12]'), ['ab12', 'abc12', 'PASS', 'true', 'null']);
      assert.match(redacted, /checks_passed: \[REDACTED:tail, REDACTED, REDACTED\]/);
      assert.equal(gate.parseWorkerReceipt(redacted).valid, true);
      assert.match(redacted, /status: PASS/);
      const auto = call(['swarm', 'run', '--cwd', repo, '--auto-kill', '-'], JSON.stringify([{ name: 'auto', workspace: 'inherit', brief: 'Verify cleanup header' }]), { P2_TEXT: long }); ok(auto);
      assert.ok(auto.stdout.length <= 8000);
      assert.match(auto.stdout, /Cleanup: killed auto/);
      assert.match(auto.stdout, /Board:/);
      assert.doesNotMatch(auto.stdout, /complete evidence/);
      const prefix = `Board: ${'p'.repeat(9000)}\nCleanup: killed auto`;
      for (const dirOverride of [dir, '/invalid/' + 'p'.repeat(9000)]) {
        const bounded = gate.renderSwarmBatch(long, [{ name: 'one', exitCode: 0, outputPath: 'p'.repeat(9000) }], { dir: dirOverride, data: { workers: state() } }, prefix);
        assert.ok(bounded.length + 1 <= 8000);
        assert.match(bounded, /Cleanup: killed auto/);
        assert.match(bounded, /Batch-Index(?:-Error)?:/);
      }
      const names = Array.from({ length: 8 }, (_, i) => `wide${i}`);
      const wide = add(names, long); ok(wide);
      assert.ok(wide.stdout.length <= 8000, `${engine}: N=8 stdout cap`);
      for (const name of names) {
        assert.ok(wide.stdout.includes(`Output: ${state()[name].outputPath}`));
        assert.equal(output(name), long.replaceAll(secret, 'REDACTED'));
      }
      assert.equal(existsSync(join(tmp, `${engine}-worker-logs`)), false, 'swarm does not duplicate spill into tmp logs');
      const roster = call(['swarm', 'status', '--swarm', sid]); ok(roster);
      assert.match(roster.stdout.split('### Board')[0], /@hold .*\n  verdict: HOLD\n  remaining_risks: 1 \| schema drift REDACTED/);
      const single = call(['single', '--cwd', repo, '--max-chars', '100', '-'], 'Review', {
        P2_TEXT: 'x'.repeat(300) + '\n' + hold + '\nchecks_not_run: [optional: ' + 'x'.repeat(300) + ']'
      });
      ok(single);
      assert.match(single.stdout, /verdict: HOLD\nremaining_risks: 1 \| schema drift\n/);
      const hugeNames = Array.from({ length: 40 }, (_, i) => `huge${i}`);
      const huge = add(hugeNames, long); ok(huge);
      assert.ok(huge.stdout.length <= 8000);
      assert.match(huge.stdout, /Workers: 40 \| waiting: 40 \| blocked: 0 \| failed: 0 \| eligible: 40/);
      assert.doesNotMatch(huge.stdout, /checks_not_run/);
      const batchPath = huge.stdout.match(/Batch-Index: (.+)/)?.[1];
      assert.ok(batchPath?.startsWith(join(dir, 'outputs', 'batch-')));
      const batch = readFileSync(batchPath, 'utf8');
      for (const name of hugeNames) assert.ok(batch.includes(`Output: ${state()[name].outputPath}`));
      const arrayText = pass.replace('[unit]', `[${Array.from({ length: 2500 }, (_, i) => `check${i}`).join(', ')}]`);
      const array = add(['array'], arrayText); ok(array);
      assert.ok(array.stdout.length <= 8000);
      assert.equal(output('array'), arrayText);
      assert.equal(state().array.receipt.checksPassed.length, 2500);
      for (const [name, text, outcome, extra] of [
        ['missing', 'Plain answer', 'missing', {}], ['invalid', 'status: UNKNOWN', 'invalid', {}],
        ['failed', pass, 'pass', { P2_EXIT: '7', P2_STDERR: `failure ${secret}` }],
        ['timeout', pass, 'pass', { P2_TIMEOUT: '1', P2_STDERR: `timeout ${secret}` }]
      ]) {
        const r = add([name], text, extra);
        if (['failed', 'timeout'].includes(name)) { assert.notEqual(r.code, 0); assert.match(r.stdout, /\*\*Stderr:\*\*/); assert.match(r.stdout, /REDACTED/); }
        else ok(r);
        assert.equal(state()[name].receiptOutcome, outcome);
        assert.equal(state()[name].landEligible, false);
        assert.equal(output(name), text);
        assert.ok(!r.stdout.includes(secret));
      }
      for (const [name, failed, blockers] of [
        ['quoted', `"${secret}"`, '[]'], ['unquoted', secret, '[]'],
        ['list', `\n  - ${secret}`, '[]'], ['blocker', '[]', `["${secret}"]`]
      ]) {
        const text = pass.replace('checks_failed: []', `checks_failed: ${failed}`).replace('blockers: []', `blockers: ${blockers}`);
        const r = add([name], text, { P2_EDIT: '1' }, 'share'); ok(r);
        const w = state()[name];
        assert.equal(w.receipt.valid, true); assert.equal(w.receipt.status, 'PASS'); assert.equal(w.receipt.scopeCompliance, 'PASS');
        assert.equal(w.receiptOutcome, name === 'blocker' ? 'blockers_present' : 'checks_failed');
        assert.deepEqual(name === 'blocker' ? w.receipt.blockers : w.receipt.checksFailed, ['REDACTED']);
        assert.equal(w.landEligible, false);
        assert.notEqual(call(['swarm', 'land', '--swarm', sid, '--name', name, '--apply']).code, 0);
        for (const body of [r.stdout, output(name), readFileSync(join(dir, 'board.md'), 'utf8')]) assert.ok(!body.includes(secret));
      }
      const first = state().one, firstBody = output('one');
      ok(call(['swarm', 'wake', '--swarm', sid, '--name', 'one', '-m', 'Continue']));
      const second = state().one;
      assert.equal(second.executionId, first.executionId); assert.equal(second.runAttempt, 2);
      assert.notEqual(second.outputPath, first.outputPath);
      assert.equal(readFileSync(first.outputPath, 'utf8'), firstBody);
      ok(call(['swarm', 'kill', '--swarm', sid, '--name', 'one']));
      ok(add(['one']));
      assert.notEqual(state().one.executionId, first.executionId);
      assert.notEqual(state().one.outputPath, first.outputPath);
      const retained = [first.outputPath, second.outputPath, state().one.outputPath, batchPath];
      ok(call(['swarm', 'kill', '--swarm', sid, '--all', '--force']));
      ok(call(['swarm', 'prune', '--swarm', sid]));
      for (const path of retained) assert.ok(existsSync(path), `retained ${path}`);
      const initBad = call(['swarm', 'init', '--cwd', repo, '--title', 'Output failure']); ok(initBad);
      const badSid = initBad.stdout.match(/swarm:\s+(\S+)/i)[1], badDir = join(home, 'swarms', badSid);
      writeFileSync(join(badDir, 'outputs'), 'occupied'); chmodSync(join(badDir, 'outputs'), 0o444);
      const bad = call(['swarm', 'add', '--swarm', badSid, '-'], JSON.stringify([{ name: 'bad', workspace: 'share', brief: 'Verify output failure' }]), { P2_EDIT: '1' }); ok(bad);
      assert.match(bad.stdout, /Output-Error:/); assert.doesNotMatch(bad.stdout, /^Output: /m);
      const w = JSON.parse(readFileSync(join(badDir, 'swarm.json'), 'utf8')).workers.bad;
      assert.equal(w.outputPath, ''); assert.equal(w.state, 'waiting'); assert.equal(w.receiptOutcome, 'pass'); assert.equal(w.receipt.valid, true); assert.equal(w.landEligible, true);
      ok(call(['swarm', 'land', '--swarm', badSid, '--name', 'bad', '--apply']));
      // Exercise the real sidecar projection, including preservation of full body.
      const uiHome = join(tmp, 'ui'), uiDir = join(uiHome, 'swarms', 'headline'); mkdirSync(uiDir, { recursive: true });
      writeFileSync(join(uiDir, 'swarm.json'), JSON.stringify({ swarmId: 'headline', conversationId: 'headline', cwd: repo, workers: { reporter: { name: 'reporter', state: 'waiting', updatedAt: Date.now() } } }));
      const sidecar = await import(main);
      for (const body of ['\nstatus: PASS | ' + 'x'.repeat(120) + '\nOutput: /example/result.md\nchecks_failed: []', '```yaml\nstatus: PASS\nchecks_failed: []\n```', 'Historical first\nHistorical second']) {
        writeFileSync(join(uiDir, 'board.md'), `### [2026-12-09 08:00:00] @reporter\n${body}\n`);
        const view = await sidecar.getStatus({ conversationId: 'headline' }, engine === 'codex' ? { codexHome: uiHome, appDataDirs: [] } : { dshHome: uiHome, appDataDirs: [], apiKey: null });
        const post = view.allBoardPosts[0], agent = view.displayedAgents.find(a => a.id === 'reporter');
        assert.equal(post.body, body.trim());
        const headline = body.startsWith('Historical') ? 'Historical first Historical second' : body.split('\n').find(l => l.trim() && !l.startsWith('```'));
        assert.equal(post.summary, headline.length > 84 ? headline.slice(0, 83) + '…' : headline);
        assert.equal(agent.lastReport, headline.length > 96 ? headline.slice(0, 95) + '…' : headline);
        assert.ok(post.summary.length <= 84); assert.ok(agent.lastReport.length <= 96);
        if (!body.startsWith('Historical')) assert.equal(post.hasMore, true);
      }
      console.log(`  [PASS] ${engine}: Phase 2 persistence, caps, receipts, redaction, lifecycle and headlines`);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
}

async function testSwarmAddWakeContracts() {
  console.log('\n=== Swarm add/wake completion contracts (both engines) ===');
  const pass = 'status: PASS\nscope_compliance: PASS\nchanged_files: []\nchecks_passed: [unit]\nchecks_failed: []\nblockers: []';
  const blockedReceipt = 'status: BLOCKED\nscope_compliance: PASS\nchanged_files: []\nchecks_passed: []\nchecks_failed: []\nblockers: []';
  const usageFor = (engine, runs) => engine === 'codex'
    ? { inputTokens: 100 * runs, cachedInputTokens: 40 * runs, outputTokens: 20 * runs, totalTokens: 120 * runs }
    : { inputTokens: 100 * runs, outputTokens: 20 * runs, cacheReadTokens: 40 * runs, totalTokens: 120 * runs, steps: runs };

  for (const [engine, dispatch, homeKey, main] of [['codex', CODEX_DISPATCH, 'CODEX_HOME', CODEX_MAIN], ['dsh', DSH_DISPATCH, 'DSH_HOME', DSH_MAIN]]) {
    const tmp = mkdtempSync(join(tmpdir(), `contracts-${engine}-`));
    try {
      const { repo } = initTempGitRepo(tmp);
      const home = join(tmp, 'home'), fake = join(tmp, 'contract-worker');
      writeFileSync(fake, `#!/usr/bin/env node
const codex = process.env.CONTRACT_ENGINE === 'codex';
const turns = Number(process.env.CONTRACT_TURNS || (process.argv.includes('resume') ? 2 : 1));
const usage = codex
  ? { input_tokens: 100 * turns, cached_input_tokens: 40 * turns, output_tokens: 20 * turns }
  : { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, totalTokens: 120 };
console.log(JSON.stringify(codex ? { type: 'thread.started', thread_id: 'contract-session' } : { type: 'session', sessionId: 'contract-session' }));
console.log(JSON.stringify(codex ? { type: 'turn.completed', usage } : { type: 'status', phase: 'step_end', usage }));
const text = process.env.CONTRACT_TEXT || 'status: PASS';
console.log(JSON.stringify(codex ? { type: 'item.completed', item: { type: 'agent_message', text } } : { type: 'final', text }));
if (process.env.CONTRACT_STDERR) console.error(process.env.CONTRACT_STDERR);
process.exit(Number(process.env.CONTRACT_EXIT || 0));
`);
      chmodSync(fake, 0o755);
      const baseEnv = { [homeKey]: home, CODEX_BIN: fake, DSH_BIN: fake, CODEX_SANDBOX_EXEC_BIN: '/usr/bin/true', CONTRACT_ENGINE: engine, CONTRACT_TEXT: pass };
      const conversationId = `contract-${engine}-conversation`;
      const call = (args, input, extra = {}) => run('node', [dispatch, ...args], { cwd: repo, env: { ...baseEnv, ...extra }, input });
      const ok = r => assert.equal(r.code, 0, `${engine}: ${r.stdout}\n${r.stderr}`);
      const init = call(['swarm', 'init', '--cwd', repo, '--title', `Contracts ${engine}`, '--conversation', conversationId]);
      ok(init);
      const sid = init.stdout.match(/swarm:\s+(\S+)/i)[1];
      const dir = join(home, 'swarms', sid), sf = join(dir, 'swarm.json'), board = join(dir, 'board.md');
      const state = () => JSON.parse(readFileSync(sf, 'utf8')).workers;
      const latestBoardEntry = author => {
        const raw = readFileSync(board, 'utf8');
        const pattern = new RegExp(`^### \\[([^\\]]+)\\] @${author}$`, 'gm');
        let match, last;
        while ((match = pattern.exec(raw))) last = match;
        assert.ok(last, `${engine}: missing board entry for @${author}`);
        const rest = raw.slice(last.index + last[0].length).replace(/^\n/, '');
        const next = rest.search(/^### \[/m);
        return { header: last[0], fullTime: last[1], body: (next === -1 ? rest : rest.slice(0, next)).trim() };
      };
      const boardHeadline = author => latestBoardEntry(author).body.split('\n')[0];
      const specs = (names, workspace = 'inherit') => names.map(name => ({ name, workspace, brief: 'Characterize add/wake completion contract.' }));
      const addMany = (names, extra = {}, workspace = 'inherit') => call(['swarm', 'add', '--swarm', sid, '--concurrency', '8', '-'], JSON.stringify(specs(names, workspace)), extra);
      const add = (name, extra = {}, workspace = 'inherit') => addMany([name], extra, workspace);
      const wake = (name, extra = {}) => call(['swarm', 'wake', '--swarm', sid, '--name', name, '-m', 'Continue the task.'], undefined, extra);
      const wakeMany = (names, extra = {}) => call(['swarm', 'wake', '--swarm', sid, '--concurrency', '8', '-'], JSON.stringify(names.map(name => ({ name, message: 'Continue the task.' }))), extra);
      const renderedUsage = engine === 'codex' ? '120 tok (new 60, cached 40, out 20)' : '120 tok (new 100, cached 40, out 20)';

      // add: one run, per-run usage, persisted output, eligible pass gate.
      const initial = add('usage');
      ok(initial);
      let w = state().usage;
      assert.equal(w.state, 'waiting');
      assert.equal(w.runAttempt, 1);
      assert.equal(w.receiptOutcome, 'pass');
      assert.equal(w.receipt.valid, true);
      assert.equal(w.receipt.status, 'PASS');
      assert.equal(w.landEligible, true);
      assert.deepEqual(w.landBlockReasons, []);
      assert.deepEqual(w.usage, usageFor(engine, 1), `${engine}: add stores this run's usage`);
      assert.match(w.outputPath, new RegExp(`outputs/usage-${w.executionId}-a1\\.md$`));
      assert.equal(readFileSync(w.outputPath, 'utf8'), pass);
      assert.match(initial.stdout, /## (?:Codex|DSH) Swarm Add \(1 workers, concurrency=1\)/);
      assert.match(initial.stdout, /### \[WAITING\] @usage /);
      assert.ok(initial.stdout.includes(renderedUsage), `${engine}: add reports per-run usage: ${initial.stdout}`);
      assert.match(latestBoardEntry('usage').header, /^### \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] @usage$/);
      assert.equal(boardHeadline('usage'), 'status: PASS | scope: PASS | gate: eligible');
      const firstOutput = w.outputPath, firstExecution = w.executionId;

      // wake: runAttempt advances, the same execution keeps its first output, and usage accumulates.
      const wake1 = wake('usage');
      ok(wake1);
      w = state().usage;
      assert.equal(w.runAttempt, 2);
      assert.equal(w.executionId, firstExecution);
      assert.equal(w.wakeCount, 1);
      assert.equal(w.state, 'waiting');
      assert.deepEqual(w.usage, usageFor(engine, 2), `${engine}: wake accumulates usage across runs`);
      assert.match(w.outputPath, new RegExp(`outputs/usage-${w.executionId}-a2\\.md$`));
      assert.notEqual(w.outputPath, firstOutput);
      assert.equal(readFileSync(firstOutput, 'utf8'), pass);
      assert.equal(readFileSync(w.outputPath, 'utf8'), pass);
      assert.match(wake1.stdout, /## (?:Codex|DSH) Swarm Wake \(1 workers\)/);
      assert.match(wake1.stdout, /### \[WAITING\] @usage /);
      // The wake batch header reports this run only; the persisted contract above is cumulative.
      assert.ok(wake1.stdout.includes(renderedUsage), `${engine}: wake header reports the current run: ${wake1.stdout}`);
      assert.equal(boardHeadline('usage'), 'status: PASS | scope: PASS | gate: eligible');

      const wake2 = wake('usage', { CONTRACT_TURNS: '3' });
      ok(wake2);
      w = state().usage;
      assert.equal(w.runAttempt, 3);
      assert.equal(w.wakeCount, 2);
      assert.deepEqual(w.usage, usageFor(engine, 3), `${engine}: second wake keeps accumulating`);
      assert.match(w.outputPath, /-a3\.md$/);
      assert.equal(boardHeadline('usage'), 'status: PASS | scope: PASS | gate: eligible');

      if (engine === 'codex') {
        assert.deepEqual(w.sessionUsage, usageFor(engine, 3));
        assert.deepEqual(w.attemptUsage, usageFor(engine, 1));
        ok(wake('usage', { CONTRACT_TURNS: '3' }));
        assert.deepEqual(state().usage.usage, usageFor(engine, 3));
        assert.deepEqual(state().usage.attemptUsage, usageFor(engine, 0));
        assert.equal(state().usage.usageAvailable, true);
        ok(call(['swarm', 'wake', '--swarm', sid, '--name', 'usage', '--fresh', '-m', 'Restart']));
        assert.deepEqual(state().usage.sessionUsage, usageFor(engine, 1));
        assert.deepEqual(state().usage.usage, usageFor(engine, 4));
        for (const baseline of [usageFor(engine, 3), undefined]) {
          const data = JSON.parse(readFileSync(sf, 'utf8'));
          data.workers.usage.sessionUsage = baseline;
          writeFileSync(sf, JSON.stringify(data));
          const uncertain = wake('usage');
          ok(uncertain);
          assert.match(uncertain.stdout, /usage unavailable/);
          const current = state().usage;
          assert.equal(current.usageAvailable, false);
          assert.equal(current.usageUncertain, true);
          assert.equal(current.attemptUsage, null);
          assert.deepEqual(current.usage, usageFor(engine, 4));
          assert.deepEqual(current.sessionUsage, usageFor(engine, 2));
        }
      }

      // Real sidecar projection: the board headline is the first structured status line.
      const sidecar = await import(main);
      const view = await sidecar.getStatus({ conversationId }, engine === 'codex'
        ? { codexHome: home, appDataDirs: [] }
        : { dshHome: home, appDataDirs: [], apiKey: null });
      const usagePost = view.allBoardPosts.find(post => post.author === 'usage');
      assert.ok(usagePost, `${engine}: sidecar did not project the usage board post`);
      assert.equal(usagePost.body.split('\n')[0], 'status: PASS | scope: PASS | gate: eligible');
      assert.equal(usagePost.summary, 'status: PASS | scope: PASS | gate: eligible');
      assert.equal(usagePost.hasMore, true);
      assert.equal(view.displayedAgents.find(agent => agent.id === 'usage')?.lastReport, 'status: PASS | scope: PASS | gate: eligible');

      if (engine === 'codex') {
        const single = ['single', '--cwd', repo, '--conversation', 'single-usage'];
        ok(call([...single, '-'], 'Start.'));
        ok(call([...single, '--resume', '-'], 'Continue.'));
        const [first, second] = JSON.parse(readFileSync(join(home, 'codex-worker-state.json'), 'utf8')).tasks;
        assert.equal(second.executionId, first.executionId);
        assert.equal(second.runAttempt, 2);
        assert.deepEqual(second.attemptUsage, usageFor(engine, 1));
        assert.deepEqual(second.usage, usageFor(engine, 2));
        assert.deepEqual(second.sessionUsage, usageFor(engine, 2));
      }

      // add on an existing name starts a fresh execution with per-run usage again.
      const readd = add('usage');
      ok(readd);
      w = state().usage;
      assert.equal(w.runAttempt, 1);
      assert.equal(w.wakeCount, 0);
      assert.notEqual(w.executionId, firstExecution);
      assert.deepEqual(w.usage, usageFor(engine, 1), `${engine}: add resets to per-run usage`);
      assert.match(w.outputPath, new RegExp(`outputs/usage-${w.executionId}-a1\\.md$`));

      // Failed run: ineligible gate tag is derived from persisted reasons.
      const failedAdd = add('failed', { CONTRACT_EXIT: '7', CONTRACT_STDERR: 'contract failure' }, 'share');
      assert.notEqual(failedAdd.code, 0);
      w = state().failed;
      assert.equal(w.state, 'failed');
      assert.equal(w.runAttempt, 1);
      assert.equal(w.receiptOutcome, 'pass');
      assert.equal(w.landEligible, false);
      assert.deepEqual(w.landBlockReasons, ['worker_not_waiting']);
      assert.deepEqual(w.usage, usageFor(engine, 1));
      assert.match(failedAdd.stdout, /### \[FAIL\(7\)\] @failed /);
      assert.match(failedAdd.stdout, /Gate: INELIGIBLE \(worker_not_waiting\)/);
      assert.equal(boardHeadline('failed'), 'status: FAIL(7) | scope: PASS | gate: blocked(worker_not_waiting)');
      const failedWake = wake('failed', { CONTRACT_EXIT: '7', CONTRACT_STDERR: 'contract failure' });
      assert.notEqual(failedWake.code, 0);
      w = state().failed;
      assert.equal(w.runAttempt, 2);
      assert.equal(w.state, 'failed');
      assert.deepEqual(w.usage, usageFor(engine, 2));
      assert.deepEqual(w.landBlockReasons, ['worker_not_waiting']);
      assert.match(failedWake.stdout, /### \[FAIL\(7\)\] @failed /);
      assert.match(failedWake.stdout, /Gate: INELIGIBLE \(worker_not_waiting\)/);
      assert.equal(boardHeadline('failed'), 'status: FAIL(7) | scope: PASS | gate: blocked(worker_not_waiting)');

      // Blocked run: blocked receipt keeps its gate reasons and its own batch header.
      const blockedAdd = add('blocked', { CONTRACT_TEXT: blockedReceipt }, 'share');
      assert.notEqual(blockedAdd.code, 0);
      w = state().blocked;
      assert.equal(w.state, 'blocked');
      assert.equal(w.receiptOutcome, 'blocked');
      assert.equal(w.receipt.status, 'BLOCKED');
      assert.equal(w.landEligible, false);
      assert.deepEqual(w.landBlockReasons, ['worker_not_waiting', 'receipt_not_pass']);
      assert.match(blockedAdd.stdout, /### \[BLOCKED\(3\)\] @blocked /);
      assert.match(blockedAdd.stdout, /Gate: INELIGIBLE \(worker_not_waiting, receipt_not_pass\)/);
      assert.equal(boardHeadline('blocked'), 'status: BLOCKED(3) | scope: PASS | gate: blocked(worker_not_waiting, receipt_not_pass)');
      const blockedWake = wake('blocked', { CONTRACT_TEXT: blockedReceipt });
      assert.notEqual(blockedWake.code, 0);
      w = state().blocked;
      assert.equal(w.runAttempt, 2);
      assert.equal(w.state, 'blocked');
      assert.deepEqual(w.usage, usageFor(engine, 2));
      assert.match(blockedWake.stdout, /### \[BLOCKED\(3\)\] @blocked /);
      assert.match(blockedWake.stdout, /Gate: INELIGIBLE \(worker_not_waiting, receipt_not_pass\)/);
      assert.equal(boardHeadline('blocked'), 'status: BLOCKED(3) | scope: PASS | gate: blocked(worker_not_waiting, receipt_not_pass)');

      // status exposes the same stored gate tags for share workers.
      const status = call(['swarm', 'status', '--swarm', sid]);
      ok(status);
      assert.match(status.stdout, /@failed \[failed\][^\n]*gate=blocked\(worker_not_waiting\)/);
      assert.match(status.stdout, /@blocked \[blocked\][^\n]*gate=blocked\(worker_not_waiting, receipt_not_pass\)/);

      // Missing and killed workers fail the wake without creating state.
      const ghost = wake('ghost');
      assert.equal(ghost.code, 1);
      if (engine === 'dsh') {
        assert.match(ghost.stdout, /### \[FAIL\(1\)\] @ghost /);
        assert.match(ghost.stdout, /Output-Error: output unavailable/);
      } else assert.doesNotMatch(ghost.stdout, /Swarm Wake/);
      assert.match(ghost.stdout, /Worker @ghost not found or already killed\./);
      assert.equal(state().ghost, undefined);
      ok(call(['swarm', 'kill', '--swarm', sid, '--name', 'failed']));
      const killedWake = wake('failed');
      assert.equal(killedWake.code, 1);
      assert.match(killedWake.stdout, /Worker @failed not found or already killed\./);

      // 8k cap applies to wake batches too, with the full index persisted under outputs/.
      const marker = `CONTRACT-LONG-${engine}`;
      const longText = `${marker}\n${'evidence '.repeat(500)}\n${pass}`;
      const capNames = Array.from({ length: 40 }, (_, i) => `cap${i}`);
      const capAdd = addMany(capNames, { CONTRACT_TEXT: longText });
      ok(capAdd);
      assert.ok(capAdd.stdout.length <= 8000, `${engine}: capped add stdout`);
      assert.doesNotMatch(capAdd.stdout, new RegExp(marker));
      const capAddBatch = capAdd.stdout.match(/Batch-Index: (.+)/)?.[1].trim();
      assert.ok(capAddBatch?.startsWith(join(dir, 'outputs', 'batch-')), `${engine}: add batch index path`);
      const addIndex = readFileSync(capAddBatch, 'utf8');
      for (const name of capNames) {
        assert.ok(addIndex.includes(`Output: ${state()[name].outputPath}`), `${engine}: add index lists @${name}`);
        assert.ok(readFileSync(state()[name].outputPath, 'utf8').includes(marker));
      }
      const capWake = wakeMany(capNames, { CONTRACT_TEXT: longText });
      ok(capWake);
      assert.ok(capWake.stdout.length <= 8000, `${engine}: capped wake stdout`);
      assert.doesNotMatch(capWake.stdout, new RegExp(marker));
      const capWakeBatch = capWake.stdout.match(/Batch-Index: (.+)/)?.[1].trim();
      assert.ok(capWakeBatch?.startsWith(join(dir, 'outputs', 'batch-')), `${engine}: wake batch index path`);
      const wakeIndex = readFileSync(capWakeBatch, 'utf8');
      for (const name of capNames) {
        const capWorker = state()[name];
        assert.equal(capWorker.runAttempt, 2);
        assert.deepEqual(capWorker.usage, usageFor(engine, 2), `${engine}: @${name} wake usage accumulates`);
        assert.ok(wakeIndex.includes(`Output: ${capWorker.outputPath}`), `${engine}: wake index lists @${name}`);
        assert.ok(readFileSync(capWorker.outputPath, 'utf8').includes(marker));
      }

      console.log(`  [PASS] ${engine}: add/wake usage, gates, outputs, headlines, wake handling and 8k caps`);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
}

async function testWorkerPromptDelivery() {
  for (const [engine, dispatch] of [['codex', CODEX_DISPATCH], ['dsh', DSH_DISPATCH]]) {
    const tmp = mkdtempSync(join(tmpdir(), `prompt-${engine}-`));
    try {
      const home = join(tmp, 'home'), fake = join(tmp, 'worker'), capture = join(tmp, 'capture');
      const { repo } = initTempGitRepo(tmp);
      writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.CAPTURE, JSON.stringify({ prompt: fs.readFileSync(0, 'utf8'), args: process.argv.slice(2) }));
const text = process.env.REPLY;
const codex = process.env.ENGINE === 'codex';
console.log(JSON.stringify(codex ? { type: 'thread.started', thread_id: 'prior-id' } : { type: 'session', sessionId: 'prior-id' }));
console.log(JSON.stringify(codex ? { type: 'item.completed', item: { type: 'agent_message', text } } : { type: 'final', text }));
`, { mode: 0o755 });
      const env = { HOME: home, CODEX_HOME: home, DSH_HOME: home, CODEX_BIN: fake, DSH_BIN: fake,
        ENGINE: engine, CAPTURE: capture, FIXTURE_SECRET: 'fixture-should-be-redacted' };
      const pass = 'Finding: see example.txt:2\n```yaml\nstatus: PASS\nscope_compliance: PASS\nchecks_passed: [unit]\n';
      const call = (args, input, skip = 'optional: UI') => {
        const reply = pass + 'checks_not_run: ["' + skip + '"]\n```';
        const r = run(process.execPath, [dispatch, ...args], { cwd: repo, env: { ...env, REPLY: reply }, input });
        assert.equal(r.code, 0, engine + ': ' + r.stdout + r.stderr);
        return JSON.parse(readFileSync(capture, 'utf8'));
      };
      const task = 'Find the source.\n- Check this example:\n```js\nconst id = 1;\n```';
      const single = call(['single', '--cwd', repo, '-'], task);
      assert.ok(single.prompt.includes(task + '\n\n--- Execution ---\n'));
      const [execution, reporting] = single.prompt.split('\n\n--- Reporting ---\n');
      assert.doesNotMatch(execution, /checks_not_run|PASS requires evidence/);
      assert.match(reporting, /answer directly without a receipt[\s\S]+Only if a structured receipt[\s\S]+PASS requires evidence[\s\S]+checks_not_run/);
      assert.doesNotMatch(single.prompt, /Shared board:/);
      if (engine === 'codex') assert.ok(!single.args.includes('-p') && !single.args.includes('-m'));

      if (engine === 'codex') {
        assert.deepEqual(codexConfig(single.args, 'approval_policy'), ['approval_policy="never"']);
        const inherited = call(['single', '--cwd', repo, '--approval-policy', 'inherit', '-'], task);
        assert.deepEqual(codexConfig(inherited.args, 'approval_policy'), []);
      }
      const order = { name: 'one', brief: 'Scope: keep.txt only. Acceptance: replay. ' + env.FIXTURE_SECRET };
      const initial = call(['swarm', 'run', '--swarm', 'test', '--cwd', repo, '--goal', 'overall-marker'], JSON.stringify([order]));
      const file = join(home, 'swarms', 'test', 'swarm.json');
      const state = () => JSON.parse(readFileSync(file, 'utf8'));
      assert.match(initial.prompt, /End with one fenced YAML/);
      for (const prompt of [initial.prompt, single.prompt]) {
        assert.match(prompt, /existing changes/);
        assert.match(prompt, /PASS requires evidence/);
        assert.match(prompt, /review_verdict: SHIP \| SHIP_WITH_NOTES \| HOLD.*remaining_risks: \[\].*checks_failed/);
      }
      assert.equal(state().workers.one.landEligible, true);
      assert.ok(!readFileSync(file, 'utf8').includes(env.FIXTURE_SECRET));
      const args = ['swarm', 'wake', '--swarm', 'test', '--name', 'one'];
      const resumed = call([...args, '-m', 'Preserve JSON.'], undefined, 'required: replay');
      assert.ok(resumed.args.includes('prior-id'));
      if (engine === 'codex') assert.deepEqual(codexConfig(resumed.args, 'approval_policy'), ['approval_policy="never"']);
      assert.doesNotMatch(resumed.prompt, /keep\.txt only|overall-marker/);
      const worker = state().workers.one;
      assert.equal(worker.receiptOutcome, 'partial');
      assert.equal(worker.receipt.reportedStatus, 'PASS');
      assert.equal(worker.landEligible, false);
      assert.ok(worker.landBlockReasons.includes('required_check_not_run'));
      writeFileSync(join(home, 'swarms', 'test', 'board.md'), 'untrusted-board-marker');
      const fresh = call([...args, '--fresh', '-m', 'Now verify.']);
      assert.ok(!fresh.args.includes('prior-id'));
      const evidence = JSON.parse(fresh.prompt.split('Prior evidence ')[1].split('): ')[1].split('\n')[0]);
      assert.equal(evidence.attempt, 2);
      assert.equal(evidence.state, worker.state);
      for (const part of ['overall-marker', 'keep.txt only', 'Acceptance: replay', 'Preserve JSON.', 'required: replay', 'Now verify.']) {
        assert.equal(fresh.prompt.split(part).length, 2, part);
      }
      assert.doesNotMatch(fresh.prompt, /untrusted-board-marker|fixture-should-be-redacted/);
      assert.ok(fresh.prompt.indexOf('Preserve JSON.') < fresh.prompt.indexOf('Now verify.'));
      const legacy = state();
      delete legacy.workers.one.taskContext;
      legacy.workers.one.sessionId = '';
      writeFileSync(file, JSON.stringify(legacy));
      const lost = call([...args, '-m', 'Recheck.']);
      assert.match(lost.prompt, /Context incomplete/);
      assert.doesNotMatch(lost.prompt, /keep\.txt only|untrusted-board-marker/);
      const mod = await import(`../plugins/${engine}-worker/lib/worker-prompt.mjs`);
      const requested = mod.singlePrompt('- Report with a structured receipt.');
      assert.match(requested, /receipt\.\n\n--- Execution ---[\s\S]+status: PASS \| PARTIAL \| BLOCKED/);
      assert.doesNotMatch(initial.prompt, /answer directly without a receipt/);

      const prior = (receipt, outputPath = 'reports/result.md') => {
        const prompt = mod.swarmPrompt({ data: {}, boardFile: 'board.md' }, {
          name: 'one', cwd: repo, receiptOutcome: 'partial', taskContext: mod.initialContext('Keep scope.'),
          receipt, outputPath, runAttempt: 7, state: 'failed', timeoutReason: 'idle',
          completionSnapshot: { patchSha256: 'a'.repeat(64), baseSha: 'b'.repeat(40) },
          diffStat: 'file | 1+\n'.repeat(100) + '100 files changed', lastActivity: 'Running Bearer dummy-value'
        }, 'Continue.', true);
        const raw = prompt.split('\n').find(line => line.startsWith('Prior evidence ')).split('): ')[1];
        assert.ok(raw.length <= 2048);
        assert.ok(!raw.includes('dummy-value'));
        return JSON.parse(raw);
      };
      const small = { blockers: ['offline'], checksFailed: ['unit'], checksNotRun: ['optional: UI', 'required: replay'] };
      const fallback = prior(null, 'out/' + 'x'.repeat(3000));
      assert.match(fallback.diffStat, /^100 files changed/);
      assert.match(fallback.lastActivity, /Running Bearer REDACTED/);
      assert.equal(fallback.attempt, 7);
      assert.equal(fallback.state, 'failed');
      assert.equal(fallback.timeoutReason, 'idle');
      assert.equal(fallback.patchSha256, 'a'.repeat(64));
      assert.equal(fallback.baseSha, 'b'.repeat(40));
      const complete = prior(small);
      assert.equal(complete.diffStat, undefined);
      assert.equal(complete.lastActivity, undefined);
      assert.equal(complete.truncated, undefined);
      assert.deepEqual(complete.skipped, ['required: replay', 'optional: UI']);
      const many = Array.from({ length: 100 }, (_, i) => 'src/components/feature-' + i + '.js');
      const large = prior({ ...small, changedFiles: many, checksPassed: many });
      assert.equal(large.truncated, true);
      assert.equal(large.outcome, 'partial');
      assert.deepEqual(large.blockers, small.blockers);
      assert.deepEqual(large.failed, small.checksFailed);
      assert.deepEqual(large.skipped, complete.skipped);
      assert.equal(large.output, 'reports/result.md');
      for (const k of ['changed', 'passed']) assert.equal(large.omitted[k] + large[k].length, many.length);
      const long = '😀"\n\\\u0000'.repeat(1000);
      const { parseWorkerReceipt } = await import(`../plugins/${engine}-worker/bin/receipt-gate.mjs`);
      const review = parseWorkerReceipt(pass + 'review_verdict: HOLD\nremaining_risks: [schema drift]\n```');
      for (const evidence of [prior(review), prior(review, 'out/' + long)]) {
        assert.equal(evidence.verdict, 'HOLD');
        assert.deepEqual(evidence.remainingRisks, ['schema drift']);
      }
      assert.deepEqual(prior({ remainingRisks: ['legacy risk'] }).remainingRisks, ['legacy risk']);
      const extreme = prior({
        ...review, remainingRisks: ['schema drift Bearer dummy-value ' + long, 'second'],
        blockers: ['Bearer dummy-value' + long, 'second'], checksFailed: ['unit ' + long],
        checksNotRun: [...many, 'required: replay ' + long]
      }, 'out/' + long);
      assert.match(extreme.blockers[0], /^Bearer REDACTED.*…$/s);
      assert.equal(extreme.verdict, 'HOLD');
      assert.match(extreme.remainingRisks[0], /^schema drift Bearer REDACTED .*…$/s);
      assert.equal(extreme.omitted.remainingRisks, 1);
      assert.match(extreme.failed[0], /^unit /);
      assert.match(extreme.skipped[0], /^required: replay /);
      assert.match(extreme.output, /^out\//);
      assert.equal(extreme.omitted.skipped + extreme.skipped.length, many.length + 1);
      for (const text of [extreme.output, extreme.blockers[0], extreme.failed[0], extreme.skipped[0]]) {
        assert.doesNotMatch(text, /[\uD800-\uDFFF]/u);
      }
      const bounded = mod.nextContext(mod.initialContext('Scope.'), 'x'.repeat(8193));
      assert.equal(bounded.incomplete, true);
      assert.deepEqual(bounded.updates, []);
      assert.equal(bounded.brief, 'Scope.');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  console.log('[PASS] Single, resumed, fresh and legacy prompt delivery and required-check gates (both engines)');
}

// Executed as a standalone CLI inside a disposable repository.
function lifecycleFixture() {
  const fs = require('node:fs');
  const { ENGINE, MODE, MARKER } = process.env;
  const codex = ENGINE === 'codex';
  const emit = event => console.log(JSON.stringify(event));
  const message = text => emit(codex ? { type: 'item.completed', item: { type: 'agent_message', text } } : { type: 'final', text });
  const pass = 'status: PASS\nscope_compliance: PASS\nchecks_passed: [unit]';
  emit(codex ? { type: 'thread.started', thread_id: 'life-session' } : { type: 'session', sessionId: 'life-session' });
  if (!MODE) {
    if (codex) emit({ type: 'turn.completed', usage: { input_tokens: 80, output_tokens: 20 } });
    message(pass);
    return;
  }
  // Bound even an orphaned fixture if the dispatcher under test breaks.
  setTimeout(() => process.exit(9), 20000);
  if (MODE === 'idle') {
    for (const text of ['evicted-marker', pass, 'middle-marker Bearer hidden-value ' + 'x'.repeat(2000), 'still busy Bearer hidden-value']) message(text);
    setInterval(() => { console.log('{"type":"noise"}'); console.error('noise'); }, 100);
    return;
  }
  if (MODE === 'tree') {
    const script = "process.on('SIGTERM', () => require('node:fs').writeFileSync(process.env.MARKER + '.term', 'yes'));" +
      "require('node:fs').writeFileSync(process.env.MARKER, String(process.pid)); setTimeout(() => {}, 20000)";
    require('node:child_process').spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  }
  const command = 'private-argument Bearer hidden-value';
  setInterval(() => emit(codex
    ? { type: 'item.started', item: { type: 'command_execution', id: 'one', command } }
    : { type: 'tool_start', args: command }), 100);
}

async function testLifecycle(engine, dispatch) {
  const tmp = mkdtempSync(join(tmpdir(), 'lifecycle-' + engine + '-'));
  const codex = engine === 'codex', prefix = engine.toUpperCase() + '_WORKER_';
  const home = join(tmp, 'home'), fake = join(tmp, 'fixture.cjs'), marker = join(tmp, 'grandchild');
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (check, label) => {
    const end = Date.now() + 8000;
    while (!check()) {
      assert.ok(Date.now() < end, engine + ' waiting for ' + label);
      await sleep(50);
    }
  };
  const dead = pid => {
    try { process.kill(pid, 0); return false; }
    catch (e) { if (e.code === 'ESRCH') return true; throw e; }
  };
  try {
    const { repo } = initTempGitRepo(tmp);
    writeFileSync(fake, '#!/usr/bin/env node\n(' + lifecycleFixture.toString() + ')();\n', { mode: 0o755 });
    const env = { HOME: home, CODEX_HOME: home, DSH_HOME: home, CODEX_BIN: fake, DSH_BIN: fake,
      ENGINE: engine, MODE: '', MARKER: marker, [prefix + 'TIMEOUT']: undefined, [prefix + 'IDLE_TIMEOUT']: undefined };
    const call = (args, extra = {}, input = '') => run(process.execPath, [dispatch, ...args], { cwd: repo, env: { ...env, ...extra }, input });
    const ok = r => assert.equal(r.code, 0, engine + ' ' + r.stdout + r.stderr);
    const swarm = (action, ...args) => ['swarm', action, '--swarm', 'life', ...args];
    const file = join(tmp, 'input file.json'), dir = join(home, 'swarms', 'life'), sf = join(dir, 'swarm.json');
    const raw = () => readFileSync(sf, 'utf8');
    const worker = () => JSON.parse(raw()).workers.live;
    const patch = fields => {
      const data = JSON.parse(raw());
      Object.assign(data.workers.live, fields);
      writeFileSync(sf, JSON.stringify(data));
    };
    const spec = { name: 'live', brief: 'Exercise lifecycle', workspace: 'share' };
    const limits = (w, wall, idle) => assert.deepEqual([w.effectiveTimeoutSec, w.effectiveIdleTimeoutSec], [wall, idle]);
    writeFileSync(file, JSON.stringify([spec]));
    ok(call(swarm('run', '--cwd', repo, '--file', file)));
    limits(worker(), codex ? 1800 : 300, 0);
    const overrides = { [prefix + 'TIMEOUT']: '70', [prefix + 'IDLE_TIMEOUT']: '12' };
    writeFileSync(file, JSON.stringify([{ ...spec, workspace: 'inherit', name: 'env' }]));
    ok(call(swarm('add', '--file', file), overrides));
    limits(JSON.parse(raw()).workers.env, 70, 12);
    const target = { name: 'live', message: 'Resume' };
    writeFileSync(file, JSON.stringify([{ ...target, timeout: 40, idleTimeout: 0 }]));
    ok(call(swarm('wake', '--file', file, '--timeout', '50', '--idle-timeout', '8'), overrides));
    limits(worker(), 40, 0);
    const wake = swarm('wake', '--name', 'live', '-m', 'Continue');
    ok(call([...wake, '--timeout', '50', '--idle-timeout', '8'], overrides));
    limits(worker(), 50, 8);
    const before = raw();
    for (const action of ['add', 'run', 'wake']) {
      for (const conflict of [['--file', file, file], [file, '--file', file], ['--message', 'x', '--file', file], ['--file', file, '-m', 'x']]) {
        const r = call(swarm(action, ...conflict));
        assert.notEqual(r.code, 0);
        assert.match(r.stderr, /input|source|--file/i);
      }
    }
    for (const args of [['--timeout', '0'], ['--idle-timeout', '-1'], ['--idle-timeout', '0.5'],
      ...(codex ? [['--approval-policy', 'sometimes']] : [])]) {
      assert.notEqual(call([...wake, ...args]).code, 0);
    }
    for (const fields of [{ timeout: 0 }, { idleTimeout: -1 }]) {
      assert.notEqual(call(swarm('wake', '-'), {}, JSON.stringify([{ ...target, ...fields }])).code, 0);
    }
    const duplicate = call(swarm('wake', '-'), {}, JSON.stringify([target, target]));
    assert.match(duplicate.stderr, /duplicate wake/i);
    assert.notEqual(duplicate.code, 0);
    for (const args of [[], ['--name', 'live', '--all']]) assert.equal(call(swarm('kill', ...args)).code, 2);
    assert.equal(raw(), before);
    const gone = 2147483647;
    assert.ok(dead(gone));
    for (const [pid, childPid] of [[process.pid, gone], [gone, process.pid]]) {
      patch({ state: 'working', pid, childPid });
      assert.notEqual(call(wake).code, 0);
      const killed = call(swarm('kill', '--name', 'live', '--force'));
      assert.notEqual(killed.code, 0);
      assert.match(killed.stdout + killed.stderr, /active|ownership/i);
      assert.equal(worker().state, 'working');
      assert.ok(existsSync(worker().worktreePath));
    }
    patch({ pid: gone, childPid: gone });
    const stale = raw(), previous = worker();
    assert.match(call(swarm('status')).stdout, /@live \[interrupted \(stale pid\)\]/);
    assert.equal(raw(), stale);
    console.log('  [PASS] ' + engine + ': file inputs, timeout precedence, kill safety and read-only stale status');

    if (process.platform !== 'win32') {
      for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
        const child = spawn(process.execPath, [dispatch, ...wake, '--timeout', '15', '--idle-timeout', '2'],
          { cwd: repo, env: { ...process.env, ...env, MODE: 'active' }, stdio: ['ignore', 'pipe', 'pipe'] });
        let logs = '';
        for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { logs += chunk; });
        const done = new Promise(resolve => child.once('close', resolve));
        try {
          await until(() => worker().pid === child.pid && worker().childPid && worker().lastActivityAt, 'live PID');
          const live = worker();
          assert.equal(live.processGroupId, live.childPid);
          assert.equal(live.previousInterruption.reason, 'stale_pid');
          assert.equal(live.previousInterruption.runAttempt, previous.runAttempt);
          if (signal === 'SIGINT') {
            assert.equal(live.runAttempt, previous.runAttempt + 1);
            const concurrent = call(wake);
            assert.notEqual(concurrent.code, 0);
            assert.match(concurrent.stderr, /active|changed/i);
            assert.equal(worker().runAttempt, live.runAttempt);
            await until(() => /Running (command|tool)/.test(worker().lastActivity), 'throttled progress');
            const updated = worker();
            if (codex) {
              assert.equal(updated.activeCommandCount, 1);
              assert.ok(updated.commandStartedAt > 0);
            }
            await sleep(350);
            assert.equal(worker().updatedAt, updated.updatedAt, 'burst events should coalesce');
            const status = call(swarm('status'));
            ok(status);
            assert.match(status.stdout, /@live \[working\].*last activity \d+s ago.*Running (command|tool)/);
            assert.doesNotMatch(raw() + status.stdout, /private-argument|hidden-value/);
          }
          child.kill(signal);
          assert.equal(await done, code, logs);
          await until(() => dead(live.childPid), 'worker shutdown');
          const stopped = worker();
          assert.equal(stopped.state, 'interrupted');
          assert.equal(stopped.timedOut, false);
          assert.equal(stopped.exitCode, code);
          assert.equal(stopped.landEligible, false);
          if (codex) {
            assert.equal(stopped.usageAvailable, false);
            assert.deepEqual(stopped.usage, previous.usage);
            assert.deepEqual(stopped.sessionUsage, previous.sessionUsage);
          }
        } finally {
          if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
          await done;
        }
      }
      // Replace the attempt between two progress flushes. Neither queued
      // progress nor the final write may resurrect the older execution.
      const attempt = worker().runAttempt;
      const old = runAsync(process.execPath, [dispatch, ...wake, '--timeout', '5'], { cwd: repo, env: { ...env, MODE: 'active' } });
      try {
        await until(() => worker().runAttempt === attempt + 1 && worker().lastActivityAt, 'first flush');
        patch({ runAttempt: attempt + 2, lastActivity: 'replacement' });
        await sleep(3400);
        assert.equal(worker().lastActivity, 'replacement');
        assert.notEqual((await old).code, 0);
        assert.equal(worker().lastActivity, 'replacement');
      } finally { await old; }
      console.log('  [PASS] ' + engine + ': stale recovery, concurrent wake, guarded progress and interruption');

      const tree = call(['single', '--cwd', repo, '--timeout', '2', '--idle-timeout', '1', '-'], { MODE: 'tree' }, 'Run');
      assert.equal(tree.code, 124, tree.stdout + tree.stderr);
      assert.match(tree.stderr, /\(wall\)/);
      assert.ok(existsSync(marker + '.term'), 'grandchild should receive SIGTERM');
      const grandchild = Number(readFileSync(marker, 'utf8'));
      await until(() => dead(grandchild), 'SIGKILL of TERM-resistant grandchild');
      const task = JSON.parse(readFileSync(join(home, engine + '-worker-state.json'), 'utf8')).tasks.at(-1);
      assert.equal(task.status, 'timeout');
      assert.equal(task.timeoutReason, 'wall');
      assert.equal(task.processGroupId, task.childPid);
      console.log('  [PASS] ' + engine + ': wall deadline and POSIX process group escalation');
    }
    const idle = call([...wake, '--timeout', '8', '--idle-timeout', '1'], { MODE: 'idle' });
    assert.equal(idle.code, 1, idle.stdout + idle.stderr);
    assert.match(idle.stdout, /FAIL\(124\)/);
    const timed = worker();
    assert.equal(timed.exitCode, 124);
    assert.equal(timed.timeoutReason, 'idle');
    assert.equal(timed.timedOut, true);
    assert.equal(timed.receiptOutcome, 'missing');
    assert.equal(timed.landEligible, false);
    assert.ok(timed.landBlockReasons.includes('worker_not_waiting'));
    const output = readFileSync(timed.outputPath, 'utf8');
    assert.equal(output, 'still busy Bearer REDACTED');
    assert.doesNotMatch(raw() + idle.stdout + idle.stderr, /hidden-value|evicted-marker/);
    assert.ok(idle.stdout.length <= 8000);
    const diag = idle.stdout.slice(idle.stdout.indexOf(codex ? 'Timeout (idle)' : '[dsh-worker] timed out (idle)')).trimEnd();
    assert.ok(diag.length <= 1500);
    assert.match(diag, /\(idle\).*last activity/is);
    assert.match(diag, /sessionId: life-session/);
    assert.match(diag, /swarm wake/);
    assert.match(diag, /still busy Bearer REDACTED/);
    if (codex) {
      const recent = diag.split('\n').filter(line => line.startsWith('  > '));
      assert.equal(recent.length, 3);
      assert.ok(recent.every(line => line.length <= 504));
      assert.match(diag, /status: PASS.*middle-marker Bearer REDACTED/s);
    }
    assert.doesNotMatch(readFileSync(join(dir, 'board.md'), 'utf8'), /middle-marker|still busy|life-session|\(idle\)/);
    console.log('  [PASS] ' + engine + ': idle timeout, redacted diagnostics and receipt isolation');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function main() {
  // The suite uses fake workers; keep unrelated tests independent of the host Seatbelt.
  process.env.CODEX_SANDBOX_EXEC_BIN = '/usr/bin/true';
  for (const f of [CODEX_DISPATCH, DSH_DISPATCH, CODEX_MAIN, DSH_MAIN]) {
    const chk = run('node', ['--check', f]);
    assert.equal(chk.code, 0, `node --check failed on ${f}: ${chk.stderr}`);
  }
  console.log('[PASS] node --check passed on all 4 .mjs files');

  for (const suite of ['prune.verify.mjs', 'lock.verify.mjs', 'update-check.verify.mjs', 'verification.verify.mjs', 'verification-demo.verify.mjs', 'verification-counterexamples.verify.mjs', 'verification-cases.verify.mjs']) {
    execFileSync(process.execPath, [fileURLToPath(new URL(suite, import.meta.url))], { stdio: 'inherit' });
  }

  await testWorkerPromptDelivery();
  await testLifecycle('codex', CODEX_DISPATCH);
  await testLifecycle('dsh', DSH_DISPATCH);
  await testPhaseTwoOutputs();
  await testSwarmAddWakeContracts();
  await testReceiptAndLandingGate();
  await testSwarmSidecarContract();
  await testCodexModelPreferences();
  await testCodexRawWorkerModels();
  await testCodexModelSelection();
  await testCodexProQuotaAndPrefs();
  await testNestedSeatbeltAndBlockedStatus();
  await testEngine('codex-worker', CODEX_DISPATCH, 'CODEX_HOME');
  await testEngine('dsh-worker', DSH_DISPATCH, 'DSH_HOME');
  await testLandKillAndOutputCaps('codex-worker', CODEX_DISPATCH, 'CODEX_HOME');
  await testLandKillAndOutputCaps('dsh-worker', DSH_DISPATCH, 'DSH_HOME');
  await testSwarmRunValidation('codex-worker', CODEX_DISPATCH, 'CODEX_HOME', [
    { label: 'invalid JSON', input: '{not json', pattern: /JSON|Unexpected/i },
    { label: 'invalid spec reasoningEffort', input: JSON.stringify([{ name: 'w1', brief: 'x', reasoningEffort: 'ultra' }]), pattern: /effort/i },
    { label: 'invalid --reasoning-effort', input: JSON.stringify([{ name: 'w1', brief: 'x' }]), pattern: /effort/i, extra: ['--reasoning-effort', 'ultra'] }
  ]);
  await testSwarmRunValidation('dsh-worker', DSH_DISPATCH, 'DSH_HOME', [
    { label: 'invalid JSON', input: '{not json', pattern: /JSON|Unexpected/i },
    { label: 'invalid spec tier', input: JSON.stringify([{ name: 'w1', brief: 'x', tier: 'turbo' }]), pattern: /tier/i },
    { label: 'invalid spec effort', input: JSON.stringify([{ name: 'w1', brief: 'x', effort: 'ultra' }]), pattern: /effort/i }
  ]);
  await testCrossEngineBoardAndConcurrency();
  await testCodexMissingProfileFallback();
  await testDshPrefsAndOverride();
  await testPrefsDispatchNoticesAndPersistence();
  await testStatusOnlyHook();
  await testDshSidecarPlanA();
  await testDshAuthAndCost();
  const { runContractLint } = await import('./contract-lint.mjs');
  runContractLint();
  console.log('\nALL v0.1 VERIFICATION TESTS PASSED (including DSH sidecar Plan A)!');
}

main().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
