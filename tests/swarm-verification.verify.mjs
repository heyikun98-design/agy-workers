import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, copyFileSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const failures = [];
for (const engine of ['codex', 'dsh']) {
  const temp = mkdtempSync(join(tmpdir(), 'swarm-verify-'));
  try {
    const home = join(temp, 'home'); mkdirSync(home);
    const checker = join(temp, 'checker.mjs');
    writeFileSync(checker, "import { appendFileSync } from 'node:fs'; appendFileSync(process.env.CHECK_LOG, 'run\\n');\n");
    writeFileSync(join(temp, 'input.txt'), 'first');
    const digest = createHash('sha256').update(readFileSync(checker)).digest('hex');
    const contract = { version: 1, goalId: 'cli-test', inputs: ['input.txt'], checks: [
      { id: 'test', required: true, kind: 'local', checkerId: 'test', runner: { type: 'node_script', entry: 'checker.mjs', entrySha256: digest, args: [], expectExitCode: 0 } },
      { id: 'review', required: true, kind: 'manual', verifier: 'alice' }
    ] };
    const contractPath = join(temp, 'contract.json'); writeFileSync(contractPath, JSON.stringify(contract));
    const script = join(root, 'plugins', `${engine}-worker`, 'bin', `${engine}-dispatch.mjs`);
    const env = { ...process.env, HOME: home, CODEX_HOME: home, DSH_HOME: home, CODEX_SWARM_ROOT: join(home, 'swarms'), DSH_SWARM_ROOT: join(home, 'swarms'), CHECK_LOG: join(temp, 'checks.log'), ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_PROJECT_ID: '', ANTIGRAVITY_SOURCE_METADATA: '{}' };
    const run = (...args) => spawnSync(process.execPath, [script, 'swarm', ...args], { cwd: temp, env, encoding: 'utf8', input: '', timeout: 10000 });
    let result = run('init', '--cwd', temp, '--swarm', 'missing', '--contract', join(temp, 'does-not-exist'));
    assert.notEqual(result.status, 0); assert.equal(existsSync(join(home, 'swarms')), false);
    writeFileSync(join(temp, 'invalid.json'), '{');
    result = run('init', '--cwd', temp, '--swarm', 'invalid', '--contract', join(temp, 'invalid.json'));
    assert.notEqual(result.status, 0); assert.equal(existsSync(join(home, 'swarms')), false);
    result = run('init', '--cwd', temp, '--swarm', 'test', '--contract', contractPath);
    assert.equal(result.status, 0, `${engine} init: ${result.stderr}`);
    const state = join(home, 'swarms', 'test', 'swarm.json');
    const before = readFileSync(state, 'utf8');
    result = run('status', '--swarm', 'test');
    assert.match(result.stdout, /State: PARTIAL \(0\/2\)/);
    assert.equal(readFileSync(state, 'utf8'), before, 'status must not write state');
    result = run('verify', '--swarm', 'test', '--check', 'test');
    assert.equal(result.status, 0, result.stderr);
    result = run('status', '--swarm', 'test'); assert.match(result.stdout, /State: AWAITING_HUMAN \(1\/2\)/);
    result = run('verify', '--swarm', 'test', '--check', 'review'); assert.equal(result.status, 4); assert.match(result.stderr, /ERR_PERMISSION_DENIED/);
    result = run('verify', '--swarm', 'test', '--check', 'review', '--approve-manual', '--verifier', 'alice'); assert.equal(result.status, 0, result.stderr);
    result = run('status', '--swarm', 'test'); assert.match(result.stdout, /State: VERIFIED \(2\/2\)/);
    writeFileSync(join(temp, 'input.txt'), 'changed');
    result = run('status', '--swarm', 'test'); assert.match(result.stdout, /State: PARTIAL/);
    assert.equal(readFileSync(join(temp, 'checks.log'), 'utf8'), 'run\n');
    result = run('verify', '--swarm', 'test', '--check', 'missing');
    assert.equal(result.status, 2); assert.match(result.stderr, /ERR_UNKNOWN_CHECK/);
    result = run('verify', '--swarm', 'test', '--check', 'review', '--approve-manual', '--verifier', '   ');
    assert.equal(result.status, 4); assert.match(result.stderr, /ERR_PERMISSION_DENIED/);
    result = run('verify', '--swarm', 'test', '--check', 'review', '--approve-manual', '--verifier', 'mallory');
    assert.equal(result.status, 4); assert.match(result.stderr, /ERR_PERMISSION_DENIED/);
    // Running an unchanged check twice may rerun the checker, but not append redundant evidence.
    result = run('verify', '--swarm', 'test', '--check', 'test'); assert.equal(result.status, 0, result.stderr);
    const count = JSON.parse(readFileSync(state, 'utf8')).verification.evidence.length;
    result = run('verify', '--swarm', 'test', '--check', 'test'); assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(state, 'utf8')).verification.evidence.length, count);
    writeFileSync(checker, 'process.exit(0)');
    result = run('verify', '--swarm', 'test', '--check', 'test'); assert.equal(result.status, 4); assert.match(result.stderr, /ERR_PERMISSION_DENIED/);

    const outside = { ...contract, inputs: ['../escape'] };
    writeFileSync(contractPath, JSON.stringify(outside));
    result = run('init', '--cwd', temp, '--swarm', 'outside', '--contract', contractPath); assert.equal(result.status, 3); assert.match(result.stderr, /ERR_PATH_OUT_OF_BOUNDS/);
    assert.equal(existsSync(join(home, 'swarms', 'outside')), false);
    symlinkSync(home, join(temp, 'escape-link'));
    writeFileSync(contractPath, JSON.stringify({ ...contract, inputs: ['escape-link'] }));
    result = run('init', '--cwd', repoForEscape(), '--swarm', 'symlink', '--contract', contractPath);
    // home is inside temp; use a narrower workspace to make the link escape.
    function repoForEscape() { const d = join(temp, 'narrow'); if (!existsSync(d)) mkdirSync(d); symlinkSync(home, join(d, 'escape-link')); return d; }
    assert.equal(result.status, 3); assert.match(result.stderr, /ERR_PATH_OUT_OF_BOUNDS/);
    assert.equal(existsSync(join(home, 'swarms', 'symlink')), false);

    // A real failing runner records a trusted failure with a distinct exit status.
    writeFileSync(checker, 'process.exit(7)');
    const failContract = { ...contract, checks: [{ ...contract.checks[0], runner: { ...contract.checks[0].runner, entrySha256: createHash('sha256').update(readFileSync(checker)).digest('hex') } }] };
    writeFileSync(contractPath, JSON.stringify(failContract));
    result = run('init', '--cwd', temp, '--swarm', 'fail', '--contract', contractPath); assert.equal(result.status, 0, result.stderr);
    result = run('verify', '--swarm', 'fail', '--check', 'test'); assert.equal(result.status, 1); assert.match(result.stderr, /ERR_CHECK_FAILED/);
    assert.match(run('status', '--swarm', 'fail').stdout, /State: FAILED/);

    // Offline story: three worker reports do not establish checker evidence.
    copyFileSync(join(root, 'examples/verification/fixtures/recording.jsonl'), join(temp, 'recording.jsonl'));
    copyFileSync(join(root, 'examples/verification/fixtures/baseline.json'), join(temp, 'baseline.json'));
    copyFileSync(join(root, 'examples/verification/checkers.mjs'), join(temp, 'recording-checkers.mjs'));
    const wrapper = join(temp, 'recording-runner.mjs');
    writeFileSync(wrapper, `import { appendFileSync } from 'node:fs';
import { runCheck } from './recording-checkers.mjs';
const [check,sample,baseline]=process.argv.slice(2); appendFileSync(process.env.RECORDING_CALLS, check+'\\n'); if(runCheck({check,sample,baseline}).status!=='pass') process.exitCode=1;
`);
    const runnerHash = createHash('sha256').update(readFileSync(wrapper)).digest('hex');
    const story = { version: 1, goalId: 'story', inputs: [{ role: 'sample', path: 'recording.jsonl' }, { role: 'baseline', path: 'baseline.json' }], checks: ['schema', 'continuity', 'replay'].map(id => ({ id, required: true, kind: 'local', checkerId: id, runner: { type: 'node_script', entry: 'recording-runner.mjs', entrySha256: runnerHash, args: [id, '{{input:sample}}', '{{input:baseline}}'] } })) };
    writeFileSync(contractPath, JSON.stringify(story));
    result = run('init', '--cwd', temp, '--swarm', 'story', '--contract', contractPath); assert.equal(result.status, 0, result.stderr);
    const fake = join(temp, 'fake-worker');
    writeFileSync(fake, `#!/usr/bin/env node
require('node:fs').appendFileSync(process.env.MODEL_LOG, 'call\\n');
const text = 'status: PASS\\nscope_compliance: PASS\\nchanged_files: []\\nchecks_passed: [schema, continuity, replay]\\nchecks_failed: []\\nchecks_not_run: [optional-ui]\\nblockers: []';
console.log(JSON.stringify(process.env.ENGINE === 'codex' ? {type:'thread.started',thread_id:'test'} : {type:'session',sessionId:'test'}));
console.log(JSON.stringify(process.env.ENGINE === 'codex' ? {type:'item.completed',item:{type:'agent_message',text}} : {type:'final',text}));
`); chmodSync(fake, 0o755);
    const storyEnv = { ...env, CODEX_BIN: fake, DSH_BIN: fake, CODEX_SANDBOX_EXEC_BIN: '/usr/bin/true', ENGINE: engine, MODEL_LOG: join(temp, 'model.log'), RECORDING_CALLS: join(temp, 'recording.log') };
    const storyRun = (...args) => spawnSync(process.execPath, [script, 'swarm', ...args], { cwd: temp, env: storyEnv, encoding: 'utf8', input: '', timeout: 20000 });
    const workers = [{ name: 'one', brief: 'one' }, { name: 'two', brief: 'two' }, { name: 'three', brief: 'three' }];
    result = spawnSync(process.execPath, [script, 'swarm', 'add', '--swarm', 'story'], { cwd: temp, env: storyEnv, encoding: 'utf8', input: JSON.stringify(workers), timeout: 20000 });
    assert.equal(result.status, 0, result.stderr);
    const modelCalls = readFileSync(join(temp, 'model.log'), 'utf8');
    assert.equal(modelCalls, 'call\ncall\ncall\n');
    assert.match(storyRun('status', '--swarm', 'story').stdout, /State: PARTIAL \(0\/3\)/);
    assert.equal(readFileSync(join(temp, 'model.log'), 'utf8'), modelCalls);
    for (const id of ['schema', 'continuity']) { result = storyRun('verify', '--swarm', 'story', '--check', id); assert.equal(result.status, 0, result.stderr); }
    assert.match(storyRun('status', '--swarm', 'story').stdout, /State: PARTIAL \(2\/3\)/);
    result = storyRun('verify', '--swarm', 'story', '--check', 'replay'); assert.equal(result.status, 0, result.stderr);
    const storyState = join(home, 'swarms', 'story', 'swarm.json'); const storyBefore = readFileSync(storyState, 'utf8');
    assert.deepEqual(JSON.parse(storyBefore).verification.summary, { state: 'VERIFIED', verifiedCount: 3, requiredTotal: 3 });
    for (let i = 0; i < 2; i++) assert.match(storyRun('status', '--swarm', 'story').stdout, /State: VERIFIED \(3\/3\)/);
    assert.equal(readFileSync(storyState, 'utf8'), storyBefore);
    assert.equal(readFileSync(join(temp, 'recording.log'), 'utf8'), 'schema\ncontinuity\nreplay\n');
    const sample = join(temp, 'recording.jsonl'); const frames = readFileSync(sample, 'utf8').trim().split('\n'); const frame = JSON.parse(frames[0]); frame.payloadBase64 = Buffer.from('bad').toString('base64'); frames[0] = JSON.stringify(frame); writeFileSync(sample, frames.join('\n') + '\n');
    assert.match(storyRun('status', '--swarm', 'story').stdout, /State: PARTIAL/);
    result = storyRun('verify', '--swarm', 'story', '--check', 'replay'); assert.equal(result.status, 1); assert.match(result.stderr, /ERR_CHECK_FAILED/);
    assert.match(storyRun('status', '--swarm', 'story').stdout, /State: FAILED/);

    // A code task can register a fixed argument-validation counterexample checker.
    const argumentChecker = join(temp, 'argument-checker.mjs');
    writeFileSync(argumentChecker, "import assert from 'node:assert/strict'; import { parseArgs } from 'node:util'; assert.throws(() => parseArgs({ args: ['--invalid-option'], options: { valid: { type: 'boolean' } }, strict: true }));");
    const argumentContract = { version: 1, goalId: 'arguments', inputs: [], checks: [{ id: 'args', kind: 'local', required: true, runner: { type: 'node_script', entry: 'argument-checker.mjs', entrySha256: createHash('sha256').update(readFileSync(argumentChecker)).digest('hex') } }] };
    writeFileSync(contractPath, JSON.stringify(argumentContract));
    result = storyRun('init', '--cwd', temp, '--swarm', 'arguments', '--contract', contractPath); assert.equal(result.status, 0, result.stderr);
    result = spawnSync(process.execPath, [script, 'swarm', 'add', '--swarm', 'arguments'], { cwd: temp, env: storyEnv, encoding: 'utf8', input: JSON.stringify([{ name: 'code-worker', brief: 'argument validation' }]), timeout: 20000 }); assert.equal(result.status, 0, result.stderr);
    result = storyRun('verify', '--swarm', 'arguments', '--check', 'args'); assert.equal(result.status, 0, result.stderr);
    assert.match(storyRun('status', '--swarm', 'arguments').stdout, /State: VERIFIED \(1\/1\)/);
    writeFileSync(argumentChecker, 'process.exit(0)');
    result = storyRun('verify', '--swarm', 'arguments', '--check', 'args'); assert.equal(result.status, 4); assert.match(result.stderr, /ERR_PERMISSION_DENIED/);

    // Share evidence belongs to the worktree, and is not inherited by the main workspace.
    const repo = join(temp, 'repo'); mkdirSync(repo);
    const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }, input: '' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    git('init', '-q'); writeFileSync(join(repo, 'payload'), 'base');
    writeFileSync(join(repo, 'check.mjs'), 'process.exit(0)'); git('add', '.');
    const tree = git('write-tree'); const commit = git('commit-tree', tree, '-m', 'fixture'); git('update-ref', 'HEAD', commit);
    const shareContract = { version: 1, goalId: 'share', inputs: ['payload'], checks: [{ id: 'test', kind: 'local', required: true, runner: { type: 'node_script', entry: 'check.mjs', entrySha256: createHash('sha256').update(readFileSync(join(repo, 'check.mjs'))).digest('hex') } }] };
    writeFileSync(contractPath, JSON.stringify(shareContract));
    result = run('init', '--cwd', repo, '--swarm', 'share', '--contract', contractPath); assert.equal(result.status, 0, result.stderr);
    const shareFake = join(temp, 'share-worker');
    writeFileSync(shareFake, `#!/usr/bin/env node
require('node:fs').writeFileSync('payload','changed');
const text='status: PASS\\nscope_compliance: PASS\\nchanged_files: [payload]\\nchecks_passed: []\\nchecks_failed: []\\nblockers: []';
console.log(JSON.stringify(process.env.ENGINE === 'codex' ? {type:'thread.started',thread_id:'test'} : {type:'session',sessionId:'test'}));
console.log(JSON.stringify(process.env.ENGINE === 'codex' ? {type:'item.completed',item:{type:'agent_message',text}} : {type:'final',text}));
`); chmodSync(shareFake, 0o755);
    const shareEnv = { ...storyEnv, CODEX_BIN: shareFake, DSH_BIN: shareFake };
    const shareRun = (...args) => spawnSync(process.execPath, [script, 'swarm', ...args], { cwd: repo, env: shareEnv, encoding: 'utf8', input: '', timeout: 20000 });
    result = spawnSync(process.execPath, [script, 'swarm', 'add', '--swarm', 'share'], { cwd: repo, env: shareEnv, encoding: 'utf8', input: JSON.stringify([{ name: 'edit', workspace: 'share', brief: 'edit' }]), timeout: 20000 }); assert.equal(result.status, 0, result.stderr);
    result = shareRun('verify', '--swarm', 'share', '--worker', 'edit', '--check', 'test'); assert.equal(result.status, 0, result.stderr);
    assert.match(shareRun('status', '--swarm', 'share', '--worker', 'edit').stdout, /State: VERIFIED \(1\/1\)/);
    result = shareRun('land', '--swarm', 'share', '--name', 'edit', '--apply'); assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(repo, 'payload'), 'utf8'), 'changed');
    assert.match(shareRun('status', '--swarm', 'share').stdout, /State: PARTIAL/);
    result = shareRun('verify', '--swarm', 'share', '--check', 'test'); assert.equal(result.status, 0, result.stderr);
    assert.match(shareRun('status', '--swarm', 'share').stdout, /State: VERIFIED \(1\/1\)/);

    // Change a declared input while the checker runs outside the lock.
    writeFileSync(checker, "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.CHECK_STARTED, 'yes'); setTimeout(() => process.exit(0), 3000);");
    const slow = { ...failContract, checks: [{ ...failContract.checks[0], runner: { ...failContract.checks[0].runner, entrySha256: createHash('sha256').update(readFileSync(checker)).digest('hex') } }] };
    writeFileSync(contractPath, JSON.stringify(slow));
    result = run('init', '--cwd', temp, '--swarm', 'slow', '--contract', contractPath); assert.equal(result.status, 0, result.stderr);
    const marker = join(temp, 'started');
    const launch = () => {
      const child = spawn(process.execPath, [script, 'swarm', 'verify', '--swarm', 'slow', '--check', 'test'], { cwd: temp, env: { ...env, CHECK_STARTED: marker }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = ''; child.stderr.on('data', b => { stderr += b; }); child.stdout.resume();
      const done = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal, stderr })));
      return { child, done };
    };
    async function started() { for (let n = 0; n < 100 && !existsSync(marker); n++) await new Promise(r => setTimeout(r, 20)); assert.ok(existsSync(marker), 'checker started'); }
    let active = launch(); await started(); writeFileSync(join(temp, 'input.txt'), 'during check');
    const late = await active.done; assert.equal(late.code, 1); assert.match(late.stderr, /ERR_STALE_REVISION/);
    const slowState = join(home, 'swarms', 'slow', 'swarm.json');
    assert.equal(JSON.parse(readFileSync(slowState, 'utf8')).verification.evidence.length, 0);
    rmSync(marker); active = launch(); await started();
    const revisionBefore = JSON.parse(readFileSync(slowState, 'utf8')).verification.revision;
    result = spawnSync(process.execPath, [script, 'swarm', 'add', '--swarm', 'slow'], { cwd: temp, env: storyEnv, encoding: 'utf8', input: JSON.stringify([{ name: 'new-round', brief: 'check' }]), timeout: 20000 });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(JSON.parse(readFileSync(slowState, 'utf8')).verification.revision > revisionBefore);
    const oldRound = await active.done; assert.equal(oldRound.code, 1); assert.match(oldRound.stderr, /ERR_STALE_REVISION/);
    assert.equal(JSON.parse(readFileSync(slowState, 'utf8')).verification.evidence.length, 0);
    rmSync(marker); active = launch(); await started(); active.child.kill('SIGTERM'); await active.done;
    assert.equal(JSON.parse(readFileSync(slowState, 'utf8')).verification.evidence.length, 0);
  } catch (error) { failures.push(`${engine}: ${error.message}`); }
  finally { rmSync(temp, { recursive: true, force: true }); }
}
assert.deepEqual(failures, [], failures.join('\n'));
console.log('Swarm verification CLI checks passed for both engines.');
