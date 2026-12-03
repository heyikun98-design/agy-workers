#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  assert.equal(run('git', ['commit', '-m', 'init'], { cwd: repo }).code, 0);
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
    assert.equal(run('git', ['commit', '-m', 'illegal worker commit'], { cwd: wt1 }).code, 0);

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
    assert.equal(run('git', ['commit', '-m', 'main drift'], { cwd: repo }).code, 0);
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
    assert.equal(run('git', ['commit', '--allow-empty', '-m', 'empty worker commit'], { cwd: wt3 }).code, 0);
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
    assert.equal(run('git', ['commit', '-m', 'monorepo dirs'], { cwd: repo }).code, 0);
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

    // 14. --help exits 0
    const helpRes = run('node', [dispatchPath, 'swarm', '--help'], { env });
    assert.equal(helpRes.code, 0, `swarm --help exited ${helpRes.code}`);
    console.log('  [PASS] swarm --help exits 0');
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

async function main() {
  for (const f of [CODEX_DISPATCH, DSH_DISPATCH, CODEX_MAIN, DSH_MAIN]) {
    const chk = run('node', ['--check', f]);
    assert.equal(chk.code, 0, `node --check failed on ${f}: ${chk.stderr}`);
  }
  console.log('[PASS] node --check passed on all 4 .mjs files');

  await testEngine('codex-worker', CODEX_DISPATCH, 'CODEX_HOME');
  await testEngine('dsh-worker', DSH_DISPATCH, 'DSH_HOME');
  await testCrossEngineBoardAndConcurrency();
  await testCodexMissingProfileFallback();
  console.log('\nALL v0.1 VERIFICATION TESTS PASSED (32/32)!');
}

main().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
