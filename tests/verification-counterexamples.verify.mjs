import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { evaluateGoal, validateContract } from '../plugins/codex-worker/lib/verification.mjs';
import { assessment, publicVerification, sanitizePublic, verify } from '../plugins/codex-worker/lib/swarm-verification.mjs';

const failures = [];
function test(name, fn) { try { fn(); } catch (e) { failures.push(name); console.error(`${name}: ${e.message}`); } }
const contract = { version: 1, goalId: 'g', checks: [{ id: 'required', required: true, kind: 'local', checkerId: 'checker' }] };
const subject = { mode: 'inherit', digest: 'digest', confirmed: true };
const base = { goalId: 'g', checkId: 'required', contractDigest: validateContract(contract).contractDigest, subjectDigest: 'digest', source: 'checker', checkerId: 'checker' };
test('prototype registry must not authorize', () => { const c = { ...contract, checks: [{ ...contract.checks[0], checkerId: 'toString' }] }; assert.notEqual(evaluateGoal({ contract: c, subject, evidence: [{ ...base, contractDigest: validateContract(c).contractDigest, checkerId: 'toString', status: 'pass' }], trustedCheckers: {} }).state, 'VERIFIED'); });
test('manual requires authorization', () => { const c = { version: 1, goalId: 'g', checks: [{ id: 'm', required: true, kind: 'manual' }] }; assert.notEqual(evaluateGoal({ contract: c, subject, evidence: [{ goalId: 'g', checkId: 'm', contractDigest: validateContract(c).contractDigest, subjectDigest: 'digest', source: 'human', verifier: 'any', status: 'pass' }] }).state, 'VERIFIED'); });
test('optional conflict is warning', () => { const c = { ...contract, checks: [...contract.checks, { id: 'optional', required: false, kind: 'local', checkerId: 'checker' }] }; const d = validateContract(c).contractDigest; const r = evaluateGoal({ contract: c, subject, evidence: [{ ...base, contractDigest: d, status: 'pass' }, ...['pass', 'fail'].map(status => ({ ...base, contractDigest: d, checkId: 'optional', status }))] }); assert.equal(r.state, 'VERIFIED'); assert.ok(r.warnings.length); });
test('active pass and unavailable conflict', () => assert.equal(evaluateGoal({ contract, subject, evidence: [{ ...base, id: 'a', status: 'pass' }, { ...base, id: 'b', status: 'unavailable' }] }).state, 'BLOCKED'));
test('supersedes chain keeps unavailable superseded', () => assert.equal(evaluateGoal({ contract, subject, evidence: [{ ...base, id: 'a', status: 'unavailable' }, { ...base, id: 'b', status: 'pass', supersedes: 'a' }, { ...base, id: 'c', status: 'pass', supersedes: 'b' }] }).state, 'VERIFIED'));
test('transitively superseded cycle stays superseded', () => assert.equal(evaluateGoal({ contract, subject, evidence: [{ ...base, id: 'a', status: 'pass', supersedes: 'b' }, { ...base, id: 'b', status: 'pass', supersedes: 'a' }, { ...base, id: 'c', status: 'pass', supersedes: 'a' }, { ...base, id: 'd', status: 'pass', supersedes: 'c' }] }).state, 'VERIFIED'));
test('invalid regex rejected early', () => assert.equal(validateContract({ ...contract, checks: [{ ...contract.checks[0], runner: { type: 'node_script', entry: 'check.js', expectStderrMatch: '[' } }] }).valid, false));
test('missing workspace remains partial', () => assert.equal(publicVerification({ cwd: '/nonexistent-verification-workspace', verification: { contract, evidence: [] } }).state, 'PARTIAL'));
test('malformed checks do not throw', () => assert.equal(publicVerification({ verification: { contract: { ...contract, checks: {} } } }).state, 'BLOCKED'));
test('paths after punctuation are redacted', () => assert.equal(sanitizePublic('ref:/Users/a/b path=/tmp/x C:\\foo\\bar 2/3'), 'ref:[path] path=[path] [path] 2/3'));
test('missing required input stays partial', () => {
  const root = mkdtempSync(join(tmpdir(), 'verify-case-'));
  try { const c = { ...contract, inputs: ['pending'] }; const a = publicVerification({ cwd: root, verification: { contract: c, evidence: [] } }); assert.equal(a.state, 'PARTIAL'); assert.equal(a.requiredTotal, 1); } finally { rmSync(root, { recursive: true, force: true }); }
});
test('deleted checker reports unavailable', () => {
  const root = mkdtempSync(join(tmpdir(), 'verify-case-'));
  try { const script = join(root, 'check.mjs'); writeFileSync(script, ''); const c = { ...contract, checks: [{ ...contract.checks[0], runner: { type: 'node_script', entry: 'check.mjs', entrySha256: createHash('sha256').update('').digest('hex') } }] }; const data = { cwd: root, verification: { contract: c, evidence: [] } }; const a = assessment(data); data.verification.evidence.push({ ...base, contractDigest: a.contractDigest, subjectDigest: a.subjectDigest, status: 'pass' }); assert.equal(assessment(data).state, 'VERIFIED'); rmSync(script); const result = assessment(data); assert.equal(result.state, 'PARTIAL'); assert.equal(result.gaps[0].reason, 'checker_unavailable'); } finally { rmSync(root, { recursive: true, force: true }); }
});
test('missing optional input produces warning without blocking', () => {
  const root = mkdtempSync(join(tmpdir(), 'verify-case-'));
  try { const c = { ...contract, checks: [...contract.checks, { id: 'opt', required: false, kind: 'local', checkerId: 'optional', inputs: ['pending'] }] }; const data = { cwd: root, verification: { contract: c, evidence: [] } }; const a = assessment(data); data.verification.evidence = [{ ...base, contractDigest: a.contractDigest, subjectDigest: a.subjectDigest, status: 'pass' }, { ...base, checkId: 'opt', checkerId: 'optional', contractDigest: a.contractDigest, subjectDigest: a.subjectDigest, status: 'pass' }]; const result = assessment(data); assert.equal(result.state, 'VERIFIED'); assert.ok(result.warnings.some(w => w.checkId === 'opt')); } finally { rmSync(root, { recursive: true, force: true }); }
});
test('another check cannot supersede idempotent evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'verify-case-'));
  try { const script = join(root, 'check.mjs'); writeFileSync(script, ''); const c = { ...contract, checks: [{ ...contract.checks[0], runner: { type: 'node_script', entry: 'check.mjs', entrySha256: createHash('sha256').update('').digest('hex') } }, { id: 'other', required: false, kind: 'local', checkerId: 'other' }] }; const data = { cwd: root, workers: {}, verification: { contract: c, evidence: [], revision: 0 } }; const a = assessment(data); data.verification.evidence = [{ ...base, id: 'first', contractDigest: a.contractDigest, subjectDigest: a.subjectDigest, subjectMode: 'inherit', status: 'pass' }, { ...base, id: 'other', checkId: 'other', checkerId: 'other', contractDigest: a.contractDigest, subjectDigest: a.subjectDigest, status: 'pass', supersedes: 'first' }]; const file = join(root, 'swarm.json'); writeFileSync(file, JSON.stringify(data)); verify({ file }, { check: 'required' }, (path, value) => writeFileSync(path, JSON.stringify(value))); assert.equal(JSON.parse(readFileSync(file)).verification.evidence.length, 2); } finally { rmSync(root, { recursive: true, force: true }); }
});
for (const engine of ['codex', 'dsh']) test(`${engine} CLI handles untracked Unicode and transitive supersedes`, () => {
  const temp = mkdtempSync(join(tmpdir(), 'verify-git-case-'));
  try {
    const root = join(temp, 'repo'), home = join(temp, 'home');
    mkdirSync(root); mkdirSync(home);
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '-q');
    const checker = join(root, 'check.mjs'); writeFileSync(checker, 'process.exit(0);\n');
    git('add', 'check.mjs'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    writeFileSync(join(root, '中文样本.txt'), 'first');
    writeFileSync(join(root, 'file with spaces.txt'), 'space');
    const c = { version: 1, goalId: 'git-case', inputs: [], checks: [{ id: 'check', required: true, kind: 'local', checkerId: 'checker', runner: { type: 'node_script', entry: 'check.mjs', entrySha256: createHash('sha256').update(readFileSync(checker)).digest('hex') } }] };
    const contractFile = join(temp, 'contract.json'); writeFileSync(contractFile, JSON.stringify(c));
    const bin = fileURLToPath(new URL(`../plugins/${engine}-worker/bin/${engine}-dispatch.mjs`, import.meta.url));
    const env = { ...process.env, HOME: home, CODEX_HOME: home, DSH_HOME: home, CODEX_SWARM_ROOT: join(home, 'swarms'), DSH_SWARM_ROOT: join(home, 'swarms'), ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_PROJECT_ID: '', ANTIGRAVITY_SOURCE_METADATA: '{}' };
    const run = (...args) => spawnSync(process.execPath, [bin, 'swarm', ...args], { cwd: root, env, encoding: 'utf8', timeout: 10000 });
    let result = run('init', '--cwd', root, '--swarm', 'test', '--contract', contractFile); assert.equal(result.status, 0, result.stderr);
    result = run('verify', '--swarm', 'test', '--check', 'check'); assert.equal(result.status, 0, result.stderr);
    const stateFile = join(home, 'swarms', 'test', 'swarm.json');
    const data = JSON.parse(readFileSync(stateFile, 'utf8'));
    const record = data.verification.evidence[0];
    data.verification.evidence = [
      { ...record, id: 'a', supersedes: 'b' }, { ...record, id: 'b', supersedes: 'a' },
      { ...record, id: 'c', supersedes: 'a' }, { ...record, id: 'd', supersedes: 'c' }
    ];
    writeFileSync(stateFile, JSON.stringify(data));
    assert.match(run('status', '--swarm', 'test').stdout, /State: VERIFIED \(1\/1\)/);
    writeFileSync(join(root, '中文样本.txt'), 'changed');
    assert.match(run('status', '--swarm', 'test').stdout, /State: PARTIAL \(0\/1\)/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
if (failures.length) { console.error(`${failures.length} counterexamples failed`); process.exitCode = 1; } else console.log('counterexamples passed');
