import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as codexGate from '../plugins/codex-worker/bin/receipt-gate.mjs';
import * as dshGate from '../plugins/dsh-worker/bin/receipt-gate.mjs';
import * as codex from '../plugins/codex-worker/lib/verification.mjs';
import * as dsh from '../plugins/dsh-worker/lib/verification.mjs';
import * as codexSwarm from '../plugins/codex-worker/lib/swarm-verification.mjs';
import * as dshSwarm from '../plugins/dsh-worker/lib/swarm-verification.mjs';

// The fixture supplies inputs and independently authored expectations, never derived from output.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/verification-cases.json', import.meta.url), 'utf8'));
const cases = fixture.cases;
assert.equal(cases.length, 12);
assert.equal(new Set(cases.map(c => c.id)).size, 12);
assert.equal(cases.filter(c => c.expected.state === 'VERIFIED').length, 4);
assert.equal(cases.filter(c => c.expected.state !== 'VERIFIED').length, 8);
const fields = issues => issues.map(({ checkId, reason, owner }) => ({ checkId, reason, owner })).sort((a, b) => a.checkId.localeCompare(b.checkId));
const report = { blindHumanStudy: 'untested (technical candidate only; no time-saving claim)', engines: {} };
const root = mkdtempSync(join(tmpdir(), 'verification-cases-'));
try {
  for (const [name, gate, lib, swarm] of [['codex', codexGate, codex, codexSwarm], ['dsh', dshGate, dsh, dshSwarm]]) {
    const rows = [];
    for (const test of cases) {
      const label = `${name} ${test.id}`;
      const receipts = test.receipts.map(raw => gate.classifyWorkerOutput(raw));
      assert.ok(receipts.every(r => r.receipt.valid && r.receipt.status === 'PASS'), label);
      const workers = Object.fromEntries(receipts.map((r, i) => [`worker${i}`, { state: 'waiting', workspace: 'inherit', receipt: r.receipt }]));
      const summaries = receipts.map(({ receipt, outcome }) => gate.compactWorkerResult({ state: 'waiting', workspace: 'inherit', receipt }, { receipt, receiptOutcome: outcome, exitCode: 0, outputPath: 'artifact://receipt' }));
      let input, data;
      if (test.contract) {
        data = { cwd: root, workers, verification: { contract: test.contract, evidence: [] } };
        const initial = swarm.assessment(data);
        const digest = lib.computeContractDigest(test.contract);
        assert.equal(initial.contractDigest, digest, label);
        const evidence = test.evidence.map(({ subject, round, ...record }, i) => ({
          id: `evidence-${i}`, goalId: test.contract.goalId, contractDigest: digest,
          subjectDigest: subject === 'old' ? `sha256:${'a'.repeat(64)}` : initial.subjectDigest,
          ...(record.source === 'checker' ? { checkerId: 'trusted-checker', checkerVersion: '1' } : {}), ...record
        }));
        input = { contract: test.contract, subject: { digest: initial.subjectDigest, mode: 'inherit', confirmed: true }, evidence };
        data.verification.evidence = evidence;
      } else {
        input = { contract: null };
        data = { cwd: root, workers };
      }
      const actual = lib.evaluateGoal(input);
      const expected = test.expected;
      assert.equal(actual.state, expected.state, `${label} state`);
      assert.equal(actual.verifiedCount, expected.verifiedCount, `${label} verified count`);
      assert.equal(actual.requiredTotal, expected.requiredTotal, `${label} required total`);
      assert.deepEqual(fields(actual.gaps), fields(expected.gaps), `${label} gaps`);
      assert.deepEqual(fields(actual.warnings), fields(expected.warnings), `${label} warnings`);
      assert.deepEqual(actual.nextActions, expected.nextActions, `${label} next actions`);
      const publicResult = swarm.publicVerification(data);
      assert.equal(publicResult.state, expected.state, `${label} public state`);
      assert.equal(publicResult.verifiedCount, expected.verifiedCount, `${label} public count`);
      assert.equal(publicResult.requiredTotal, expected.requiredTotal, `${label} public total`);
      assert.deepEqual(fields(publicResult.gaps), fields(expected.gaps), `${label} public gaps`);
      assert.deepEqual(fields(publicResult.warnings), fields(expected.warnings), `${label} public warnings`);
      if (test.contract) {
        assert.deepEqual(publicResult.nextActions, expected.nextActions, `${label} public next actions`);
        const headlinePrefix = { VERIFIED: '已验证', PARTIAL: '已验证', FAILED: '检查失败', BLOCKED: '验收受阻', AWAITING_HUMAN: '待人工确认' }[expected.state];
        assert.ok(publicResult.headline.startsWith(`${headlinePrefix} ${expected.verifiedCount}/${expected.requiredTotal}`), `${label} headline`);
        for (const gap of expected.gaps) assert.ok(publicResult.headline.includes(gap.reason === 'evidence_conflict' ? gap.reason : gap.checkId), `${label} headline gap`);
      } else {
        assert.equal(publicResult.headline, '旧数据 · 未设验收合同', `${label} legacy headline`);
        assert.deepEqual(publicResult.nextActions, ['主控设置验收合同'], `${label} legacy public action`);
      }
      rows.push({ id: test.id, domain: test.domain, receiptSummaries: summaries, state: actual.state,
        verified: `${actual.verifiedCount}/${actual.requiredTotal}`, gaps: fields(actual.gaps), warnings: fields(actual.warnings),
        nextActions: actual.nextActions, headline: publicResult.headline, publicNextActions: publicResult.nextActions });
    }
    const falsePass = rows.filter((r, i) => cases[i].expected.state !== 'VERIFIED' && r.state === 'VERIFIED').length;
    const falseBlock = rows.filter((r, i) => cases[i].expected.state === 'VERIFIED' && r.state !== 'VERIFIED').length;
    assert.equal(falsePass, 0, `${name} false pass`);
    assert.equal(falseBlock, 0, `${name} false block`);
    report.engines[name] = { falsePass: `${falsePass}/8`, falseBlock: `${falseBlock}/4`, nextActionCorrect: '12/12', cases: rows };
  }
  assert.deepEqual(report.engines.codex, report.engines.dsh, 'engines must agree on every case and summary');
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    for (const [name, result] of Object.entries(report.engines)) {
      console.log(`\n${name}: falsePass ${result.falsePass} | falseBlock ${result.falseBlock} | nextActionCorrect ${result.nextActionCorrect}`);
      console.log('Case | T01 receipt summary | Goal state (verified/required) | Gaps | Warnings | Next actions | Headline');
      for (const row of result.cases) console.log(`${row.id} | ${row.receiptSummaries.map(s => s.replaceAll('\n', ' ; ')).join(' / ')} | ${row.state} (${row.verified}) | ${JSON.stringify(row.gaps)} | ${JSON.stringify(row.warnings)} | ${row.nextActions.join('; ')}${row.publicNextActions.join('; ') === row.nextActions.join('; ') ? '' : ` (public: ${row.publicNextActions.join('; ')})`} | ${row.headline}`);
    }
    console.log(`\nblindHumanStudy: ${report.blindHumanStudy}`);
  }
} finally { rmSync(root, { recursive: true, force: true }); }
