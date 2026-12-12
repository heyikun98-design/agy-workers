import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCheck, subjectDigest } from '../examples/verification/checkers.mjs';

const temp = mkdtempSync(join(tmpdir(), 'verification-test-'));
try {
  const marker = join(temp, 'model-called');
  const fake = join(temp, 'fake-model');
  writeFileSync(fake, `#!/bin/sh\ntouch "${marker}"\nexit 99\n`);
  chmodSync(fake, 0o755);
  const env = { ...process.env, CODEX_BIN: fake, DSH_BIN: fake };
  const run = (...args) => spawnSync(process.execPath, args, { encoding: 'utf8', env });
  const fixtures = resolve('examples/verification/fixtures');
  const hashes = () => Object.fromEntries(readdirSync(fixtures).sort().map(name => [name, createHash('sha256').update(readFileSync(join(fixtures, name))).digest('hex')]));
  const before = hashes();
  const outputs = ['codex', 'dsh'].map(engine => {
    const p = run('examples/verification/demo.mjs', '--json', '--engine', engine);
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout);
  });
  assert.deepStrictEqual(outputs[0], outputs[1]);
  const s = outputs[0].stages;
  assert.deepStrictEqual(s.map(x => x.result.state), ['PARTIAL', 'VERIFIED', 'VERIFIED', 'PARTIAL', 'FAILED', 'UNASSESSED']);
  assert.deepStrictEqual(s.slice(0, 5).map(x => x.counts), [
    { schema: 1, continuity: 1, replay: 0 }, { schema: 1, continuity: 1, replay: 1 },
    { schema: 1, continuity: 1, replay: 1 }, { schema: 1, continuity: 1, replay: 1 },
    { schema: 2, continuity: 2, replay: 2 },
  ]);
  assert.equal(s[0].result.verifiedCount, 2);
  assert.equal(s[0].result.requiredTotal, 3);
  assert.ok(s[0].result.gaps.some(g => g.checkId === 'replay'));
  assert.equal(s[1].result.verifiedCount, 3);
  assert.ok(s[3].result.gaps.every(g => g.reason === 'stale_evidence'));
  assert.notEqual(s[2].result.subjectDigest, s[3].result.subjectDigest);
  assert.ok(s[4].result.gaps.some(g => g.checkId === 'replay' && g.reason === 'check_failed'));
  const sample = join(fixtures, 'recording.jsonl'), baseline = join(fixtures, 'baseline.json');
  const counter = { schema: 0, continuity: 0, replay: 0 };
  assert.equal(runCheck({ check: 'schema', sample, baseline, counters: counter }).status, 'pass');
  assert.equal(runCheck({ check: 'continuity', sample, baseline, counters: counter }).status, 'pass');
  const broken = join(temp, 'broken.jsonl');
  writeFileSync(broken, '{bad json}\n');
  assert.equal(runCheck({ check: 'schema', sample: broken, baseline, counters: counter }).status, 'fail');
  const skipped = readFileSync(sample, 'utf8').trim().split('\n'); skipped.splice(1, 1);
  writeFileSync(broken, skipped.join('\n') + '\n');
  assert.equal(runCheck({ check: 'continuity', sample: broken, baseline, counters: counter }).status, 'fail');
  assert.deepStrictEqual(counter, { schema: 2, continuity: 2, replay: 0 });
  assert.notEqual(subjectDigest({ sample, baseline }), subjectDigest({ sample: broken, baseline }));
  let p = run('examples/verification/checkers.mjs', '--check', 'replay', '--sample', sample, '--baseline', baseline);
  assert.equal(p.status, 0, p.stderr); assert.equal(JSON.parse(p.stdout).status, 'pass');
  const lines = readFileSync(sample, 'utf8').trim().split('\n');
  const frame = JSON.parse(lines[1]); frame.payloadBase64 = Buffer.from('corrupt').toString('base64'); lines[1] = JSON.stringify(frame);
  const corrupted = join(temp, 'bad.jsonl'); writeFileSync(corrupted, lines.join('\n') + '\n');
  p = run('examples/verification/checkers.mjs', '--check', 'replay', '--sample', corrupted, '--baseline', baseline);
  assert.notEqual(p.status, 0); const report = JSON.parse(p.stdout); assert.equal(report.status, 'fail'); assert.equal(report.frameIndex, frame.frameIndex);
  assert.deepStrictEqual(hashes(), before);
  assert.equal(existsSync(marker), false, 'model executable was invoked');
  console.log('verification-demo: all checks passed');
} finally { rmSync(temp, { recursive: true, force: true }); }
