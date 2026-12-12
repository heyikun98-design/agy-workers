#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { withDirLock } from '../lib/dir-lock.mjs';
import { readContract, validatePaths as validateVerificationPaths, render as renderVerification, verify as verifyCheck, bump as bumpVerification, summary as summarizeVerification } from '../lib/swarm-verification.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveWorkerSelection, resolveAuthConfig } from '../lib/prefs.mjs';
import { SWARM_RECEIPT_PROMPT_LINES, redactCredentials, persistWorkerOutput, compactWorkerResult, outputReference, renderSwarmBatch, classifyWorkerOutput, captureSnapshotMeta, evaluateWorkerCompletion, evaluateLandingGate, formatGateTag } from './receipt-gate.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const DEFAULT_AUTH_PATCH = join(PLUGIN_ROOT, 'patches', 'account-auth.yml');
const DEFAULT_DSH_BIN = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const DSH_STATE_FILE = process.env.DSH_STATE_FILE ? resolve(process.env.DSH_STATE_FILE) : join(DSH_HOME, 'dsh-worker-state.json');
const SWARMS_DIR = process.env.DSH_SWARM_ROOT ? resolve(process.env.DSH_SWARM_ROOT) : join(DSH_HOME, 'swarms');
const CURRENT_SWARM_FILE = join(SWARMS_DIR, 'current.json');

const VALID_TIERS = new Set(['flash', 'pro']);
const VALID_EFFORTS = new Set(['low', 'high', 'max']);

function formatWorkerSelection(selection = {}) {
  return `${selection.model || selection.tier || 'flash'}/${selection.effort || 'high'}`;
}

// resolvePatches() only generates a runtime model patch for OpenCode Go auth.
// Keep the advertised/persisted selection aligned with that contract.
function applyEffectiveModelSupport(selection, auth = resolveAuthConfig(DSH_HOME)) {
  if (auth && auth.mode === 'api' && auth.provider === 'opencode-go') return selection;
  const { model: _ignored, ...rest } = selection || {};
  const overriddenByPrefs = { ...(selection?.overriddenByPrefs || {}) };
  delete overriddenByPrefs.model;
  return { ...rest, model: '', overriddenByPrefs };
}

// Announce active sidebar selections once before spawning dsh.
function emitPrefsOverrideNotice(target, selection) {
  if (!Object.values(selection.overriddenByPrefs || {}).some(enabled => enabled === true)) return;
  process.stderr.write(`[dsh-dispatch] ${target}: ${formatWorkerSelection(selection)}\n`);
}

function findDshBin() {
  if (process.env.DSH_BIN && existsSync(process.env.DSH_BIN)) return process.env.DSH_BIN;
  try {
    const found = execFileSync('which', ['dsh'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (found && existsSync(found)) return found;
  } catch { /* ignore */ }
  if (existsSync(DEFAULT_DSH_BIN)) return DEFAULT_DSH_BIN;
  throw new Error('dsh CLI not found. Install DeepSeek Harness or set DSH_BIN.');
}

function isGitRepo(cwd) {
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    return true;
  } catch { return false; }
}

function summarizeDiffStat(diffStat) {
  const lines = String(diffStat || '').trim().split('\n').filter(Boolean);
  if (!lines.length) return { text: '', summaryLine: '' };
  const summaryLine = lines[lines.length - 1].trim();
  const files = lines.slice(0, -1);
  if (files.length <= 15) return { text: [...files, summaryLine].join('\n'), summaryLine };
  const hidden = files.length - 15;
  return {
    text: [...files.slice(0, 15), `... (+${hidden} more files)`, summaryLine].join('\n'),
    summaryLine
  };
}

function getGitDiffStat(cwd) {
  try {
    const status = execFileSync('git', ['status', '--short'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const rawDiffStat = execFileSync('git', ['diff', '--stat'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const { text, summaryLine } = summarizeDiffStat(rawDiffStat);
    return { status, diffStat: text, diffStatSummary: summaryLine };
  } catch { return { status: '', diffStat: '', diffStatSummary: '' }; }
}

function writeRuntimeModelPatch({ provider, model, effort }) {
  const safeId = String(model || '').trim();
  const effectiveEffort = effort === 'low' ? 'off' : (effort || 'high');
  const yaml = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    `      ${provider}:`,
    '        apiKeyEnv: OPENCODE_API_KEY',
    '        models:',
    `          - id: ${JSON.stringify(safeId)}`,
    '            api: openai-completions',
    '            contextWindow: 1000000',
    '            maxTokens: 384000',
    '            reasoningEfforts:',
    '              off:',
    '              high: high',
    '              max: max',
    '            compat:',
    '              supportsStore: false',
    '              supportsDeveloperRole: false',
    '              maxTokensField: max_tokens',
    '              requiresReasoningContentOnAssistantMessages: true',
    '              thinkingFormat: deepseek',
    '- id: agent-default-model',
    '  config:',
    `    provider: ${provider}`,
    `    model: ${JSON.stringify(safeId)}`,
    `    reasoningEffort: ${effectiveEffort}`,
    ''
  ].join('\n');
  const hash = createHash('sha256').update(yaml).digest('hex').slice(0, 12);
  const dir = join(DSH_HOME, 'cache');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `runtime-model-${hash}.yml`);
  if (!existsSync(file)) writeFileSync(file, yaml, { encoding: 'utf8', mode: 0o600 });
  return file;
}

function resolvePatches(extraPatches = [], effort = '', tier = 'flash', model = '') {
  const patches = [];
  const auth = resolveAuthConfig(DSH_HOME);
  const isOpenCodeGo = auth.mode === 'api' && auth.provider === 'opencode-go';
  const explicitModel = String(model || '').trim();
  if (explicitModel && Array.isArray(auth.allowedModels) && auth.allowedModels.length && !auth.allowedModels.includes(explicitModel)) {
    throw new Error(`Model "${explicitModel}" is not in worker-auth.json allowedModels.`);
  }
  const normalizedTier = tier || 'flash';
  if (!VALID_TIERS.has(normalizedTier)) throw new Error(`Unsupported tier "${normalizedTier}". Expected: flash, pro.`);
  const effectiveEffort = effort || 'high';
  if (!VALID_EFFORTS.has(effectiveEffort)) throw new Error(`Unsupported effort "${effectiveEffort}". Expected: low, high, max.`);
  if (isOpenCodeGo && explicitModel) {
    patches.push(writeRuntimeModelPatch({ provider: 'opencode-go', model: explicitModel, effort: effectiveEffort }));
    for (const p of extraPatches) if (p) patches.push(p);
    return patches;
  }
  if (process.env.DSH_PATCH_PATH) {
    patches.push(process.env.DSH_PATCH_PATH);
  } else if (isOpenCodeGo) {
    const providerPatch = join(PLUGIN_ROOT, 'patches', 'opencode-go-provider.yml');
    if (existsSync(providerPatch)) patches.push(providerPatch);
  } else if (auth.mode !== 'api' && process.env.DSH_USE_ENV_AUTH !== '1') {
    if (existsSync(DEFAULT_AUTH_PATCH)) patches.push(DEFAULT_AUTH_PATCH);
  }
  const prefix = isOpenCodeGo ? 'opencode-go-' : '';
  if (normalizedTier === 'pro') {
    const proPatch = join(PLUGIN_ROOT, 'patches', `${prefix}pro-${effectiveEffort === 'max' ? 'max' : 'high'}.yml`);
    if (existsSync(proPatch)) patches.push(proPatch);
  } else if (effort || isOpenCodeGo) {
    const effortPatch = join(PLUGIN_ROOT, 'patches', `${prefix}effort-${effectiveEffort}.yml`);
    if (existsSync(effortPatch)) patches.push(effortPatch);
  }
  for (const p of extraPatches) if (p) patches.push(p);
  return patches;
}

function resolveAgContext(explicitConvId = '') {
  let metadata = {};
  try { metadata = JSON.parse(process.env.ANTIGRAVITY_SOURCE_METADATA || '{}'); } catch {}
  return {
    conversationId: explicitConvId || process.env.ANTIGRAVITY_CONVERSATION_ID || metadata.conversationId || metadata.tool?.conversationId || '',
    rootConversationId: metadata.rootConversationId || metadata.tool?.rootConversationId || '',
    projectId: process.env.ANTIGRAVITY_PROJECT_ID || metadata.projectId || metadata.tool?.projectId || ''
  };
}
function atomicJson(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(data, null, 2)); renameSync(tmp, file); }
  finally { rmSync(tmp, { force: true }); }
}
function recordTaskState(entry) {
  withDirLock(`${DSH_STATE_FILE}.lock`, () => {
    let data = { tasks: [] };
    try { const parsed = JSON.parse(readFileSync(DSH_STATE_FILE, 'utf8')); if (Array.isArray(parsed.tasks)) data = parsed; } catch {}
    const idx = data.tasks.findIndex((t) => t.runKey === entry.runKey);
    const value = { ...(idx >= 0 ? data.tasks[idx] : {}), ...entry, updatedAt: Date.now() };
    if (idx >= 0) data.tasks.splice(idx, 1);
    data.tasks.unshift(value);
    data.tasks = data.tasks.slice(0, 60);
    atomicJson(DSH_STATE_FILE, data);
  });
}
function indexSwarm(data) {
  for (const id of new Set([data.conversationId, data.rootConversationId].filter(Boolean))) {
    atomicJson(join(SWARMS_DIR, 'by-conversation', `${encodeURIComponent(id)}.json`), { swarmId: data.swarmId, cwd: data.cwd, updatedAt: Date.now() });
  }
}

function truncateText(text, maxChars, label) {
  if (maxChars === Infinity) return String(text || '');
  const trimmed = (text || '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  const outDir = join(tmpdir(), 'dsh-worker-logs');
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `${label}-${Date.now()}.txt`);
  writeFileSync(file, trimmed, 'utf8');
  const head = trimmed.slice(0, Math.floor(maxChars * 0.5));
  const tail = trimmed.slice(-Math.floor(maxChars * 0.45));
  return `${head}\n\n...[truncated ${trimmed.length - maxChars} chars; full output: ${file}]...\n\n${tail}`;
}

function addUsage(base, delta) {
  return {
    inputTokens: Number(base?.inputTokens || 0) + Number(delta?.inputTokens || 0),
    outputTokens: Number(base?.outputTokens || 0) + Number(delta?.outputTokens || 0),
    cacheReadTokens: Number(base?.cacheReadTokens || 0) + Number(delta?.cacheReadTokens || 0),
    totalTokens: Number(base?.totalTokens || 0) + Number(delta?.totalTokens || 0),
    steps: Number(base?.steps || 0) + Number(delta?.steps || 0)
  };
}

function formatCompactNum(n) {
  const num = Number(n || 0);
  if (num < 1000) return String(Math.round(num));
  return `${(num / 1000).toFixed(num >= 100000 ? 0 : 1)}k`;
}

// DSH reports inputTokens as uncached new input; cacheReadTokens is the cached part.
function formatUsage(u) {
  const total = Number(u?.totalTokens || 0);
  if (total === 0) return '0 tok';
  const inp = Number(u?.inputTokens || 0);
  const cached = Number(u?.cacheReadTokens || 0);
  const out = Number(u?.outputTokens || 0);
  return `${formatCompactNum(total)} tok (new ${formatCompactNum(inp)}, cached ${formatCompactNum(cached)}, out ${formatCompactNum(out)})`;
}

function runSingleDsh({
  dshBin,
  prompt,
  cwd,
  mode = 'read-only',
  sessionId = '',
  patches = [],
  addDirs = [],
  timeoutSec = 300,
  maxChars = 4000,
  label = 'task',
  onProgress = null
}) {
  return new Promise((resolvePromise) => {
    const args = ['--profile', 'headless'];
    for (const p of patches) args.push('--patch', p);
    args.push('--permission-mode', mode, '--approval-policy', 'never', '--json');
    if (sessionId) args.push('--session-id', sessionId);
    for (const d of addDirs) args.push('--add-dir', resolve(d));
    args.push('-');

    const startMs = Date.now();
    const auth = resolveAuthConfig(DSH_HOME);
    const env = { ...process.env };
    if (auth.mode === 'api') {
      if (auth.provider === 'opencode-go') {
        env.OPENCODE_API_KEY = auth.apiKey;
        delete env.DEEPSEEK_API_KEY;
        delete env.DEEPSEEK_BASE_URL;
      } else {
        env.DEEPSEEK_API_KEY = auth.apiKey;
        if (auth.baseUrl) env.DEEPSEEK_BASE_URL = auth.baseUrl;
        else delete env.DEEPSEEK_BASE_URL;
      }
    }
    const redact = value => redactCredentials(value, auth.mode === 'api' ? [auth.apiKey] : []);
    const child = spawn(dshBin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });

    let rawStdout = '';
    let lineBuf = '';
    let finalText = '';
    let textChunks = [];
    let resolvedSessionId = sessionId || '';
    let finalError = '';
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, steps: 0 };
    let stderr = '';
    let timedOut = false;

    const timer = timeoutSec > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 3000).unref();
        }, timeoutSec * 1000)
      : null;

    function handleJsonLine(line) {
      const s = line.trim();
      if (!s) return;
      let ev;
      try { ev = JSON.parse(s); } catch { return; }
      if (ev.type === 'session' && ev.sessionId) {
        resolvedSessionId = redact(ev.sessionId);
        if (onProgress) onProgress({ sessionId: resolvedSessionId, usage: { ...usage } });
      } else if (ev.type === 'text' && typeof ev.text === 'string') {
        textChunks.push(ev.text);
      } else if (ev.type === 'status' && ev.phase === 'step_end' && ev.usage) {
        usage.inputTokens += Number(ev.usage.inputTokens || 0);
        usage.outputTokens += Number(ev.usage.outputTokens || 0);
        usage.cacheReadTokens += Number(ev.usage.cacheReadTokens || 0);
        usage.totalTokens += Number(ev.usage.totalTokens || 0);
        usage.steps += 1;
        if (onProgress) onProgress({ sessionId: resolvedSessionId, usage: { ...usage } });
      } else if (ev.type === 'final') {
        if (ev.sessionId) resolvedSessionId = redact(ev.sessionId);
        if (typeof ev.text === 'string') finalText = ev.text;
        if (ev.reason?.kind === 'error') finalError = ev.reason?.error?.message || 'dsh returned error';
      }
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const MAX_RAW_STDOUT = 256 * 1024;
    child.stdout.on('data', (chunk) => {
      if (rawStdout.length < MAX_RAW_STDOUT) {
        rawStdout += chunk.slice(0, MAX_RAW_STDOUT - rawStdout.length);
      }
      lineBuf += chunk;
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        handleJsonLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ exitCode: 1, elapsedSec: ((Date.now() - startMs) / 1000).toFixed(1), stdout: '', stderrTail: redact(err.message || err), sessionId: resolvedSessionId, usage, timedOut: false });
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (lineBuf.trim()) handleJsonLine(lineBuf);
      const errLines = stderr.trim().split('\n').filter(Boolean);
      if (finalError) errLines.push(finalError);
      const outputText = redact(finalText || textChunks.join('') || (code === 0 ? '' : rawStdout));
      const effectiveCode = timedOut ? 124 : (finalError && (code ?? 0) === 0 ? 1 : (code ?? 1));
      const classified = classifyWorkerOutput(outputText);
      const blocked = effectiveCode === 0 && !timedOut ? classified : { blocked: false };
      resolvePromise({
        blocked: blocked.blocked,
        blockedReason: blocked.blockedReason,
        receipt: classified.receipt,
        receiptOutcome: classified.outcome,
        exitCode: blocked.blocked ? (blocked.blockedReason === 'nested_sandbox' ? 71 : 3) : effectiveCode,
        elapsedSec: ((Date.now() - startMs) / 1000).toFixed(1),
        stdout: truncateText(redact(outputText), maxChars, label),
        stderrTail: redact(errLines.slice(-18).join('\n')),
        sessionId: resolvedSessionId,
        usage,
        timedOut
      });
    });

    child.stdin.write(prompt.endsWith('\n') ? prompt : `${prompt}\n`);
    child.stdin.end();
  });
}

function recordWorkerCompletion(worker, result) {
  worker.receipt = result.receipt || classifyWorkerOutput('').receipt;
  worker.receiptOutcome = result.receiptOutcome || 'missing';
  worker.completionSnapshot = null;
  worker.previewSnapshot = null;
  let snapshotFailed = false;
  if (worker.workspace === 'share') {
    try {
      worker.completionSnapshot = captureSnapshotMeta(buildWorktreeSnapshot(worker.worktreePath, worker.baseSha, { maxUntrackedBytes: Infinity }), worker.runAttempt || 0);
    } catch { snapshotFailed = true; }
  }
  const completion = evaluateWorkerCompletion(worker);
  worker.landEligible = completion.eligible && !snapshotFailed;
  worker.landBlockReasons = [...completion.reasons];
  if (snapshotFailed && !worker.landBlockReasons.includes('snapshot_capture_failed')) worker.landBlockReasons.push('snapshot_capture_failed');
}

// Shared add/wake worker-run tail: persist the redacted output, persist the
// completion receipt/snapshot and gate, then save state and post the compact
// report. Callers own the usage merge: add stores per-run usage, wake accumulates.
function finalizeSwarmWorkerRun(ctx, worker, res, { usage, diffCwd }) {
  worker.sessionId = res.sessionId || worker.sessionId;
  worker.usage = usage;
  worker.state = res.blocked ? 'blocked' : (res.exitCode === 0 ? 'waiting' : 'failed');
  if (res.blocked) worker.blockedReason = res.blockedReason; else delete worker.blockedReason;
  worker.pid = null;
  worker.elapsedSec = res.elapsedSec;
  worker.finishedAt = Date.now();
  persistWorkerOutput(ctx.dir, worker, res);
  recordWorkerCompletion(worker, res);
  const diff = worker.workspace === 'share' ? getGitDiffStat(diffCwd) : { diffStat: '', diffStatSummary: '' };
  worker.diffStat = diff.diffStat;
  saveSwarmWorker(ctx.file, worker.name, worker);
  postToBoard(ctx.boardFile, worker.name, compactWorkerResult(worker, res, diff.diffStatSummary));
  return diff;
}

// Batch entry lines shared by add and wake. Add includes tier/effort and
// workspace in the per-worker header; wake's batch header carries run context.
function buildSwarmResultLines(results, { includeRunMeta = false } = {}) {
  let anyFailed = false;
  const lines = [];
  for (const r of results) {
    const ok = r.exitCode === 0;
    if (!ok) anyFailed = true;
    const meta = includeRunMeta
      ? `(${r.tier}/${r.effort}, ${r.workspace}, ${r.elapsedSec}s, ${formatUsage(r.usage)})`
      : `(${r.elapsedSec}s, ${formatUsage(r.usage)})`;
    lines.push(`\n### [${ok ? 'WAITING' : `${r.blocked ? 'BLOCKED' : 'FAIL'}(${r.exitCode})`}] @${r.name} ${meta}`);
    if (r.stdout) lines.push(r.stdout);
    lines.push(outputReference(r));
    if (r.workspace === 'share' && !r.landEligible) lines.push(`Gate: INELIGIBLE (${r.landBlockReasons.join(', ')})`);
    if (r.diffStat) lines.push(`\n**Worktree diff:**\n\`\`\`\n${r.diffStat}\n\`\`\``);
    if (!ok && r.stderrTail) lines.push(`\n**Stderr:**\n\`\`\`\n${r.stderrTail}\n\`\`\``);
  }
  return { lines, anyFailed };
}

// --- Swarm storage helpers ---------------------------------------------------

function nowIso() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function getSwarmDir(swarmId) {
  return join(SWARMS_DIR, swarmId);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function loadCurrentSwarm(explicitId = '', explicitConvId = '', cwd = process.cwd()) {
  const context = resolveAgContext(explicitConvId);
  const conv = context.conversationId;
  const read = (id) => {
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) return null;
    try { const dir = getSwarmDir(id), file = join(dir, 'swarm.json'); const data = JSON.parse(readFileSync(file, 'utf8')); return { dir, file, data, boardFile: data.boardFile || join(dir, 'board.md') }; } catch { return null; }
  };
  if (explicitId) { const found = read(explicitId); if (!found) throw new Error(`Swarm "${explicitId}" not found.`); if (explicitConvId && (found.data.conversationId || found.data.rootConversationId) && ![found.data.conversationId, found.data.rootConversationId].includes(explicitConvId)) throw new Error('Swarm belongs to another conversation.'); return found; }
  if (conv) {
    let indexed;
    try { indexed = read(JSON.parse(readFileSync(join(SWARMS_DIR, 'by-conversation', `${encodeURIComponent(conv)}.json`), 'utf8')).swarmId); } catch {}
    if (indexed && (indexed.data.conversationId === conv || indexed.data.rootConversationId === conv)) return indexed;
    let matches = [];
    try { matches = readdirSync(SWARMS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => read(d.name)).filter(x => x && (x.data.conversationId === conv || x.data.rootConversationId === conv)); } catch {}
    matches.sort((a, b) => (b.data.updatedAt || 0) - (a.data.updatedAt || 0));
    if (matches.length) return matches[0];
  }
  let current;
  try { current = read(JSON.parse(readFileSync(CURRENT_SWARM_FILE, 'utf8')).swarmId); } catch {}
  if (current && (!conv || (!current.data.conversationId && !current.data.rootConversationId && resolve(current.data.cwd || '.') === resolve(cwd)))) return current;
  throw new Error('No swarm for this conversation. Run `swarm init` or pass `--swarm`.');
}

function writeSwarm(file, data) {
  data.updatedAt = Date.now();
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8'); renameSync(tmp, file); }
  finally { rmSync(tmp, { force: true }); }
}
function saveSwarmWorker(file, name, workerData) {
  withDirLock(`${file}.lock`, () => {
    const latest = JSON.parse(readFileSync(file, 'utf8'));
    latest.workers = latest.workers || {};
    if (workerData.__replaceExecution && (latest.workers[name]?.executionId || null) !== workerData.__expectedExecution) throw new Error('Worker changed during dispatch.');
    if (workerData.executionId && latest.workers[name]?.executionId && workerData.executionId !== latest.workers[name].executionId && !workerData.__replaceExecution) return;
    if (workerData.__replaceExecution) { workerData = { ...workerData }; delete workerData.__replaceExecution; delete workerData.__expectedExecution; }
    latest.workers[name] = { ...(latest.workers[name] || {}), ...workerData };
    summarizeVerification(latest);
    writeSwarm(file, latest);
  });
}
function postToBoard(boardFile, author, text) {
  const body = redactCredentials(text).trim();
  if (!body) return;
  withDirLock(`${boardFile}.lock`, () => appendFileSync(boardFile, `\n### [${nowIso()}] @${author}\n${body}\n`, 'utf8'));
}
function splitBoardEntries(content) {
  const text = String(content || '');
  const starts = [];
  const re = /(?:^|\n)### \[/g;
  let match;
  while ((match = re.exec(text)) !== null) starts.push(match.index + (text[match.index] === '\n' ? 1 : 0));
  return starts.map((start, i) => text.slice(start, i + 1 < starts.length ? starts[i + 1] : text.length).trim());
}
function recentBoardTail(content, maxEntries = 3) {
  const entries = splitBoardEntries(content);
  if (!entries.length) return String(content || '').trim();
  const recent = entries.slice(-maxEntries);
  const older = entries.length - recent.length;
  return `${older > 0 ? `(+${older} older entries)\n\n` : ''}${recent.join('\n\n')}`;
}

function git(cwd, args, options = {}) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], ...options });
}
function gitText(cwd, args, options = {}) { return git(cwd, args, { ...options, encoding: 'utf8' }).trim(); }
function nulList(value) { return value.toString('utf8').split('\0').filter(Boolean); }
function buildWorktreeSnapshot(worktreePath, baseSha, { maxUntrackedBytes = 5 * 1024 * 1024 } = {}) {
  if (!baseSha) throw new Error('Missing baseSha; cannot safely snapshot this worktree.');
  let sparse = '';
  try { sparse = gitText(worktreePath, ['config', '--bool', 'core.sparseCheckout']); } catch {}
  if (sparse === 'true') throw new Error('Sparse checkout is not supported.');
  const submodules = gitText(worktreePath, ['submodule', 'status', '--recursive']);
  if (submodules.split('\n').some(line => /^[+-U]/.test(line))) throw new Error('Uninitialized or changed submodule; snapshot refused.');
  const subStatus = gitText(worktreePath, ['status', '--porcelain=v2', '--ignore-submodules=none']);
  if (subStatus.split('\n').some(line => /^[12] \S+ S(?!\.\.\.)\S{3}/.test(line))) throw new Error('Dirty submodule; snapshot refused.');
  const sourceHead = gitText(worktreePath, ['rev-parse', 'HEAD']);
  const commitsAhead = Number(gitText(worktreePath, ['rev-list', '--count', `${baseSha}..HEAD`]));
  const tmpIndex = join(tmpdir(), `dsh-index-${process.pid}-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  try {
    git(worktreePath, ['read-tree', baseSha], { env });
    const untrackedFiles = nulList(git(worktreePath, ['ls-files', '-z', '--others', '--exclude-standard'], { env, maxBuffer: 64 * 1024 * 1024 }));
    for (const path of untrackedFiles) {
      const stat = lstatSync(join(worktreePath, path));
      if (stat.isFile() && stat.size > maxUntrackedBytes) throw new Error(`New file exceeds size limit: ${path} (${stat.size} bytes); use --allow-large.`);
    }
    for (let i = 0; i < untrackedFiles.length; i += 200) git(worktreePath, ['add', '-N', '--', ...untrackedFiles.slice(i, i + 200)], { env });
    const patchBuffer = git(worktreePath, ['-c', 'diff.relative=false', 'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', baseSha, '--'], { env, maxBuffer: 64 * 1024 * 1024 });
    const touchedPaths = nulList(git(worktreePath, ['-c', 'diff.relative=false', 'diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', baseSha, '--'], { env, maxBuffer: 64 * 1024 * 1024 }));
    return { baseSha, sourceHead, commitsAhead, untrackedFiles, touchedPaths, patchBuffer, patchSha256: createHash('sha256').update(patchBuffer).digest('hex'), isEmpty: patchBuffer.length === 0 };
  } finally { rmSync(tmpIndex, { force: true }); rmSync(`${tmpIndex}.lock`, { force: true }); }
}
function receiptMatches(w, s) { const r = w.landReceipt; return r?.state === 'applied' && r.baseSha === s.baseSha && r.sourceHead === s.sourceHead && r.patchSha256 === s.patchSha256; }
function statusPaths(cwd) {
  const parts = nulList(git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']));
  const paths = [];
  for (let i = 0; i < parts.length; i++) { const item = parts[i]; paths.push(item.slice(3)); if (/[RC]/.test(item.slice(0, 2)) && i + 1 < parts.length) paths.push(parts[++i]); }
  return paths;
}
function pathsOverlap(a, b) { return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`); }
function worktreeAge(at) { const m = Math.max(0, Math.floor((Date.now() - at) / 60000)); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h`; }
function landLockPath(repoRoot) {
  return join(resolve(repoRoot, gitText(repoRoot, ['rev-parse', '--git-common-dir'])), 'swarm-land.lock');
}

function readInput(inputFile) {
  if (inputFile === '-' && process.stdin.isTTY === true) throw new Error('Cannot read input from a terminal; provide a file or pipe input via stdin.');
  return inputFile === '-' ? readFileSync(0, 'utf8') : readFileSync(resolve(inputFile), 'utf8');
}

const SINGLE_VALUE_OPTIONS = new Set(['--cwd', '--mode', '--permission-mode', '--tier', '--model-tier', '--effort', '--reasoning-effort', '--session-id', '--conversation', '--timeout', '--max-chars', '--patch', '--add-dir']);
const SWARM_VALUE_OPTIONS = new Set(['--cwd', '--swarm', '--conversation', '--title', '--goal', '--name', '--author', '--message', '-m', '--concurrency', '-c', '--timeout', '--max-chars', '--board', '--expected-patch-sha256', '--max-age-hours', '--contract', '--check', '--worker', '--supersedes', '--verifier', '--decision']);

function hasOptionHelp(args, valueOptions) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help' || args[i] === '-h') return true;
    if (valueOptions.has(args[i])) i++;
  }
  return false;
}

function requireOptionValue(args, index) {
  const value = args[index + 1];
  if (value === undefined) throw new Error(`Missing value for option: ${args[index]}`);
  return value;
}

// Parse and validate specs BEFORE creating swarm state, so bad JSON/tier/effort
// never leaves an empty shell swarm directory behind.
function parseSwarmSpecs(opts) {
  const parsed = JSON.parse(readInput(opts.inputFile).trim());
  const specs = Array.isArray(parsed) ? parsed : [parsed];
  for (const s of specs) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('Each swarm spec must be a JSON object.');
    if (Object.hasOwn(s, 'model')) throw new Error('DSH swarm does not support model overrides; see the dsh-worker skill.');
    const { tier, effort } = resolveWorkerSelection(DSH_HOME, { tier: s.tier || 'flash', effort: s.effort || 'high' });
    if (!VALID_TIERS.has(tier)) throw new Error(`Unsupported tier "${tier}". Expected: flash, pro.`);
    if (!VALID_EFFORTS.has(effort)) throw new Error(`Unsupported effort "${effort}". Expected: low, high, max.`);
  }
  return specs;
}

function initSwarm(opts) {
  const verification = opts.contract ? readContract(opts.contract) : null;
  if (verification) validateVerificationPaths(opts.cwd, verification.contract);
  mkdirSync(SWARMS_DIR, { recursive: true });
  const swarmId = opts.swarmId || `dsh-swarm-${Date.now()}`;
  if (!/^[a-zA-Z0-9_-]+$/.test(swarmId)) throw new Error('Invalid swarm ID.');
  if (existsSync(getSwarmDir(swarmId))) throw new Error(`Swarm ${swarmId} already exists.`);
  const dir = getSwarmDir(swarmId);
  mkdirSync(join(dir, 'worktrees'), { recursive: true });
  mkdirSync(join(dir, 'patches'), { recursive: true });
  const swarm = {
    swarmId,
    ...(verification ? { verification } : {}),
    ...resolveAgContext(opts.conversationId),
    engine: 'dsh',
    title: opts.title,
    goal: opts.goal,
    cwd: opts.cwd,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    workers: {},
    ...(opts.board ? { boardFile: opts.board } : {})
  };
  summarizeVerification(swarm);
  writeFileSync(join(dir, 'swarm.json'), JSON.stringify(swarm, null, 2), 'utf8');
  const boardFile = opts.board || join(dir, 'board.md');
  mkdirSync(dirname(boardFile), { recursive: true });
  withDirLock(`${boardFile}.lock`, () => {
    if (!existsSync(boardFile)) writeFileSync(boardFile, `# ${opts.title}\n\n**Goal:** ${opts.goal || '(none)'}\n**Repo:** \`${opts.cwd}\`\n`, 'utf8');
    else appendFileSync(boardFile, `\n### [${nowIso()}] @coordinator\nDSH swarm ${swarmId} joined this shared board.\n`, 'utf8');
  });
  atomicJson(CURRENT_SWARM_FILE, { swarmId });
  indexSwarm(swarm);
  return { swarmId, boardFile };
}

function advanceVerification(ctx) {
  if (!ctx.data.verification) return;
  withDirLock(`${ctx.file}.lock`, () => {
    const data = JSON.parse(readFileSync(ctx.file, 'utf8'));
    bumpVerification(data); writeSwarm(ctx.file, data); ctx.data = data;
  });
}

async function runSwarmAdd(ctx, opts, preParsedSpecs = null) {
  const specs = preParsedSpecs || parseSwarmSpecs(opts);
  const dshBin = findDshBin();
  const baseIsGit = isGitRepo(ctx.data.cwd);
  const results = new Array(specs.length);
  let cursor = 0;

  // Pre-register workers & post briefs publicly to board before launching
  const previousExecutions = Object.fromEntries(Object.entries(ctx.data.workers || {}).map(([name, w]) => [name, w.executionId || null]));
  const prepared = specs.map((s, idx) => {
    const name = String(s.name || s.id || `worker-${idx + 1}`).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const requested = { tier: s.tier || 'flash', model: s.model || '', effort: s.effort || 'high' };
    const selection = applyEffectiveModelSupport(resolveWorkerSelection(DSH_HOME, requested));
    const { tier, model = '', effort } = selection;
    emitPrefsOverrideNotice(`@${name}`, selection);
    const mode = s.mode || (s.workspace === 'share' ? 'workspace-write' : 'read-only');
    const workspace = s.workspace === 'share' && baseIsGit ? 'share' : 'inherit';
    let worktreePath = '';
    const baseSha = workspace === 'share' ? gitText(ctx.data.cwd, ['rev-parse', 'HEAD']) : null;
    if (workspace === 'share') {
      worktreePath = join(ctx.dir, 'worktrees', name);
      if (existsSync(worktreePath)) {
        const previous = ctx.data.workers[name];
        if (!previous?.baseSha) throw new Error('Existing worktree has no recorded baseline.');
        if (previous.state === 'working') throw new Error('Existing worktree has an active worker.');
        const old = buildWorktreeSnapshot(worktreePath, previous.baseSha, { maxUntrackedBytes: Infinity });
        if (!old.isEmpty || old.commitsAhead) throw new Error('Existing worktree contains unlanded changes.');
        execFileSync('git', ['worktree', 'remove', worktreePath], { cwd: ctx.data.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      }
      if (!existsSync(worktreePath)) {
        execFileSync('git', ['worktree', 'add', '--detach', worktreePath, 'HEAD'], { cwd: ctx.data.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      }
    }
    const taskCwd = worktreePath || (s.cwd ? resolve(s.cwd) : ctx.data.cwd);
    const brief = String(s.brief || s.prompt || '').trim();
    postToBoard(ctx.boardFile, 'coordinator', `@${name} (${formatWorkerSelection({ tier, model, effort })}, ${mode}, ${workspace}):\n${brief}`);
    ctx.data.workers[name] = {
      name,
      tier,
      model,
      effort,
      mode,
      workspace,
      cwd: taskCwd,
      worktreePath,
      baseSha, worktreeCreatedAt: worktreePath ? Date.now() : null, wakeCount: 0, landReceipt: null,
      executionId: randomUUID().replaceAll('-', '').slice(0, 12), outputPath: '', outputError: undefined, runAttempt: 1, receipt: null, receiptOutcome: '', completionSnapshot: null, previewSnapshot: null,
      landEligible: false, landBlockReasons: ['worker_running'],
      state: 'working',
      pid: process.pid,
      sessionId: '',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, steps: 0 },
      startedAt: Date.now(),
      updatedAt: Date.now(),
      elapsedSec: ''
    };
    return { name, tier, model, effort, mode, workspace, taskCwd, brief, addDirs: s.addDirs || [], timeout: s.timeout || opts.timeout, maxChars: s.maxChars || opts.maxChars };
  });
  const newWorkers = Object.fromEntries(prepared.map(p => [p.name, ctx.data.workers[p.name]]));
  advanceVerification(ctx);
  Object.assign(ctx.data.workers, newWorkers);
  for (const p of prepared) saveSwarmWorker(ctx.file, p.name, { ...ctx.data.workers[p.name], __replaceExecution: true, __expectedExecution: previousExecutions[p.name] || null });

  async function runWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= prepared.length) break;
      const w = prepared[idx];
      const patches = resolvePatches([], w.effort, w.tier, w.model);
      const prompt = [
        `You are Swarm member @${w.name} (model: ${w.tier}/${w.effort}, cwd: ${w.taskCwd}).`,
        ...(ctx.data.goal ? [`Overall goal: ${ctx.data.goal}`] : []),
        `Shared board: ${ctx.boardFile} (read on demand ONLY if you need contracts posted by other members; your final report is posted to the board automatically).`,
        `--- Task ---`,
        w.brief,
        `--- Reporting Requirements ---`,
        ...SWARM_RECEIPT_PROMPT_LINES
      ].join('\n');

      const addDirs = [...new Set([...w.addDirs, dirname(ctx.boardFile), ...(w.mode !== 'read-only' ? [ctx.dir] : [])].map(d => resolve(d)))];

      const res = await runSingleDsh({
        dshBin,
        prompt,
        cwd: w.taskCwd,
        mode: w.mode,
        patches,
        addDirs,
        timeoutSec: w.timeout,
        maxChars: Infinity,
        label: w.name,
        onProgress: ({ sessionId, usage }) => {
          const cur = ctx.data.workers[w.name];
          if (cur) {
            cur.sessionId = sessionId || cur.sessionId;
            cur.usage = usage;
            cur.updatedAt = Date.now();
            saveSwarmWorker(ctx.file, w.name, cur);
          }
        }
      });

      const cur = ctx.data.workers[w.name];
      const diff = finalizeSwarmWorkerRun(ctx, cur, res, { usage: res.usage, diffCwd: w.taskCwd });
      results[idx] = { ...w, ...res, diffStatSummary: diff.diffStatSummary, diffStat: cur.diffStat, sessionId: cur.sessionId, landEligible: cur.landEligible, landBlockReasons: cur.landBlockReasons };
    }
  }

  const count = Math.min(opts.concurrency, prepared.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));

  const { lines, anyFailed } = buildSwarmResultLines(results, { includeRunMeta: true });
  return { results, count, anyFailed, lines };
}

function killSwarmWorkers(ctx, { all = false, name = '', force = false }) {
  const names = all ? Object.keys(ctx.data.workers) : [name];
  let failed = false;
  const killed = [];
  for (const n of names) {
    const w = ctx.data.workers[n];
    if (!w) { console.error(`Worker @${n} not found.`); failed = true; continue; }
    try {
      if (w.workspace === 'share' && w.worktreePath && existsSync(w.worktreePath)) {
        if (!force) {
          const snap = buildWorktreeSnapshot(w.worktreePath, w.baseSha, { maxUntrackedBytes: Infinity });
          if (!(snap.isEmpty && snap.commitsAhead === 0 && snap.untrackedFiles.length === 0) && !receiptMatches(w, snap)) throw new Error(`unlanded or changed work (ahead=${snap.commitsAhead}, new=${snap.untrackedFiles.length}); land it or use --force`);
        }
        git(ctx.data.cwd, ['worktree', 'remove', '--force', w.worktreePath]);
      }
      w.state = 'killed'; w.pid = null; w.finishedAt = Date.now();
      saveSwarmWorker(ctx.file, n, w); killed.push(n);
    } catch (e) { console.error(`Refused to kill @${n}: ${e.message}`); failed = true; }
  }
  return { killed, failed };
}

function cleanupWorktreeAfterLand(ctx, w, repoRoot) {
  try {
    if (!w.worktreePath || !existsSync(w.worktreePath)) return { ok: true };
    const snap = buildWorktreeSnapshot(w.worktreePath, w.baseSha, { maxUntrackedBytes: Infinity });
    const empty = snap.isEmpty && snap.commitsAhead === 0 && snap.untrackedFiles.length === 0;
    if (!empty && !receiptMatches(w, snap)) throw new Error('worktree still has unlanded changes or commits');
    git(repoRoot, ['worktree', 'remove', '--force', w.worktreePath], { stdio: ['ignore', 'ignore', 'pipe'] });
    w.state = 'killed';
    w.pid = null;
    w.finishedAt = Date.now();
    saveSwarmWorker(ctx.file, w.name, w);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

// --- Swarm subcommands -------------------------------------------------------

function parseSwarmOptions(argv, action) {
  const opts = {
    cwd: process.cwd(),
    swarmId: '',
    title: 'DSH Swarm',
    goal: '',
    name: '',
    author: 'coordinator',
    message: '',
    concurrency: 3,
    timeout: 300,
    maxChars: 4000,
    autoKill: false,
    apply: false,
    killAfterLand: false,
    expectedPatchSha256: '',
    hasExpectedPatchSha256: false,
    allowUnverified: false,
    all: false,
    inputFile: '-'
  };

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (['--contract', '--check', '--worker', '--supersedes', '--verifier', '--decision'].includes(a) && (!argv[i + 1] || argv[i + 1].startsWith('-'))) throw new Error(`${a} requires a value.`);
    if (SWARM_VALUE_OPTIONS.has(a)) requireOptionValue(argv, i);
    if (a === '--model' || a.startsWith('--model=')) throw new Error('DSH has no direct --model support; see the dsh-worker skill for patch limitations.');
    if (a === '--cwd') opts.cwd = resolve(argv[++i]);
    else if (a === '--swarm') opts.swarmId = argv[++i];
    else if (a === '--contract') opts.contract = argv[++i];
    else if (a === '--check') opts.check = argv[++i];
    else if (a === '--worker') opts.worker = argv[++i];
    else if (a === '--supersedes') opts.supersedes = argv[++i];
    else if (a === '--verifier') opts.verifier = argv[++i];
    else if (a === '--decision') opts.decision = argv[++i];
    else if (a === '--approve-manual') opts.approveManual = true;
    else if (a === '--conversation') opts.conversationId = argv[++i];
    else if (a === '--title') opts.title = argv[++i];
    else if (a === '--goal') opts.goal = argv[++i];
    else if (a === '--name') opts.name = argv[++i];
    else if (a === '--author') opts.author = argv[++i];
    else if (a === '--message' || a === '-m') opts.message = argv[++i];
    else if (a === '--concurrency' || a === '-c') opts.concurrency = Math.max(1, Number(argv[++i]) || 3);
    else if (a === '--timeout') opts.timeout = Number(argv[++i]) || 300;
    else if (a === '--max-chars') opts.maxChars = Number(argv[++i]) || 4000;
    else if (a === '--auto-kill') opts.autoKill = true;
    else if (a === '--apply') opts.apply = true;
    else if (a === '--kill') opts.killAfterLand = true;
    else if (a === '--board') opts.board = resolve(argv[++i]);
    else if (a === '--allow-drift') opts.allowDrift = true;
    else if (a === '--allow-large') opts.allowLarge = true;
    else if (a.startsWith('--expected-patch-sha256=')) { opts.hasExpectedPatchSha256 = true; opts.expectedPatchSha256 = a.slice('--expected-patch-sha256='.length); }
    else if (a === '--expected-patch-sha256') { opts.hasExpectedPatchSha256 = true; opts.expectedPatchSha256 = argv[++i]; }
    else if (a === '--allow-unverified') opts.allowUnverified = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--fresh') opts.fresh = true;
    else if (a === '--stale') opts.stale = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--max-age-hours') opts.maxAgeHours = Number(argv[++i]);
    else if (a === '--all') opts.all = true;
    else if (a === '-' || !a.startsWith('-')) opts.inputFile = a;
    else if (action === 'land') throw new Error(`Unknown option for swarm land: ${a}`);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function loadSwarmContext(action, opts) {
  const ctx = action === 'prune' && !opts.swarmId ? null : loadCurrentSwarm(opts.swarmId, opts.conversationId, opts.cwd);
  if (ctx && ['add', 'wake', 'post', 'land'].includes(action)) {
    const ag = resolveAgContext(opts.conversationId);
    if (!ctx.data.conversationId && ag.conversationId) {
      withDirLock(`${ctx.file}.lock`, () => {
        const latest = JSON.parse(readFileSync(ctx.file, 'utf8'));
        if (!latest.conversationId) { Object.assign(latest, ag); writeSwarm(ctx.file, latest); }
        ctx.data = latest;
      });
    }
    indexSwarm(ctx.data);
  }
  return ctx;
}

async function handleSwarmRun(opts) {
  // Parse/validate first: invalid JSON, tier or effort must not create a swarm dir.
  const specs = parseSwarmSpecs(opts);
  const { swarmId, boardFile } = initSwarm(opts);
  const ctx = loadCurrentSwarm(swarmId, opts.conversationId, opts.cwd);
  const out = await runSwarmAdd(ctx, opts, specs);
  const header = [`## DSH Swarm Run: ${swarmId} (${out.results.length} workers, concurrency=${out.count})`, `Board: ${boardFile}`];
  if (opts.autoKill) {
    const clean = killSwarmWorkers(ctx, { all: true, force: false });
    header.push(`Cleanup: ${clean.killed.length ? `killed ${clean.killed.join(', ')}` : 'none'}${clean.failed ? ' (dirty/unlanded worktrees preserved)' : ''}`);
  }
  console.log(renderSwarmBatch([...header, ...out.lines].join('\n'), out.results, ctx, header.join('\n')));
  if (out.anyFailed) process.exit(1);
}

function handleSwarmPost(ctx, opts) {
  const msg = opts.message || readInput(opts.inputFile);
  postToBoard(ctx.boardFile, opts.author, msg);
  withDirLock(`${ctx.file}.lock`, () => { const latest = JSON.parse(readFileSync(ctx.file, 'utf8')); writeSwarm(ctx.file, latest); });
  console.log(`Posted to ${ctx.boardFile}`);
}

function handleSwarmStatus(ctx, opts) {
  const wList = Object.values(ctx.data.workers);
  const lines = [
    `## Swarm: ${ctx.data.title} (${ctx.data.swarmId})`,
    `Goal: ${ctx.data.goal || '—'}`,
    `Board: ${ctx.boardFile}`,
    `\n### Roster (${wList.length})`
  ];
  for (const w of wList) {
    let wtNote = '';
    let snap = null;
    if (!ctx.data.verification && w.workspace === 'share' && w.worktreePath && existsSync(w.worktreePath) && w.state !== 'killed') {
      try {
        snap = buildWorktreeSnapshot(w.worktreePath, w.baseSha, { maxUntrackedBytes: Infinity });
        const drift = gitText(ctx.data.cwd, ['rev-list', '--count', `${w.baseSha}..HEAD`]);
        const state = receiptMatches(w, snap) ? 'landed' : (snap.isEmpty && !snap.commitsAhead && !snap.untrackedFiles.length ? 'clean' : 'dirty');
        wtNote = ` | wt: ${state}, age=${worktreeAge(w.worktreeCreatedAt || w.startedAt)}, mainDrift=${drift}, ahead=${snap.commitsAhead}, untracked=${snap.untrackedFiles.length}`;
      } catch (e) { wtNote = ` | wt: unknown (${e.message})`; }
    }
    const wSelection = { tier: w.tier || 'flash', model: w.model || '', effort: w.effort || 'high' };
    lines.push(`- @${w.name} [${w.state}] (${formatWorkerSelection(wSelection)}, ${w.mode}, ${w.workspace}, ${formatUsage(w.usage)}${w.wakeCount > 0 ? `, wakeCount=${w.wakeCount}` : ''}${wtNote}${w.workspace === 'share' ? `, gate=${ctx.data.verification && !snap && w.state !== 'working' && w.state !== 'killed' ? 'unknown' : formatGateTag(w, snap)}` : ''})`);
  }
  const boardTail = recentBoardTail(readFileSync(ctx.boardFile, 'utf8')).replace(/^(?=### Verification\s*$|State:)/gm, '> ');
  if (ctx.data.verification) lines.push(`\n${renderVerification(ctx.data, opts.worker)}`);
  lines.push(`\n### Board (recent)\n${boardTail}`);
  console.log(lines.join('\n'));
}

async function handleSwarmAdd(ctx, opts) {
  const out = await runSwarmAdd(ctx, opts);
  console.log(renderSwarmBatch([`## DSH Swarm Add (${out.results.length} workers, concurrency=${out.count})`, ...out.lines].join('\n'), out.results, ctx));
  if (out.anyFailed) process.exit(1);
}

async function handleSwarmWake(ctx, opts) {
  const dshBin = findDshBin();
  let targets = [];
  if (opts.name) {
    const msg = opts.message || readInput(opts.inputFile).trim();
    targets = [{ name: opts.name, message: msg, fresh: opts.fresh }];
  } else {
    const parsed = JSON.parse(readInput(opts.inputFile).trim());
    targets = Array.isArray(parsed) ? parsed : [parsed];
  }

  for (const t of targets) {
    if (t && Object.hasOwn(t, 'model')) throw new Error('DSH swarm does not support model overrides; see the dsh-worker skill.');
  }
  if (targets.length && targets.every(t => t && typeof t === 'object' && t.name && ctx.data.workers[t.name] && ctx.data.workers[t.name].state !== 'killed')) advanceVerification(ctx);
  const results = new Array(targets.length);
  let cursor = 0;

  async function wakeWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= targets.length) break;
      const t = targets[idx];
      const w = ctx.data.workers[t.name];
      if (!w || w.state === 'killed') {
        results[idx] = { name: t.name, exitCode: 1, elapsedSec: '0.0', stdout: '', stderrTail: `Worker @${t.name} not found or already killed.` };
        continue;
      }
      const fresh = Boolean(opts.fresh || t.fresh);
      if (fresh) w.sessionId = '';
      w.wakeCount = (w.wakeCount || 0) + 1;
      if (w.wakeCount >= 2 && !fresh) console.error(`@${w.name}: consider recording a summary or using --fresh.`);
      const auth = resolveAuthConfig(DSH_HOME);
      const requested = applyEffectiveModelSupport({ tier: t.tier || w.tier, model: t.model || w.model || '', effort: t.effort || w.effort }, auth);
      const selection = applyEffectiveModelSupport(resolveWorkerSelection(DSH_HOME, requested), auth);
      const { tier, model = '', effort } = selection;
      emitPrefsOverrideNotice(`@${w.name}`, selection);
      const prevUsage = w.usage || {};
      w.tier = tier;
      w.model = model;
      w.effort = effort;
      const startWake = () => {
        const latestWorker = JSON.parse(readFileSync(ctx.file, 'utf8')).workers[w.name];
        if (!latestWorker || latestWorker.state === 'killed' || latestWorker.state === 'working') throw new Error(`Worker @${w.name} is no longer available for wake.`);
        w.executionId = latestWorker.executionId || randomUUID().replaceAll('-', '').slice(0, 12);
        w.outputPath = '';
        w.outputError = undefined;
        w.runAttempt = latestWorker.runAttempt;
        w.landReceipt = latestWorker.landReceipt;
        w.state = 'working';
        w.runAttempt = Number(w.runAttempt || 0) + 1;
        w.receipt = null;
        w.receiptOutcome = '';
        w.completionSnapshot = null;
        w.previewSnapshot = null;
        w.landEligible = false;
        w.landBlockReasons = ['worker_running'];
        w.pid = process.pid;
        w.startedAt = Date.now();
        w.updatedAt = Date.now();
        saveSwarmWorker(ctx.file, w.name, w);
      };
      if (w.workspace === 'share') {
        const repoRoot = gitText(ctx.data.cwd, ['rev-parse', '--show-toplevel']);
        const landLock = join(resolve(repoRoot, gitText(repoRoot, ['rev-parse', '--git-common-dir'])), 'swarm-land.lock');
        withDirLock(landLock, startWake);
      } else startWake();

      postToBoard(ctx.boardFile, 'coordinator', `@${w.name} (${formatWorkerSelection({ tier, model, effort })}): ${t.message}`);
      const patches = resolvePatches([], effort, tier, model);
      const prompt = [
        `Coordinator woke @${w.name} (re-read shared board ${ctx.boardFile} on demand ONLY if you need updated cross-member contracts):`,
        t.message,
        ...SWARM_RECEIPT_PROMPT_LINES
      ].join('\n');

      const res = await runSingleDsh({
        dshBin,
        prompt,
        cwd: w.cwd,
        mode: w.mode,
        sessionId: w.sessionId,
        patches,
        addDirs: [...new Set([dirname(ctx.boardFile), ...(w.mode !== 'read-only' ? [ctx.dir] : [])])],
        timeoutSec: t.timeout || opts.timeout,
        maxChars: Infinity,
        label: w.name,
        onProgress: ({ sessionId, usage }) => {
          w.sessionId = sessionId || w.sessionId;
          w.usage = addUsage(prevUsage, usage);
          w.updatedAt = Date.now();
          saveSwarmWorker(ctx.file, w.name, w);
        }
      });

      const diff = finalizeSwarmWorkerRun(ctx, w, res, { usage: addUsage(prevUsage, res.usage), diffCwd: w.cwd });
      results[idx] = { name: w.name, tier, effort, ...res, diffStatSummary: diff.diffStatSummary, diffStat: w.diffStat, workspace: w.workspace, landEligible: w.landEligible, landBlockReasons: w.landBlockReasons };
    }
  }

  await Promise.all(Array.from({ length: Math.min(opts.concurrency, targets.length) }, () => wakeWorker()));
  const batch = buildSwarmResultLines(results);
  const lines = [`## DSH Swarm Wake (${results.length} workers)`, ...batch.lines];
  console.log(renderSwarmBatch(lines.join('\n'), results, ctx));
  if (batch.anyFailed) process.exit(1);
}

function handleSwarmLand(ctx, opts) {
  const expectedSha = String(opts.expectedPatchSha256 || '').trim().toLowerCase();
  if (opts.hasExpectedPatchSha256 && !/^[0-9a-f]{64}$/.test(expectedSha)) throw new Error('Invalid --expected-patch-sha256 value.');
  if (opts.killAfterLand && !opts.apply) throw new Error('--kill requires --apply');
  const repoRoot = gitText(ctx.data.cwd, ['rev-parse', '--show-toplevel']);
  let w = ctx.data.workers[opts.name];
  if (!w || w.state === 'killed' || !w.worktreePath || !existsSync(w.worktreePath)) throw new Error(`Worker @${opts.name} has no active share worktree.`);
  const patchFile = join(ctx.dir, 'patches', `${w.name}.patch`);
  if (!opts.apply) {
    const snapshot = buildWorktreeSnapshot(w.worktreePath, w.baseSha, { maxUntrackedBytes: opts.allowLarge ? Infinity : 5 * 1024 * 1024 });
    mkdirSync(dirname(patchFile), { recursive: true });
    writeFileSync(patchFile, snapshot.patchBuffer);
    const gate = evaluateLandingGate(w, snapshot, { expectedPatchSha256: expectedSha, allowUnverified: Boolean(opts.allowUnverified) });
    const previewAttempt = Number(w.runAttempt || 0);
    const previewMeta = captureSnapshotMeta(snapshot, previewAttempt);
    withDirLock(`${ctx.file}.lock`, () => {
      const latest = JSON.parse(readFileSync(ctx.file, 'utf8'));
      const current = latest.workers[w.name];
      if (current && Number(current.runAttempt || 0) === previewAttempt && current.state !== 'working' && current.state !== 'killed') {
        current.previewSnapshot = previewMeta;
        writeSwarm(ctx.file, latest);
      }
    });
    if (!gate.ok) console.log(`Gate: BLOCKED (${gate.reasons.join(', ')})`);
    console.log(`Exported ${patchFile} (${snapshot.touchedPaths.length} files, ${snapshot.commitsAhead} commits ahead, sha256=${snapshot.patchSha256})`);
    return;
  }
  withDirLock(landLockPath(repoRoot), () => {
    const latest = JSON.parse(readFileSync(ctx.file, 'utf8'));
    const latestW = latest.workers?.[opts.name];
    if (!latestW || latestW.state === 'killed' || !latestW.worktreePath || !existsSync(latestW.worktreePath)) throw new Error(`Worker @${opts.name} has no active share worktree.`);
    w = latestW;
    const snapshot = buildWorktreeSnapshot(w.worktreePath, w.baseSha, { maxUntrackedBytes: opts.allowLarge ? Infinity : 5 * 1024 * 1024 });
    const latestAfterSnap = JSON.parse(readFileSync(ctx.file, 'utf8')).workers[w.name];
    if (!latestAfterSnap || latestAfterSnap.state === 'working' || latestAfterSnap.state === 'killed' || Number(latestAfterSnap.runAttempt || 0) !== Number(w.runAttempt || 0)) {
      throw new Error('Worker changed during landing snapshot; refusing to apply.');
    }
    const gate = evaluateLandingGate(latestW, snapshot, { expectedPatchSha256: expectedSha, allowUnverified: Boolean(opts.allowUnverified) });
    if (!gate.ok) throw new Error(gate.message);
    const targetHead = gitText(repoRoot, ['rev-parse', 'HEAD']);
    if (targetHead !== snapshot.baseSha && !opts.allowDrift) throw new Error(`Main HEAD drifted from ${snapshot.baseSha} to ${targetHead}; use --allow-drift to review and proceed.`);
    const dirty = statusPaths(repoRoot);
    const collisions = dirty.filter(p => snapshot.touchedPaths.some(t => pathsOverlap(p, t)));
    if (collisions.length) throw new Error(`Main workspace has conflicting changes: ${collisions.join(', ')}`);
    if (dirty.length) console.error(`Warning: main workspace has unrelated changes: ${dirty.join(', ')}`);
    if (snapshot.isEmpty) {
      if (snapshot.commitsAhead) throw new Error(`Snapshot is empty but ${snapshot.commitsAhead} empty or offsetting commits exist; refusing to lose history.`);
      console.log(`No changes in @${w.name} worktree.`);
      if (opts.killAfterLand) {
        const cleanKill = cleanupWorktreeAfterLand(ctx, w, repoRoot);
        if (cleanKill.ok) console.log(`Removed ${w.worktreePath}`);
        else console.log(`KILL_FAILED: ${w.worktreePath} (${cleanKill.error})`);
      }
      return;
    }
    mkdirSync(dirname(patchFile), { recursive: true });
    const applyPatchFile = `${patchFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(applyPatchFile, snapshot.patchBuffer);
    try {
      git(repoRoot, ['apply', '--check', '--whitespace=nowarn', applyPatchFile], { stdio: 'inherit' });
      w.landReceipt = { baseSha: snapshot.baseSha, sourceHead: snapshot.sourceHead, patchSha256: snapshot.patchSha256, targetHead, attempt: w.runAttempt || 0, receiptStatus: w.receipt?.status || 'MISSING', unverifiedOverride: gate.unverifiedOverride, state: 'prepared', at: Date.now() };
      saveSwarmWorker(ctx.file, w.name, { landReceipt: w.landReceipt });
      git(repoRoot, ['apply', '--whitespace=nowarn', applyPatchFile], { stdio: 'inherit' });
    } finally {
      try { rmSync(applyPatchFile, { force: true }); } catch (err) {
        console.error(`Warning: failed to remove temporary patch ${applyPatchFile}: ${err.message || err}`);
      }
    }
    if (ctx.data.verification) withDirLock(`${ctx.file}.lock`, () => { const latest = JSON.parse(readFileSync(ctx.file, 'utf8')); bumpVerification(latest); latest.verification.minInheritRevision = latest.verification.revision; summarizeVerification(latest); writeSwarm(ctx.file, latest); ctx.data = latest; });
    w.landReceipt = { ...w.landReceipt, state: 'applied', appliedAt: Date.now() };
    saveSwarmWorker(ctx.file, w.name, { landReceipt: w.landReceipt });
    postToBoard(ctx.boardFile, 'coordinator', `Landed @${w.name} patch into main workspace (${snapshot.patchSha256}).`);
    console.log(`Applied ${patchFile} cleanly into ${repoRoot}`);
    if (opts.killAfterLand) {
      const cleanKill = cleanupWorktreeAfterLand(ctx, w, repoRoot);
      if (cleanKill.ok) console.log(`Removed ${w.worktreePath}`);
      else console.log(`LANDED; KILL_FAILED: ${w.worktreePath} (${cleanKill.error})`);
    }
  });
}

function handleSwarmKill(ctx, opts) {
  const res = killSwarmWorkers(ctx, { all: opts.all, name: opts.name, force: opts.force });
  console.log(`Killed: ${res.killed.join(', ') || '(none)'}`);
  if (res.failed) process.exitCode = 1;
}

function handleSwarmPrune(opts) {
  const ids = opts.swarmId ? [opts.swarmId] : (existsSync(SWARMS_DIR) ? readdirSync(SWARMS_DIR, { withFileTypes: true }) : []).filter(d => d.isDirectory()).map(d => d.name);
  const repos = new Set();
  const maxAge = opts.maxAgeHours === undefined ? 24 : opts.maxAgeHours;
  if (!Number.isFinite(maxAge) || maxAge < 0) throw new Error('Invalid --max-age-hours.');
  let refused = false;
  for (const id of ids) {
    const dir = getSwarmDir(id), file = join(dir, 'swarm.json'), worktrees = join(dir, 'worktrees');
    if (!existsSync(file) || !existsSync(worktrees)) continue;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    for (const entry of readdirSync(worktrees, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(worktrees, entry.name);
      const w = Object.values(data.workers || {}).find(x => x.worktreePath && resolve(x.worktreePath) === resolve(path));
      const age = Date.now() - (w?.worktreeCreatedAt || lstatSync(path).mtimeMs);
      if (w && w.state !== 'killed' && !(opts.stale && age >= maxAge * 3600000 && !pidAlive(w.pid))) continue;
      if (!w) {
        console.error(`Skipping ${path}: no worker record; refusing to prune orphan worktree.`);
        refused = true; continue;
      }
      if (pidAlive(w.pid)) { console.error(`Skipping ${path}: worker PID is alive`); continue; }
      if (!w.baseSha) {
        console.error(`Skipping ${path}: worker record is missing baseSha; refusing to prune.`);
        refused = true; continue;
      }
      let base;
      try { base = gitText(data.cwd, ['rev-parse', '--verify', '--quiet', `${w.baseSha}^{commit}`]); }
      catch {
        console.error(`Skipping ${path}: invalid baseSha "${w.baseSha}"; refusing to prune.`);
        refused = true; continue;
      }
      let sourceHead;
      try { sourceHead = gitText(path, ['rev-parse', 'HEAD']); }
      catch (e) {
        console.error(`Skipping ${path}: cannot read worktree HEAD (${e.message}); refusing to prune.`);
        refused = true; continue;
      }
      if (sourceHead !== base) {
        console.error(`Skipping ${path}: worktree HEAD ${sourceHead} does not match recorded baseSha ${base}; refusing to prune.`);
        refused = true; continue;
      }
      try {
        const snap = buildWorktreeSnapshot(path, base, { maxUntrackedBytes: Infinity });
        if (!snap.isEmpty || snap.commitsAhead || snap.untrackedFiles.length || statusPaths(path).length) throw new Error('dirty or ahead/unlanded changes');
        console.log(`${opts.dryRun ? 'Would prune' : 'Pruning'} ${path}`);
        if (!opts.dryRun) { git(data.cwd, ['worktree', 'remove', path]); repos.add(data.cwd); }
      } catch (e) { console.error(`Skipping ${path}: ${e.message}`); }
    }
  }
  for (const repo of repos) { try { git(repo, ['worktree', 'prune']); } catch (e) { console.error(`worktree prune failed for ${repo}: ${e.message}`); } }
  if (refused) process.exitCode = 1;
}

async function handleSwarm(argv) {
  const SWARM_USAGE = [
    'Usage: dsh-dispatch.mjs swarm <init|add|run|wake|post|status|verify|land|kill|prune> [options]',
    '  init|run [--contract <json-file>]; status [--worker <name>]',
    '  verify --swarm <id> --check <id> [--worker <name>] [--supersedes <id>] [--approve-manual --verifier <human> [--decision pass|fail]]',
    '  land --swarm <id> --name <worker> [--apply [--kill]] [--allow-drift] [--allow-large] [--expected-patch-sha256 <64hex>] [--allow-unverified]',
    '    --kill requires --apply; after a clean land it safely removes the worker worktree.',
    '    Cleanup failure after landing prints: LANDED; KILL_FAILED: <worktreePath> (<reason>)'
  ].join('\n');
  const action = argv[0];
  if (action === '--help' || action === '-h') { console.log(SWARM_USAGE); return; }
  if (!['init', 'add', 'run', 'wake', 'post', 'status', 'verify', 'land', 'kill', 'prune'].includes(action)) {
    console.error(SWARM_USAGE);
    process.exitCode = 2;
    return;
  }
  if (hasOptionHelp(argv.slice(1), SWARM_VALUE_OPTIONS)) { console.log(SWARM_USAGE); return; }
  const opts = parseSwarmOptions(argv, action);

  if (action === 'init') {
    const { swarmId, boardFile } = initSwarm(opts);
    console.log(`Initialized DSH swarm: ${swarmId}\nBoard: ${boardFile}`);
    return;
  }
  if (action === 'run') return handleSwarmRun(opts);

  const ctx = loadSwarmContext(action, opts);
  if (action === 'verify') { verifyCheck(ctx, opts, writeSwarm); console.log('Verification recorded.'); return; }
  if (action === 'post') return handleSwarmPost(ctx, opts);
  if (action === 'status') return handleSwarmStatus(ctx, opts);
  if (action === 'add') return handleSwarmAdd(ctx, opts);
  if (action === 'wake') return handleSwarmWake(ctx, opts);
  if (action === 'land') return handleSwarmLand(ctx, opts);
  if (action === 'kill') return handleSwarmKill(ctx, opts);
  if (action === 'prune') return handleSwarmPrune(opts);

  console.error(SWARM_USAGE);
  process.exit(2);
}

// --- Legacy single mode ------------------------------------------------------

function parseSingleArgs(argv) {
  const opts = { cwd: process.cwd(), permissionMode: 'read-only', tier: 'flash', effort: '', sessionId: '', timeout: 300, maxChars: 4000, patches: [], addDirs: [], inputFile: '-' };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (SINGLE_VALUE_OPTIONS.has(a)) requireOptionValue(argv, i);
    if (a === '--cwd') opts.cwd = resolve(argv[++i]);
    else if (a === '--mode' || a === '--permission-mode') opts.permissionMode = argv[++i];
    else if (a === '--tier' || a === '--model-tier') opts.tier = argv[++i];
    else if (a === '--effort' || a === '--reasoning-effort') opts.effort = argv[++i];
    else if (a === '--session-id') opts.sessionId = argv[++i];
    else if (a === '--resume') opts.resume = true;
    else if (a === '--conversation') opts.conversationId = argv[++i];
    else if (a === '--timeout') opts.timeout = Number(argv[++i]) || 300;
    else if (a === '--max-chars') opts.maxChars = Number(argv[++i]) || 4000;
    else if (a === '--patch') opts.patches.push(argv[++i]);
    else if (a === '--add-dir') opts.addDirs.push(argv[++i]);
    else if (a === '-' || !a.startsWith('-')) opts.inputFile = a;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

async function handleSingle(opts) {
  const requested = { tier: opts.tier, effort: opts.effort };
  const selection = applyEffectiveModelSupport(resolveWorkerSelection(DSH_HOME, requested));
  Object.assign(opts, selection);
  const ag = resolveAgContext(opts.conversationId);
  if (opts.resume && !opts.sessionId) {
    let tasks = []; try { tasks = JSON.parse(readFileSync(DSH_STATE_FILE, 'utf8')).tasks || []; } catch {}
    const previous = tasks.filter(t => t.id === 'single' && (ag.conversationId ? t.conversationId === ag.conversationId : !t.conversationId && !t.rootConversationId) && t.cwd && resolve(t.cwd) === resolve(opts.cwd) && t.sessionId).sort((a, b) => (b.updatedAt || b.finishedAt || b.startedAt || 0) - (a.updatedAt || a.finishedAt || a.startedAt || 0))[0];
    if (!previous) throw new Error('No previous single session for this conversation and cwd.');
    opts.sessionId = previous.sessionId;
  }
  const dshBin = findDshBin();
  const prompt = readInput(opts.inputFile).trim();
  if (!prompt) { console.error('Empty task prompt.'); process.exit(1); }
  const patches = resolvePatches(opts.patches, opts.effort, opts.tier, opts.model);
  emitPrefsOverrideNotice('single', selection);
  const batchId = `single-${Date.now()}`;
  const runKey = `${batchId}-${Math.random().toString(36).slice(2, 6)}`;
  recordTaskState({
    batchId, runKey, id: 'single', title: prompt.split(/\r?\n/, 1)[0].slice(0, 80),
    mode: opts.permissionMode, tier: opts.tier || 'flash', model: opts.model || '', effort: opts.effort || 'high',
    cwd: opts.cwd, ...ag, pid: process.pid, sessionId: opts.sessionId, status: 'running', startedAt: Date.now()
  });
  const res = await runSingleDsh({
    dshBin, prompt, cwd: opts.cwd, mode: opts.permissionMode, sessionId: opts.sessionId,
    patches, addDirs: opts.addDirs, timeoutSec: opts.timeout, maxChars: opts.maxChars, label: 'single',
    onProgress: ({ sessionId: sid, usage }) => recordTaskState({ runKey, sessionId: sid, usage })
  });
  recordTaskState({ runKey, sessionId: res.sessionId, usage: res.usage, receipt: res.receipt, receiptOutcome: res.receiptOutcome, status: res.blocked ? 'blocked' : (res.exitCode === 0 ? 'ok' : 'fail'), blockedReason: res.blockedReason, elapsedSec: res.elapsedSec, pid: null, finishedAt: Date.now() });
  if (res.receipt?.present && !['pass', 'blocked'].includes(res.receiptOutcome)) console.error(`[receipt] outcome=${res.receiptOutcome}`);
  if (res.stdout) process.stdout.write(`${res.stdout}\n`);
  if (opts.permissionMode !== 'read-only' && isGitRepo(opts.cwd)) {
    const { status, diffStat } = getGitDiffStat(opts.cwd);
    if (status || diffStat) {
      process.stdout.write(`\n--- workspace changes (${res.elapsedSec}s) ---\n`);
      if (status) process.stdout.write(`${status}\n`);
      if (diffStat) process.stdout.write(`${diffStat}\n`);
    }
  }
  if (res.exitCode !== 0) {
    if (res.timedOut) console.error(`[dsh-worker] timed out after ${opts.timeout}s`);
    if (res.stderrTail) console.error(res.stderrTail);
    process.exit(res.exitCode);
  }
}

const sub = process.argv[2];
const SINGLE_USAGE = 'Usage: dsh-dispatch.mjs single [--cwd DIR] [--mode MODE] [--tier TIER] [--session-id ID] [options] [input]';
if (sub === 'swarm') {
  handleSwarm(process.argv.slice(3)).catch((e) => { console.error(e.message || e); process.exit(e.exitCode || 1); });
} else if (sub === 'single' && hasOptionHelp(process.argv.slice(3), SINGLE_VALUE_OPTIONS)) {
  console.log(SINGLE_USAGE);
} else if (sub === 'single') {
  try {
    handleSingle(parseSingleArgs(process.argv.slice(2))).catch((e) => { console.error(e.message || e); process.exit(1); });
  } catch (e) { console.error(e.message || e); process.exitCode = 1; }
} else if (sub === '--help' || sub === '-h') {
  console.log('Usage: dsh-dispatch.mjs <single|swarm> ...');
} else {
  console.error('Usage: dsh-dispatch.mjs <single|swarm> ...');
  process.exit(2);
}
