import fs from 'node:fs/promises';
import path from 'node:path';
const U = 'unavailable';
const numeric = x => typeof x === 'number' && Number.isFinite(x);
const metrics = {
  agyUncachedInput: r => r.tokens?.agy?.uncachedInputTokens,
  agyCacheRead: r => r.tokens?.agy?.cacheReadTokens,
  agyObservedInput: r => r.tokens?.agy?.observedInputTokens,
  agyThinking: r => r.tokens?.agy?.thinkingTokens,
  coldRetries: r => r.dispatcher?.breakdown?.coldRetry,
  reworkCount: r => r.quality?.reworkCount,
  verificationReviewDispatches: r => r.dispatcher?.breakdown?.verificationReview,
  agyTotalInput: r => r.tokens?.agy?.totalInputTokens,
  agyOutput: r => r.tokens?.agy?.outputTokens,
  agyTotal: r => r.tokens?.agy?.totalTokens,
  codexTotal: r => r.tokens?.codex?.observedTotalTokens,
  dshTotal: r => r.tokens?.dsh?.observedTotalTokens,
  systemTotal: r => r.tokens?.systemTotal?.observedTotalTokens,
  turns: r => r.agyActivity?.turns,
  toolCalls: r => r.agyActivity?.toolCalls,
  dispatches: r => r.dispatcher?.dispatchCount,
  durationSec: r => r.timing?.durationSec,
  estimatedCostCny: r => r.workerDetails?.dshEstimatedCostCny,
};
const stats = values => { const v = values.filter(numeric).sort((a,b) => a-b); return { count: v.length, mean: v.length ? v.reduce((a,b) => a+b,0)/v.length : U, median: v.length ? (v[Math.floor((v.length-1)/2)] + v[Math.floor(v.length/2)])/2 : U }; };
const rate = values => { const v = values.filter(x => typeof x === 'boolean'); return v.length ? v.filter(Boolean).length / v.length : U; };
export function classifyRunStatus(r) {
  const status = r?.quality?.runStatus;
  if (status === 'aborted_quota' || status === 'aborted_error') return status;
  const acceptance = r?.quality?.acceptance;
  if (acceptance === 'ABORTED_QUOTA') return 'aborted_quota';
  if (acceptance === 'ABORTED_ERROR') return 'aborted_error';
  return 'completed';
}
async function readFile(file) { const text = await fs.readFile(file, 'utf8'); if (file.endsWith('.jsonl')) return text.split(/\r?\n/).filter(x => x.trim()).map(x => JSON.parse(x)); const data = JSON.parse(text); return Array.isArray(data) ? data : [data]; }
export async function loadRecords(inputPath) {
  const st = await fs.stat(inputPath);
  if (!st.isDirectory()) return readFile(inputPath);
  // Prefer canonical per-run files when passed a store root; avoid counting records.jsonl twice.
  try { if ((await fs.stat(path.join(inputPath, 'records'))).isDirectory()) return loadRecords(path.join(inputPath, 'records')); } catch {}
  const names = (await fs.readdir(inputPath)).filter(n => n.endsWith('.json') || n.endsWith('.jsonl')).sort();
  return (await Promise.all(names.map(n => readFile(path.join(inputPath, n))))).flat();
}
function summarize(records) {
  const completed = records.filter(r => classifyRunStatus(r) === 'completed');
  const result = { runs: completed.length, totalRuns: records.length, completedRuns: completed.length, abortedQuotaRuns: records.filter(r => classifyRunStatus(r) === 'aborted_quota').length, abortedErrorRuns: records.filter(r => classifyRunStatus(r) === 'aborted_error').length, metrics: {}, quota: {}, firstPassRate: rate(completed.map(r => r.quality?.firstPass)), passRate: rate(completed.map(r => { const a = r.quality?.acceptance; return typeof a === 'boolean' ? a : a === 'pass' || a === 'passed' || a === 'PASS' ? true : a === 'fail' || a === 'failed' || a === 'FAIL' ? false : undefined; })) };
  result.contamination = { known_contaminated: completed.filter(r => r.agyQuota?.contamination?.status === 'known_contaminated').length, no_local_concurrency_detected: completed.filter(r => r.agyQuota?.contamination?.status === 'no_local_concurrency_detected').length };
  for (const [name, get] of Object.entries(metrics)) result.metrics[name] = stats(completed.map(get));
  const ids = new Set(completed.flatMap(r => Object.keys(r.agyQuota?.buckets ?? {})));
  for (const id of ids) result.quota[id] = stats(completed.map(r => r.agyQuota?.buckets?.[id]?.deltaFraction));
  return result;
}
export function aggregateRecords(records) {
  const groups = {}, scenarios = {};
  for (const g of ['A','B','C']) groups[g] = summarize(records.filter(r => r.meta?.group === g));
  for (const scenario of [...new Set(records.map(r => r.meta?.scenario).filter(x => typeof x === 'string' && x !== U))].sort()) {
    scenarios[scenario] = {}; for (const g of ['A','B','C']) scenarios[scenario][g] = summarize(records.filter(r => r.meta?.scenario === scenario && r.meta?.group === g));
  }
  const comparisons = {};
  for (const key of Object.keys(metrics)) { comparisons[key] = {}; for (const base of ['A','B']) { const c = groups.C.metrics[key].mean, b = groups[base].metrics[key].mean; comparisons[key][`Cvs${base}`] = numeric(c) && numeric(b) && b !== 0 ? (c-b)/b*100 : U; } }
  const completedRecords = records.filter(r => classifyRunStatus(r) === 'completed');
  const abortedRecords = records.filter(r => classifyRunStatus(r) !== 'completed');
  return { recordCount: records.length, completedRecordCount: completedRecords.length, abortedQuotaCount: records.filter(r => classifyRunStatus(r) === 'aborted_quota').length, abortedErrorCount: records.filter(r => classifyRunStatus(r) === 'aborted_error').length, abortedRecords, metricKinds: Object.fromEntries(Object.keys(metrics).map(k => [k, k === 'estimatedCostCny' ? 'estimated' : 'measured'])), groups, scenarios, comparisons };
}
const fmt = n => numeric(n) ? `[实测] ${Number(n.toFixed(3)).toLocaleString('en-US')}` : U;
const estimated = n => numeric(n) ? `[估算] ${Number(n.toFixed(3)).toLocaleString('en-US')}` : U;
const pct = n => numeric(n) ? `${fmt(n*100)}%` : U;
const change = n => numeric(n) ? `${fmt(-n)}% reduction` : U;
export function renderMarkdownReport(s) {
  const lines = ['# Token Monitor report', '', '## AGY input headline', '', '| Metric | A mean | B mean | C mean | C vs A | C vs B |', '| --- | ---: | ---: | ---: | ---: | ---: |'];
  for (const [label,key] of [['Uncached input tokens','agyUncachedInput'],['Observed input tokens','agyObservedInput']]) lines.push(`| ${label} | ${['A','B','C'].map(g => fmt(s.groups[g].metrics[key].mean)).join(' | ')} | ${change(s.comparisons[key].CvsA)} | ${change(s.comparisons[key].CvsB)} |`);
  const table = (title, rows) => { lines.push('', `## ${title}`, '', '| Metric | A | B | C |', '| --- | ---: | ---: | ---: |'); for (const [label,fn] of rows) lines.push(`| ${label} | ${['A','B','C'].map(g => fn(s.groups[g])).join(' | ')} |`); };
  const ids = [...new Set(['A','B','C'].flatMap(g => Object.keys(s.groups[g].quota)))].sort();
  table('1. AGY Quota Delta', [...(ids.length ? ids.map(id => [id, g => fmt(g.quota[id]?.mean)]) : [['Quota delta', () => U]]), ['Known contaminated runs', g => g.contamination.known_contaminated], ['No local concurrency detected runs', g => g.contamination.no_local_concurrency_detected]]);
  lines.push('', 'No local concurrency detected does not guarantee clean quota; other devices or background account activity may consume quota.');
  table('2. Token details (mean)', [['AGY uncached input','agyUncachedInput'],['AGY cache read','agyCacheRead'],['AGY observed input','agyObservedInput'],['AGY output','agyOutput'],['AGY thinking','agyThinking'],['Codex observed total','codexTotal'],['DSH observed total','dshTotal'],['System observed total','systemTotal']].map(([label,k]) => [label,g => fmt(g.metrics[k].mean)]));
  lines.push('', 'Observed input excludes cache write where it is not exposed.');
  table('3. Activity, quality and estimated cost', [['Completed runs',g => g.completedRuns],['Aborted (429 quota) runs',g => g.abortedQuotaRuns],['Aborted (error) runs',g => g.abortedErrorRuns],['Total runs',g => g.totalRuns],['Turns',g => fmt(g.metrics.turns.mean)],['Tool calls',g => fmt(g.metrics.toolCalls.mean)],['Dispatches',g => fmt(g.metrics.dispatches.mean)],['Cold retries',g => fmt(g.metrics.coldRetries.mean)],['Rework count',g => fmt(g.metrics.reworkCount.mean)],['Verification/review dispatches',g => fmt(g.metrics.verificationReviewDispatches.mean)],['Duration seconds',g => fmt(g.metrics.durationSec.mean)],['First pass rate',g => pct(g.firstPassRate)],['Pass rate',g => pct(g.passRate)],['DSH estimated CNY',g => estimated(g.metrics.estimatedCostCny.mean)]]);
  lines.push('', 'Metrics, means, rates, and comparisons use completed runs only; aborted runs are retained and excluded.', '', '## Scenarios', '', '| Scenario | Group | Completed runs | Aborted (429 quota) | Aborted (error) | Total runs | AGY uncached input mean (n) | AGY total input mean (n) | First pass | Pass |', '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [scenario, groups] of Object.entries(s.scenarios)) for (const g of ['A','B','C']) { const x = groups[g], u=x.metrics.agyUncachedInput, t=x.metrics.agyTotalInput; lines.push(`| ${scenario} | ${g} | ${x.completedRuns} | ${x.abortedQuotaRuns} | ${x.abortedErrorRuns} | ${x.totalRuns} | ${fmt(u.mean)} (${u.count}) | ${fmt(t.mean)} (${t.count}) | ${pct(x.firstPassRate)} | ${pct(x.passRate)} |`); }
  lines.push('', 'Token reductions are not equivalent to AGY quota reductions; no public conversion formula is available. Unavailable values are never estimated.', ''); return lines.join('\n');
}
export function renderJsonReport(summary) { return JSON.stringify(summary, null, 2) + '\n'; }
