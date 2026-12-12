import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const scripts = ['codex', 'dsh'].map(engine => ({ engine, script: join(root, 'plugins', `${engine}-worker`, 'bin', `${engine}-dispatch.mjs`) }));
const rawSeed = process.env.SEED ?? '1796786501';
assert.match(rawSeed, /^-?\d+$/, 'SEED must be an integer');
let state = Number(BigInt(rawSeed) & 0xffffffffn) || 0x9e3779b9;
console.log(`SEED=${rawSeed}`);
function random(n) { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) % n; }
const actions = 'init add run wake post status verify land kill prune'.split(' ');
const commonSwarm = '--cwd --swarm --conversation --title --goal --name --author --message -m --concurrency -c --timeout --max-chars --board --expected-patch-sha256 --max-age-hours --contract --check --worker --supersedes --verifier --decision'.split(' ');
const values = {
  codex: { single: '--model --profile --reasoning-effort --effort --sandbox --cwd --conversation --session-id --timeout --max-chars'.split(' '), swarm: [...commonSwarm, '--model', '--reasoning-effort', '--effort'] },
  dsh: { single: '--cwd --mode --permission-mode --tier --model-tier --effort --reasoning-effort --session-id --conversation --timeout --max-chars --patch --add-dir'.split(' '), swarm: commonSwarm },
};
const cases = [];
function add(s, property, args, kind, extra = {}) { cases.push({ ...s, property, args, kind, ...extra }); }
function insert(parts, value, slot) { const copy = parts.map(x => [...x]); copy.splice(slot, 0, [value]); return copy.flat(); }
for (const s of scripts) {
  for (const help of ['--help', '-h']) {
    add(s, 'P1', [help], 'help');
    add(s, 'P1', ['swarm', help], 'help');
    for (const command of ['single', ...actions.map(a => `swarm ${a}`)]) {
      const base = command.split(' ');
      const opts = command === 'single' ? [['--cwd', '.'], ['--timeout', '10']] : [['--cwd', '.'], ['--name', 'sample']];
      for (let slot = 0; slot <= 2; slot++) add(s, 'P1', [...base, ...insert(opts, help, slot)], 'help');
    }
  }
  for (const command of ['single', ...actions.map(a => `swarm ${a}`)]) {
    for (let form = 0; form < 3; form++) {
      const unknown = form === 2 ? `-${'abdefgijklnopqrstuvwxyz'[random(23)]}` : `--unknown-${state >>> 0}${form === 1 ? '=value' : ''}`;
      const opts = [['--cwd', '.'], ['--timeout', '10']];
      add(s, 'P2', [...command.split(' '), ...insert(opts, unknown, random(3))], 'unknown');
    }
  }
  // Force the historical short-option counterexample in both implementations.
  add(s, 'P2', ['swarm', 'run', '-x'], 'unknown');
  for (const mode of ['single', 'swarm']) for (const option of values[s.engine][mode]) {
    add(s, 'P3', mode === 'single' ? ['single', option] : ['swarm', 'run', option], 'missing');
  }
  for (const option of ['--contract', '--check', '--worker', '--supersedes', '--verifier', '--decision']) add(s, 'P3', ['swarm', 'run', option, '--cwd', '.'], 'missing');
  add(s, 'P4', [], 'unknown-command');
  add(s, 'P4', ['swarm'], 'unknown-command');
  add(s, 'P5', ['swarm', 'prune', '--max-age-hours', '-1'], 'dash-value');
  for (let i = 0; i < 8; i++) {
    const word = `unknown${state >>> 0}${random(100000)}`;
    add(s, 'P4', [word, ...(i % 2 ? ['--helpful'] : [])], 'unknown-command');
    add(s, 'P4', ['swarm', word, ...(i % 2 ? ['--force'] : [])], 'unknown-command');
  }
  // JSON null is syntactically valid but semantically invalid, so parsing can be
  // proven without launching a worker or creating a swarm. add needs a fixture.
  for (const action of ['run', 'add']) for (const [input, kind] of [['null', 'valid-json'], ['{bad', 'bad-json']]) {
    add(s, 'P5', ['swarm', action, ...(action === 'add' ? ['--swarm', 'fixture'] : [])], kind, { input, fixture: action === 'add' });
  }
}

function tree(dir) {
  if (!existsSync(dir)) return null;
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(e => {
    const p = join(dir, e.name);
    return e.isDirectory() ? [e.name, tree(p)] : [e.name, readFileSync(p, 'utf8')];
  });
}
async function run(test) {
  const temp = mkdtempSync(join(tmpdir(), 'cli-property-'));
  try {
    const codexHome = join(temp, 'codex'); const dshHome = join(temp, 'dsh');
    mkdirSync(codexHome); mkdirSync(dshHome);
    if (test.fixture) {
      const dir = join(test.engine === 'codex' ? codexHome : dshHome, 'swarms', 'fixture');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'swarm.json'), JSON.stringify({ swarmId: 'fixture', cwd: temp, workers: {} }));
    }
    const before = [tree(codexHome), tree(dshHome)];
    const env = { ...process.env, HOME: temp, CODEX_HOME: codexHome, DSH_HOME: dshHome,
      CODEX_SWARM_ROOT: join(codexHome, 'swarms'), DSH_SWARM_ROOT: join(dshHome, 'swarms'),
      CODEX_STATE_FILE: join(codexHome, 'codex-worker-state.json'), DSH_STATE_FILE: join(dshHome, 'dsh-worker-state.json'),
      ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_PROJECT_ID: '', ANTIGRAVITY_SOURCE_METADATA: '{}'  };
    const result = await new Promise((done, reject) => {
      const child = spawn(process.execPath, [test.script, ...test.args], { stdio: ['pipe', 'pipe', 'pipe'], env });
      let stdout = '', stderr = '', timedOut = false;
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      child.stdout.on('data', x => { stdout += x; }); child.stderr.on('data', x => { stderr += x; });
      child.stdin.on('error', () => {});
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 3000);
      child.on('error', e => { clearTimeout(timer); reject(e); });
      child.on('close', (code, signal) => { clearTimeout(timer); done({ code, signal, stdout, stderr, timedOut }); });
      if (test.input !== undefined) child.stdin.end(test.input);
      // All other cases deliberately leave stdin open until the child exits.
    });
    assert.equal(result.timedOut, false, 'timed out with stdin open');
    // Existing add may create an empty conversation index; it must not alter
    // the fixture, create another swarm, or write worker state.
    if (test.fixture) {
      const home = test.engine === 'codex' ? codexHome : dshHome;
      const index = join(home, 'swarms', 'by-conversation');
      if (existsSync(index) && readdirSync(index).length === 0) rmSync(index, { recursive: true });
    }
    assert.deepEqual([tree(codexHome), tree(dshHome)], before, 'state side effect');
    if (test.kind === 'help') { assert.equal(result.code, 0, 'help exit code'); assert.match(result.stdout, /Usage:/, 'help stdout'); }
    else {
      assert.notEqual(result.code, 0, 'expected nonzero exit');
      assert.ok(result.stderr.trim(), 'expected stderr');
      if (test.kind === 'unknown') assert.match(result.stderr, /unknown option/i, 'unknown option diagnostic');
      if (test.kind === 'dash-value') assert.match(result.stderr, /max-age-hours/i, 'dash-prefixed value must reach option parser');
      if (test.kind === 'bad-json') assert.match(result.stderr, /json|unexpected|expected property/i, 'JSON parse diagnostic');
      if (test.kind === 'valid-json') assert.match(result.stderr, /each swarm spec must be a json object/i, 'valid JSON must reach spec validation');
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

let next = 0; const failures = [];
async function worker() {
  while (next < cases.length) {
    const index = next++; const test = cases[index];
    try { await run(test); }
    catch (error) { failures.push({ index, test, message: error.message }); }
  }
}
const started = Date.now();
await Promise.all(Array.from({ length: 16 }, worker));
failures.sort((a, b) => a.index - b.index);
for (const { index, test, message } of failures) console.error(`FAIL ${index + 1} ${test.property} ${test.engine} ${JSON.stringify(test.args)}: ${message.split('\n')[0]}`);
console.log(`${cases.length - failures.length}/${cases.length} passed in ${((Date.now() - started) / 1000).toFixed(2)}s`);
if (failures.length) process.exitCode = 1;
