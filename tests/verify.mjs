#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateCostCny, isPeakBeijing, resolveAuthConfig, fetchApiBalance, getStatus } from '../plugins/dsh-worker/sidecars/dsh/main.mjs';

const CODEX_DISPATCH = fileURLToPath(new URL('../plugins/codex-worker/bin/codex-dispatch.mjs', import.meta.url));
const DSH_DISPATCH = fileURLToPath(new URL('../plugins/dsh-worker/bin/dsh-dispatch.mjs', import.meta.url));
const CODEX_MAIN = fileURLToPath(new URL('../plugins/codex-worker/sidecars/codex/main.mjs', import.meta.url));
const DSH_MAIN = fileURLToPath(new URL('../plugins/dsh-worker/sidecars/dsh/main.mjs', import.meta.url));

function run(cmd, args, opts = {}) {
  try {
    const out = execFileSync(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}) },
      encoding: 'utf8',
      input: opts.input,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    return { code: 0, stdout: out, stderr: '' };
  } catch (err) {
    return {
      code: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || '')
    };
  }
}

function runAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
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
      const env = { ...base, ENGINE: engine, PROBE_EXIT: '0', RECEIPT: 'status: BLOCKED' };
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
      const pass = single(engine, { RECEIPT: 'status: BLOCKED\nstatus: PASS\nbody BLOCKED sandbox-exec: sandbox_apply: Operation not permitted' });
      assert.equal(pass.code, 0, pass.stderr); assert.equal(state(engine).status, 'ok'); assert.equal(state(engine).blockedReason, undefined);
      const nested = single(engine, { RECEIPT: 'sandbox-exec: sandbox_apply: Operation not permitted' });
      assert.equal(nested.code, 71); assert.equal(state(engine).blockedReason, 'nested_sandbox');
    }
    console.log('  [PASS] sandbox preflight and worker receipts');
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
