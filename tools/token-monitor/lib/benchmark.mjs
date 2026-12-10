import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildTaskRecord } from './schema.mjs';
import { captureAgyQuotaSnapshot, computeAgyQuotaDelta, collectAgyTranscript, detectAgyQuotaContamination } from './agy-collector.mjs';
import { captureCodexRateLimits, collectCodexSessions } from './codex-collector.mjs';
import { collectDshSessions } from './dsh-collector.mjs';
import { collectDispatcherEvents, classifyDispatches } from './dispatcher-collector.mjs';

const storePath = opts => path.resolve(opts.store ?? path.join(os.homedir(), '.token-monitor'));
const safeId = id => { if (typeof id !== 'string' || !/^[\w.-]+$/.test(id) || id === '.' || id === '..') throw new Error('Invalid runId'); return id; };
const gitSha = cwd => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return 'unavailable'; } };

export async function collectTaskTelemetry(opts = {}) {
  const { meta = {}, startedAt, finishedAt, beforeAgyQuota, afterAgyQuota, afterCodexRateLimits, acceptance } = opts;
  const common = { conversationId: meta.conversationId ?? opts.conversationId, cwd: meta.cwd ?? opts.cwd, since: startedAt ?? opts.since, until: finishedAt ?? opts.until, codexRoot: opts.codexRoot, dshRoot: opts.dshRoot };
  const dispatcher = await collectDispatcherEvents(common);
  const [agyTranscript, codex, dsh] = await Promise.all([
    collectAgyTranscript({ ...common, agyRoot: opts.agyRoot, cliReportedUsage: opts.agyCliReported?.usage, streamJsonText: opts.streamJsonText }),
    collectCodexSessions({ since: common.since, until: common.until, sessionIds: dispatcher.codexSessionIds ?? [], codexRoot: opts.codexRoot, fallbackUsageBySession: dispatcher.fallbackUsage?.codex }),
    collectDshSessions({ since: common.since, until: common.until, sessionIds: dispatcher.dshSessionIds ?? [], dshRoot: opts.dshRoot, fallbackUsageBySession: dispatcher.fallbackUsage?.dsh })
  ]);
  const delta = computeAgyQuotaDelta(beforeAgyQuota, afterAgyQuota);
  delta.contamination = detectAgyQuotaContamination({ agyRoot: opts.agyRoot, conversationId: common.conversationId, since: common.since, until: common.until });
  dispatcher.breakdown = classifyDispatches({ dispatcher, codexSessions: codex.sessions, dshSessions: dsh.sessions, agyToolEvents: opts.toolEvents ?? agyTranscript.toolEvents });
  const resolvedAcceptance = { ...(acceptance && typeof acceptance === 'object' ? acceptance : { acceptance }) };
  if (resolvedAcceptance.reworkCount === undefined && dispatcher.breakdown.status === 'ok') resolvedAcceptance.reworkCount = dispatcher.breakdown.rework;
  const durationSec = Number.isFinite(Date.parse(common.until) - Date.parse(common.since)) ? (Date.parse(common.until) - Date.parse(common.since)) / 1000 : 'unavailable';
  const codexRateLimits = afterCodexRateLimits ?? codex.rateLimits;
  return buildTaskRecord({ meta, agy: { ...agyTranscript, quota: delta, quotaDelta: delta }, workers: { codex: { ...codex, rateLimits: codexRateLimits }, dsh, codexRateLimits }, dispatcher, acceptance: resolvedAcceptance, timing: { startedAt: common.since, finishedAt: common.until, durationSec } });
}

export async function startBenchmarkRun(opts = {}) {
  const store = storePath(opts), runId = safeId(opts.runId ?? randomUUID());
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const startedAt = opts.startedAt ?? new Date().toISOString();
  const [beforeAgyQuota, beforeCodexRateLimits] = await Promise.all([captureAgyQuotaSnapshot(opts), captureCodexRateLimits(opts)]);
  const pending = { runId, startedAt, beforeAgyQuota, beforeCodexRateLimits, gitBaseSha: gitSha(cwd), meta: { ...opts.meta, runId, cwd, gitBaseSha: gitSha(cwd) } };
  await fs.mkdir(path.join(store, 'pending'), { recursive: true });
  await fs.writeFile(path.join(store, 'pending', `${runId}.json`), JSON.stringify(pending, null, 2) + '\n', { flag: 'wx' });
  return pending;
}

export async function finishBenchmarkRun(opts = {}) {
  const store = storePath(opts), runId = safeId(opts.runId);
  const pendingPath = path.join(store, 'pending', `${runId}.json`);
  const pending = JSON.parse(await fs.readFile(pendingPath, 'utf8'));
  const finishedAt = opts.finishedAt ?? new Date().toISOString();
  const [afterAgyQuota, afterCodexRateLimits] = await Promise.all([captureAgyQuotaSnapshot(opts), captureCodexRateLimits(opts)]);
  const record = await collectTaskTelemetry({ ...opts, ...pending, meta: { ...pending.meta, ...opts.meta, runId }, finishedAt, afterAgyQuota, afterCodexRateLimits });
  if (opts.agyCliReported !== undefined) record.agyCliReported = opts.agyCliReported;
  if (opts.loadedSkillEvidence !== undefined) record.loadedSkillEvidence = opts.loadedSkillEvidence;
  if (opts.changedFiles !== undefined) record.changedFiles = opts.changedFiles;
  await fs.mkdir(path.join(store, 'records'), { recursive: true });
  await fs.writeFile(path.join(store, 'records', `${runId}.json`), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  await fs.appendFile(path.join(store, 'records.jsonl'), JSON.stringify(record) + '\n');
  await fs.unlink(pendingPath);
  return record;
}

const builtinSuitePath = fileURLToPath(new URL('../../../benchmarks/agy-workers-suite.json', import.meta.url));

export async function planBenchmarkSuite({ suitePath, group, repeats, scenario } = {}) {
  // Built-in suite paths are module-relative so a foreign cwd still works.
  // Explicit suitePath values keep caller-cwd semantics (absolute unchanged, relative against process.cwd()).
  const resolvedSuitePath = suitePath === undefined ? builtinSuitePath : path.resolve(process.cwd(), suitePath);
  const suite = JSON.parse(await fs.readFile(resolvedSuitePath, 'utf8'));
  if (!Array.isArray(suite.groups) || !Array.isArray(suite.scenarios) || !['A','B','C'].every(id => suite.groups.some(g => g.id === id))) throw new Error('Invalid benchmark suite');
  if (group && !suite.groups.some(g => g.id === group)) throw new Error(`Unknown group: ${group}`);
  if (scenario && !suite.scenarios.some(s => s.id === scenario)) throw new Error(`Unknown scenario: ${scenario}`);
  const n = Number(repeats ?? suite.repeats);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('repeats must be a positive integer');
  const runs = [];
  for (const g of suite.groups.filter(g => !group || g.id === group)) for (const s of suite.scenarios.filter(s => !scenario || s.id === scenario)) for (let repeat = 1; repeat <= n; repeat++) {
    if (!(suite.baseRef ?? g.ref) || !Array.isArray(g.args) || !s.prompt) throw new Error('Invalid group or scenario definition');
    runs.push({ group: g.id, scenario: s.id, repeat, ref: suite.baseRef ?? g.ref, skillRef: g.skillRef ?? g.ref, acceptanceChecks: s.acceptanceChecks ?? [], skillVersion: g.skillVersion, prompt: `${(s.promptPrefixByGroup ?? { A:'', B:'/codex-worker ', C:'/codex-worker ' })[g.id] ?? ''}${s.prompt}`, args: [...g.args], worktreeName: `${g.id}-${s.id}-${repeat}` });
  }
  return { suite: suite.name, dryRun: true, runs };
}
