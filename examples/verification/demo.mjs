import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, subjectDigest } from './checkers.mjs';

const args = process.argv.slice(2);
const engineIndex = args.indexOf('--engine');
const engine = engineIndex < 0 ? 'codex' : args[engineIndex + 1];
if (!['codex', 'dsh'].includes(engine) || args.some((arg, i) => arg !== '--json' && arg !== '--engine' && i !== engineIndex + 1)) throw new Error('Usage: demo.mjs [--json] [--engine codex|dsh]');
const { computeContractDigest, validateContract, evaluateGoal } = await import(`../../plugins/${engine}-worker/lib/verification.mjs`);
const contract = { version: 1, goalId: 'offline-recording-check', checks: [
  ...['schema', 'continuity', 'replay'].map(id => ({ id, kind: 'local', required: true, checkerId: 'offline-recording', checkerVersion: '1', passCriteria: `${id} passes independent baseline` })),
  { id: 'thumbnail', kind: 'manual', required: false },
] };
if (!validateContract(contract).valid) throw new Error('Invalid demo contract');
const contractDigest = computeContractDigest(contract);
const temp = mkdtempSync(join(tmpdir(), 'verification-demo-'));
try {
  const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
  const sample = join(temp, 'recording.jsonl'), baseline = join(temp, 'baseline.json');
  copyFileSync(join(fixture, 'recording.jsonl'), sample);
  copyFileSync(join(fixture, 'baseline.json'), baseline);
  const counts = { schema: 0, continuity: 0, replay: 0 };
  const evidence = [];
  let digest = subjectDigest({ sample, baseline });
  const receipt = n => { for (const checkId of ['schema', 'continuity', 'replay']) evidence.push({ id: `worker-${n}-${checkId}`, goalId: contract.goalId, checkId, contractDigest, subjectDigest: digest, source: 'worker_receipt', status: 'pass' }); };
  const check = id => {
    const report = runCheck({ check: id, sample, baseline, counters: counts });
    evidence.push({ id: `${id}-${counts[id]}`, goalId: contract.goalId, checkId: id, contractDigest, subjectDigest: digest, source: 'checker', checkerId: 'offline-recording', checkerVersion: '1', status: report.status });
    return report;
  };
  const stages = [];
  const snapshot = (name, summary, result, extra = {}) => stages.push({ name, summary, result, counts: { ...counts }, ...extra });
  const evaluate = () => evaluateGoal({ contract, evidence, subject: { mode: 'inherit', digest, confirmed: true } });
  for (let n = 1; n <= 3; n++) receipt(n);
  check('schema'); check('continuity');
  snapshot('initial', '待补验 2/3 · 缺 replay；主控补跑 replay，不重派 Worker', evaluate());
  check('replay');
  snapshot('replay', '已验证 3/3 · 仅限该离线样本；可选 thumbnail 未跑不阻塞', evaluate());
  evaluate(); receipt(4);
  snapshot('repeat', '重复查看及新增自报回执：仍已验证 3/3，检查器未重跑', evaluate());
  const lines = readFileSync(sample, 'utf8').trim().split('\n');
  const frame = JSON.parse(lines[1]); frame.payloadBase64 = Buffer.from('corrupted-frame').toString('base64'); lines[1] = JSON.stringify(frame);
  writeFileSync(sample, lines.join('\n') + '\n');
  digest = subjectDigest({ sample, baseline });
  snapshot('replaced', '同名样本内容已替换：旧证据已失效 · 待补验', evaluate());
  check('schema'); check('continuity'); const replay = check('replay');
  snapshot('corrupted', `破坏帧内容：replay 实测失败（${replay.message}）`, evaluate(), { replay });
  snapshot('outside', '实机延迟不在离线合同内：另定验收范围', evaluateGoal({ contract: null }));
  if (args.includes('--json')) console.log(JSON.stringify({ stages }));
  else for (const stage of stages) console.log(`${stage.result.state}: ${stage.summary} [schema=${stage.counts.schema}, continuity=${stage.counts.continuity}, replay=${stage.counts.replay}]`);
} finally { rmSync(temp, { recursive: true, force: true }); }
