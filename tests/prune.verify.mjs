#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINES = [
  {
    label: 'codex',
    homeEnv: 'CODEX_HOME',
    dispatch: fileURLToPath(new URL('../plugins/codex-worker/bin/codex-dispatch.mjs', import.meta.url))
  },
  {
    label: 'dsh',
    homeEnv: 'DSH_HOME',
    dispatch: fileURLToPath(new URL('../plugins/dsh-worker/bin/dsh-dispatch.mjs', import.meta.url))
  }
];

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env || process.env,
    encoding: 'utf8',
    input: opts.input,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const stderr = `${res.stderr || ''}${res.error ? res.error.message : ''}`;
  return { code: res.status ?? 1, stdout: String(res.stdout || ''), stderr: String(stderr) };
}

function git(cwd, args) {
  const res = run('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function commitIndex(cwd, message, { empty = false } = {}) {
  if (!empty) git(cwd, ['add', '-A']);
  const tree = git(cwd, ['write-tree']);
  const parent = run('git', ['rev-parse', '--verify', 'HEAD'], { cwd });
  const args = ['commit-tree', tree, '-m', message];
  if (parent.code === 0) args.push('-p', parent.stdout.trim());
  const sha = git(cwd, args);
  git(cwd, ['update-ref', 'HEAD', sha]);
  return sha;
}

function initRepo(root) {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test User']);
  writeFileSync(join(repo, 'keep.txt'), 'base content\n');
  const parentSha = commitIndex(repo, 'base content');
  const baseSha = commitIndex(repo, 'base empty commit', { empty: true });
  return { repo, parentSha, baseSha };
}

function saveSwarm(sandbox) {
  writeFileSync(sandbox.file, JSON.stringify(sandbox.data, null, 2));
}

function newSandbox(engine) {
  const tmp = mkdtempSync(join(tmpdir(), `prune-${engine.label}-`));
  const { repo, parentSha, baseSha } = initRepo(tmp);
  const home = join(tmp, 'home');
  const swarmId = 'prune-swarm';
  const swarmDir = join(home, 'swarms', swarmId);
  mkdirSync(join(swarmDir, 'worktrees'), { recursive: true });
  const file = join(swarmDir, 'swarm.json');
  const data = {
    swarmId,
    cwd: repo,
    boardFile: join(swarmDir, 'board.md'),
    workers: {},
    updatedAt: Date.now()
  };
  writeFileSync(file, JSON.stringify(data, null, 2));
  const env = { ...process.env, [engine.homeEnv]: home };
  delete env.CODEX_SWARM_ROOT;
  delete env.DSH_SWARM_ROOT;
  return { tmp, home, repo, parentSha, baseSha, swarmId, swarmDir, file, data, env };
}

function addWorktree(sandbox, name, worker, at = sandbox.baseSha) {
  const wt = join(sandbox.swarmDir, 'worktrees', name);
  git(sandbox.repo, ['worktree', 'add', '--detach', wt, at]);
  if (worker !== null) {
    sandbox.data.workers[name] = {
      name,
      worktreePath: wt,
      state: 'killed',
      pid: null,
      worktreeCreatedAt: Date.now(),
      updatedAt: Date.now(),
      ...worker
    };
    saveSwarm(sandbox);
  }
  return wt;
}

function withSandbox(engine, fn) {
  const sandbox = newSandbox(engine);
  try { fn(sandbox); }
  finally { rmSync(sandbox.tmp, { recursive: true, force: true }); }
}

function output(res) {
  return `${res.stdout}\n${res.stderr}`;
}

function prune(engine, sandbox, extra = []) {
  return run('node', [engine.dispatch, 'swarm', 'prune', '--swarm', sandbox.swarmId, ...extra], { env: sandbox.env });
}

function testEngine(engine) {
  console.log(`\n=== ${engine.label} ===`);

  // Orphan worktree: a worktree directory exists but no worker record references it.
  withSandbox(engine, (sb) => {
    const wt = addWorktree(sb, 'orphan', null);
    const res = prune(engine, sb);
    assert.equal(res.code, 1, `orphan prune must fail closed: ${output(res)}`);
    assert.equal(existsSync(wt), true, 'orphan worktree must be preserved');
    assert.match(output(res), /no worker record/i);
    console.log('  [PASS] orphan worktree without worker record preserved');
  });

  // Worker record exists but has no baseSha.
  withSandbox(engine, (sb) => {
    const wt = addWorktree(sb, 'missing-base', { state: 'killed' });
    const res = prune(engine, sb);
    assert.equal(res.code, 1, `missing baseSha prune must fail closed: ${output(res)}`);
    assert.equal(existsSync(wt), true, 'worktree with missing baseSha must be preserved');
    assert.match(output(res), /missing baseSha/i);
    console.log('  [PASS] worker with missing baseSha preserved');
  });

  // Worker record has a baseSha that cannot be resolved to a commit.
  withSandbox(engine, (sb) => {
    const wt = addWorktree(sb, 'invalid-base', { state: 'killed', baseSha: 'f'.repeat(40) });
    const res = prune(engine, sb);
    assert.equal(res.code, 1, `invalid baseSha prune must fail closed: ${output(res)}`);
    assert.equal(existsSync(wt), true, 'worktree with invalid baseSha must be preserved');
    assert.match(output(res), /invalid baseSha/i);
    console.log('  [PASS] worker with invalid baseSha preserved');
  });

  // Unique source HEAD, even when the net diff is empty: one empty descendant commit and
  // one ancestor commit with the same tree. Neither may be pruned when sourceHead !== baseSha.
  withSandbox(engine, (sb) => {
    const ahead = addWorktree(sb, 'unique-ahead', { baseSha: sb.baseSha });
    commitIndex(ahead, 'empty ahead commit', { empty: true });
    assert.equal(git(ahead, ['rev-list', '--count', `${sb.baseSha}..HEAD`]), '1');
    assert.equal(git(ahead, ['diff', '--name-only', sb.baseSha, 'HEAD']), '', 'ahead net diff must be empty');

    const behind = addWorktree(sb, 'unique-behind', { baseSha: sb.baseSha });
    git(behind, ['reset', '--hard', sb.parentSha]);
    assert.equal(git(behind, ['rev-parse', 'HEAD']), sb.parentSha);
    assert.equal(git(behind, ['rev-list', '--count', `${sb.baseSha}..HEAD`]), '0');
    assert.equal(git(behind, ['diff', '--name-only', sb.baseSha, 'HEAD']), '', 'behind net diff must be empty');

    const res = prune(engine, sb);
    assert.equal(res.code, 1, `sourceHead mismatch prune must fail closed: ${output(res)}`);
    assert.equal(existsSync(ahead), true, 'empty descendant commit worktree must be preserved');
    assert.equal(existsSync(behind), true, 'same-tree ancestor worktree must be preserved');
    assert.match(output(res), /does not match recorded baseSha/i);
    console.log('  [PASS] sourceHead !== baseSha refused even with empty net diff');
  });

  // Main HEAD advancing does not matter as long as the worktree HEAD equals its recorded baseSha.
  withSandbox(engine, (sb) => {
    const wt = addWorktree(sb, 'safe-drift', { baseSha: sb.baseSha });
    writeFileSync(join(sb.repo, 'main-advance.txt'), 'main advanced\n');
    const mainHead = commitIndex(sb.repo, 'advance main');
    assert.notEqual(mainHead, sb.baseSha);
    assert.equal(git(wt, ['rev-parse', 'HEAD']), sb.baseSha);
    const res = prune(engine, sb);
    assert.equal(res.code, 0, `safe worktree with advanced main HEAD should prune: ${output(res)}`);
    assert.equal(existsSync(wt), false, 'worktree at recorded baseSha should be pruned after main advances');
    assert.match(output(res), /Pruning/i);
    console.log('  [PASS] main HEAD advancing while sourceHead === baseSha is safe');
  });

  // Dirty tracked file.
  withSandbox(engine, (sb) => {
    const wt = addWorktree(sb, 'dirty', { baseSha: sb.baseSha });
    writeFileSync(join(wt, 'keep.txt'), 'unsaved work\n');
    const res = prune(engine, sb);
    assert.equal(res.code, 0, `dirty skip must not fail the command: ${output(res)}`);
    assert.equal(existsSync(wt), true, 'dirty worktree must be preserved');
    assert.match(output(res), /dirty|unlanded|ahead/i);
    console.log('  [PASS] dirty worktree preserved');
  });

  // Untracked file.
  withSandbox(engine, (sb) => {
    const wt = addWorktree(sb, 'untracked', { baseSha: sb.baseSha });
    writeFileSync(join(wt, 'scratch.txt'), 'untracked work\n');
    const res = prune(engine, sb);
    assert.equal(res.code, 0, `untracked skip must not fail the command: ${output(res)}`);
    assert.equal(existsSync(wt), true, 'worktree with untracked files must be preserved');
    assert.match(output(res), /dirty|unlanded|ahead/i);
    console.log('  [PASS] untracked worktree preserved');
  });

  // Live worker PID.
  withSandbox(engine, (sb) => {
    const wt = addWorktree(sb, 'live-pid', { baseSha: sb.baseSha, pid: process.pid });
    const res = prune(engine, sb);
    assert.equal(res.code, 0, `live PID skip must not fail the command: ${output(res)}`);
    assert.equal(existsSync(wt), true, 'worktree with a live worker PID must be preserved');
    assert.match(output(res), /PID/i);
    console.log('  [PASS] live PID worktree preserved');
  });

  // --dry-run reports the safe candidate but removes nothing; a real run then cleans it.
  withSandbox(engine, (sb) => {
    const wt = addWorktree(sb, 'safe', { baseSha: sb.baseSha });
    const dry = prune(engine, sb, ['--dry-run']);
    assert.equal(dry.code, 0, `dry-run failed: ${output(dry)}`);
    assert.equal(existsSync(wt), true, '--dry-run must not remove a worktree');
    assert.match(output(dry), /Would prune/i);

    const real = prune(engine, sb);
    assert.equal(real.code, 0, `safe prune failed: ${output(real)}`);
    assert.equal(existsSync(wt), false, 'safe clean worktree should be pruned');
    assert.match(output(real), /Pruning/i);
    console.log('  [PASS] --dry-run previewed and real run cleaned a safe worktree');
  });

  // Worktree path matching must use resolve(), not raw string equality.
  withSandbox(engine, (sb) => {
    const name = 'non-normalized';
    const wt = addWorktree(sb, name, { baseSha: sb.baseSha });
    sb.data.workers[name].worktreePath = `${sb.swarmDir}/worktrees/./${name}`;
    saveSwarm(sb);
    const res = prune(engine, sb);
    assert.equal(res.code, 0, `resolve()-matched worktree should prune: ${output(res)}`);
    assert.equal(existsSync(wt), false, 'resolve()-matched safe worktree should be removed');
    console.log('  [PASS] worktree path matching uses resolve()');
  });

  // Existing age/--stale gate stays intact: a recent non-killed worker is skipped unless --stale.
  withSandbox(engine, (sb) => {
    const wt = addWorktree(sb, 'recent', { baseSha: sb.baseSha, state: 'waiting' });
    const withoutStale = prune(engine, sb);
    assert.equal(withoutStale.code, 0, `recent worker skip failed: ${output(withoutStale)}`);
    assert.equal(existsSync(wt), true, 'recent non-killed worker must be preserved without --stale');
    assert.doesNotMatch(output(withoutStale), /Pruning/i);

    const withStale = prune(engine, sb, ['--stale', '--max-age-hours', '0']);
    assert.equal(withStale.code, 0, `stale prune failed: ${output(withStale)}`);
    assert.equal(existsSync(wt), false, 'stale non-killed worker should be pruned with --stale');
    console.log('  [PASS] age gate preserved (recent skipped, --stale cleans)');
  });
}

for (const engine of ENGINES) testEngine(engine);
console.log('\nAll prune safety checks passed.');
