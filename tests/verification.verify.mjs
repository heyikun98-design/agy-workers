import assert from 'node:assert/strict';
import * as codex from '../plugins/codex-worker/lib/verification.mjs';
import * as dsh from '../plugins/dsh-worker/lib/verification.mjs';

const contract = { version: 1, goalId: 'goal', checks: ['build', 'test', 'replay'].map(id => ({ id, required: true, kind: 'local', checkerId: 'ci', checkerVersion: '1', passCriteria: 'pass' })) };
const subject = { digest: 'content-a', mode: 'inherit', confirmed: true };
const digest = codex.computeContractDigest(contract);
const evidence = (id, extra = {}) => ({ id, goalId: 'goal', checkId: id, contractDigest: digest, subjectDigest: 'content-a', source: 'checker', checkerId: 'ci', checkerVersion: '1', status: 'pass', ...extra });
function evaluate(input) {
  const a = codex.evaluateGoal(input), b = dsh.evaluateGoal(input);
  assert.deepStrictEqual(a, b);
  return a;
}
const reported = contract.checks.map(c => evidence(c.id, { id: `receipt-${c.id}`, source: 'worker_receipt' }));
const base = { contract, subject, evidence: [...reported, evidence('build'), evidence('test')] };
let result = evaluate(base);
assert.equal(result.state, 'PARTIAL');
assert.equal(result.verifiedCount, 2);
assert.equal(result.requiredTotal, 3);
assert.ok(result.gaps.some(g => g.checkId === 'replay' && g.owner === 'coordinator'));

const complete = { ...base, evidence: [...base.evidence, evidence('replay')] };
assert.equal(evaluate(complete).state, 'VERIFIED');
assert.deepStrictEqual(evaluate({ ...complete, evidence: [...complete.evidence].reverse().concat(complete.evidence) }), evaluate(complete));
assert.deepStrictEqual(evaluate({ ...complete, budgetState: 'exhausted', stopReason: 'quota' }), evaluate(complete));
assert.equal(evaluate({ contract: null, conflicts: ['x'] }).state, 'UNASSESSED');
assert.equal(evaluate({ ...complete, conflicts: ['x'] }).state, 'BLOCKED');
assert.equal(evaluate({ ...complete, contract: { ...contract, checks: [] } }).state, 'BLOCKED');
assert.equal(evaluate({ ...complete, contract: { ...contract, checks: [contract.checks[0], contract.checks[0]] } }).state, 'BLOCKED');
const fail = evidence('replay', { id: 'fail', status: 'fail' });
assert.equal(evaluate({ ...base, evidence: [...base.evidence, fail] }).state, 'FAILED');
assert.equal(evaluate({ ...complete, evidence: [...complete.evidence, fail] }).state, 'BLOCKED');
assert.equal(evaluate({ ...complete, evidence: [...complete.evidence, { ...fail, supersedes: 'replay' }] }).state, 'FAILED');
assert.equal(evaluate({ ...complete, evidence: [...complete.evidence, fail, evidence('replay', { id: 'new', supersedes: ['fail', 'replay'] })] }).state, 'VERIFIED');
for (const source of ['worker_receipt', 'board', 'model', 'same_filename', 'unknown']) {
  assert.notEqual(evaluate({ ...complete, evidence: contract.checks.map(c => evidence(c.id, { source })) }).state, 'VERIFIED');
}
assert.equal(evaluate({ ...complete, subject: { ...subject, digest: 'changed' } }).state, 'PARTIAL');
assert.equal(evaluate({ ...complete, subject: { ...subject, headOnly: true } }).state, 'PARTIAL');
assert.equal(evaluate({ ...complete, subject: { ...subject, confirmed: false } }).state, 'PARTIAL');
assert.equal(evaluate({ ...complete, evidence: complete.evidence.map(e => ({ ...e, subjectMode: 'share' })) }).state, 'PARTIAL');
for (const field of ['passCriteria', 'checkerVersion']) {
  const changed = { ...contract, checks: contract.checks.map((c, i) => i ? c : { ...c, [field]: 'changed' }) };
  assert.notEqual(codex.computeContractDigest(changed), digest);
  assert.equal(evaluate({ ...complete, contract: changed }).state, 'PARTIAL');
}
const manual = { version: 1, goalId: 'm', checks: [{ id: 'machine', kind: 'local', required: true }, { id: 'review', kind: 'manual', required: true, verifier: 'alice' }, { id: 'optional', kind: 'local', required: false }] };
const md = codex.computeContractDigest(manual);
const me = (checkId, extra = {}) => ({ id: checkId, goalId: 'm', checkId, contractDigest: md, subjectDigest: 'content-a', status: 'pass', source: 'checker', ...extra });
const mb = { contract: manual, subject, evidence: [me('machine')] };
assert.equal(evaluate(mb).state, 'AWAITING_HUMAN');
assert.equal(evaluate({ ...mb, evidence: [...mb.evidence, me('review', { source: 'human', verifier: 'bob' })] }).state, 'AWAITING_HUMAN');
const confirmed = { ...mb, evidence: [...mb.evidence, me('review', { source: 'human', verifier: 'alice' })] };
assert.equal(evaluate(confirmed).state, 'VERIFIED');
assert.equal(evaluate({ ...confirmed, authorizedHumans: ['bob'] }).state, 'AWAITING_HUMAN');
assert.equal(evaluate({ ...confirmed, evidence: [...confirmed.evidence, me('optional', { status: 'fail' })] }).state, 'VERIFIED');
assert.ok(evaluate(confirmed).warnings.length);
assert.equal(evaluate({ ...mb, evidence: [] }).state, 'PARTIAL');
assert.equal(evaluate({ ...complete, trustedCheckers: [] }).state, 'PARTIAL');
assert.equal(codex.validateContract({ ...contract, checks: contract.checks.map(c => ({ ...c, required: false })) }).valid, false);
assert.deepStrictEqual(codex.validateContract(contract), dsh.validateContract(contract));
assert.equal(evaluate({ ...base, conflicts: ['x'], evidence: [...base.evidence, fail] }).state, 'BLOCKED');
assert.equal(evaluate({ ...base, evidence: [fail] }).state, 'FAILED');
const shareSubject = { mode: 'share', digest: 'patch' };
const shareEvidence = contract.checks.map(c => evidence(c.id, { subjectDigest: 'patch', subjectMode: 'share' }));
assert.equal(evaluate({ contract, subject: shareSubject, evidence: shareEvidence }).state, 'VERIFIED');
assert.equal(evaluate({ contract, subject: { ...shareSubject, integrated: true }, evidence: shareEvidence }).state, 'PARTIAL');
assert.equal(evaluate({ ...confirmed, evidence: [...confirmed.evidence, me('optional', { id: 'opt-pass' }), me('optional', { id: 'opt-fail', status: 'fail' })] }).state, 'VERIFIED');
assert.equal(evaluate({ ...confirmed, evidence: [me('machine'), me('review', { source: 'human', verifier: 'alice', contractDigest: 'old' })] }).state, 'PARTIAL');
assert.ok(evaluate({ ...complete, evidence: complete.evidence.map(e => ({ ...e, artifactRef: 'artifact://test' })) }).nextActions.some(a => a.includes('artifact://test')));
const pairSubject = { mode: 'share', baseSha: 'base', patchSha256: 'patch' };
const pairDigest = evaluate({ contract, subject: pairSubject }).subjectDigest;
assert.ok(pairDigest);
assert.equal(evaluate({ contract, subject: pairSubject, evidence: contract.checks.map(c => evidence(c.id, { subjectDigest: pairDigest, subjectMode: 'share' })) }).state, 'VERIFIED');
assert.equal(evaluate({ ...complete, evidence: complete.evidence.map(e => ({ ...e, checkerVersion: 'old' })) }).state, 'PARTIAL');
assert.notEqual(evaluate({ ...complete, evidence: complete.evidence.map(e => ({ ...e, status: 'fail', source: 'board' })) }).state, 'FAILED');
const edgeFailures = [];
function edge(name, fn) { try { fn(); } catch (error) { edgeFailures.push(`${name}: ${error.message}`); } }
edge('unavailable evidence', () => {
  const unavailable = evidence('replay', { id: 'offline', status: 'unavailable' });
  const input = { ...base, evidence: [...base.evidence, unavailable] };
  assert.equal(evaluate(input).gaps.find(g => g.checkId === 'replay').reason, 'checker_unavailable');
  assert.equal(evaluate({ ...input, evidence: [...input.evidence, evidence('replay')] }).gaps.find(g => g.checkId === 'replay').reason, 'evidence_conflict');
  assert.equal(evaluate({ ...input, evidence: [...input.evidence, evidence('replay', { supersedes: 'offline' })] }).state, 'VERIFIED');
  assert.equal(evaluate({ ...input, evidence: [...input.evidence, evidence('replay', { id: 'failure', status: 'fail', supersedes: 'offline' })] }).state, 'FAILED');
});
edge('unavailable configuration', () => {
  for (const trustedCheckers of [{ replay: { available: false }, ci: true }, { ci: { available: false } }, [{ checkerId: 'ci', available: false }]]) {
    const output = evaluate({ ...base, trustedCheckers });
    assert.equal(output.gaps.find(g => g.checkId === 'replay').reason, 'checker_unavailable');
  }
});
edge('non-proof stale records', () => {
  for (const source of ['worker_receipt', 'board', 'model']) {
    const old = me('review', { source, subjectDigest: 'old' });
    assert.equal(evaluate({ ...mb, evidence: [...mb.evidence, old] }).state, 'AWAITING_HUMAN');
    const local = evaluate({ ...base, evidence: [...base.evidence, evidence('replay', { source, subjectDigest: 'old' })] });
    assert.equal(local.gaps.find(g => g.checkId === 'replay').reason, 'self_reported_only');
  }
  assert.equal(evaluate({ ...mb, evidence: [...mb.evidence, me('review', { source: 'human', verifier: 'bob', subjectDigest: 'old' })] }).state, 'AWAITING_HUMAN');
  const onlyOld = evaluate({ ...base, evidence: [evidence('build'), evidence('test'), evidence('replay', { source: 'board', subjectDigest: 'old' })] });
  assert.equal(onlyOld.gaps.find(g => g.checkId === 'replay').reason, 'missing_evidence');
  const currentBoard = evaluate({ ...base, evidence: [...base.evidence, evidence('replay', { source: 'board' })] });
  assert.equal(currentBoard.gaps.find(g => g.checkId === 'replay').reason, 'self_reported_only');
  assert.equal(evaluate({ ...mb, evidence: [...mb.evidence, me('review', { source: 'human', verifier: 'alice', subjectDigest: 'old' })] }).state, 'PARTIAL');
});
edge('supersedes cycle', () => {
  const records = [evidence('replay', { id: 'a', supersedes: 'b' }), evidence('replay', { id: 'b', status: 'fail', supersedes: 'a' })];
  const input = { ...base, evidence: [...base.evidence, ...records] };
  const output = evaluate(input);
  assert.equal(output.state, 'BLOCKED');
  assert.equal(output.gaps[0].reason, 'evidence_conflict');
  assert.deepStrictEqual(output, evaluate({ ...input, evidence: [...input.evidence].reverse() }));
  assert.equal(evaluate({ ...input, evidence: [...input.evidence, evidence('replay', { id: 'newest', supersedes: ['a', 'b'] })] }).state, 'VERIFIED');
});
if (edgeFailures.length) throw new Error(edgeFailures.join('\n'));
console.log('verification: all checks passed');

// The identity includes both the subject declaration and the trusted runner.
const bound = { ...contract, inputs: ['sample'], checks: contract.checks.map((c, i) => i ? c : { ...c, runner: { type: 'node_script', entry: 'check.mjs', entrySha256: 'a'.repeat(64), args: [] } }) };
for (const lib of [codex, dsh]) {
  assert.equal(lib.validateContract(bound).valid, true);
  assert.notEqual(lib.computeContractDigest(bound), lib.computeContractDigest({ ...bound, inputs: ['other'] }));
  assert.notEqual(lib.computeContractDigest(bound), lib.computeContractDigest({ ...bound, checks: [{ ...bound.checks[0], runner: { ...bound.checks[0].runner, entrySha256: 'b'.repeat(64) } }, ...bound.checks.slice(1)] }));
  assert.equal(lib.validateContract({ ...bound, inputs: 'sample' }).valid, false);
  assert.equal(lib.validateContract({ ...bound, checks: [{ ...bound.checks[0], runner: { type: 'shell', entry: 'check.mjs' } }] }).valid, false);
}
