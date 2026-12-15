#!/usr/bin/env node
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { withDirLock } from '../lib/dir-lock.mjs';
import { readContract, validatePaths as validateVerificationPaths, render as renderVerification, verify as verifyCheck, bump as bumpVerification, summary as summarizeVerification } from '../lib/swarm-verification.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { initialContext, nextContext, singlePrompt, swarmPrompt } from '../lib/worker-prompt.mjs';
import { redactCredentials, persistWorkerOutput, compactReview, compactWorkerResult, outputReference, renderSwarmBatch, classifyWorkerOutput, captureSnapshotMeta, evaluateWorkerCompletion, evaluateLandingGate, formatGateTag } from './receipt-gate.mjs';
import { isValidModelIdentifier, resolveWorkerSelection } from '../lib/prefs.cjs';

const DEFAULT_CODEX_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const VALID_PROFILES = new Set(['default', 'luna', 'terra', 'sol']);
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex');
const SWARMS_DIR = process.env.CODEX_SWARM_ROOT ? resolve(process.env.CODEX_SWARM_ROOT) : join(CODEX_HOME, 'swarms');
const CURRENT_SWARM_FILE = join(SWARMS_DIR, 'current.json');

function findCodexBin() {
  if (process.env.CODEX_BIN && existsSync(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  try {
    const found = execFileSync('which', ['codex'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (found && existsSync(found)) return found;
  } catch { /* ignore */ }
  if (existsSync(DEFAULT_CODEX_BIN)) return DEFAULT_CODEX_BIN;
  throw new Error('Codex CLI not found.');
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

function truncateText(text, maxChars, label, receipt) {
  if (maxChars === Infinity) return String(text || '');
  const trimmed = (text || '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  const outDir = join(tmpdir(), 'codex-worker-logs');
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `${label}-${Date.now()}.txt`);
  writeFileSync(file, trimmed, 'utf8');
  const head = trimmed.slice(0, Math.floor(maxChars * 0.5));
  const tail = trimmed.slice(-Math.floor(maxChars * 0.45));
  return [...compactReview(receipt), `${head}\n\n...[truncated ${trimmed.length - maxChars} chars; full output: ${file}]...\n\n${tail}`].join('\n');
}

function ensureProfileReadable(profile) {
  if (!VALID_PROFILES.has(profile)) throw new Error(`Unsupported Codex profile "${profile}". Expected: default, luna, terra, sol.`);
  if (profile === 'default') return false;
  const cfgPath = join(CODEX_HOME, `${profile}.config.toml`);
  if (!existsSync(cfgPath)) { console.error(`Codex profile ${profile} not found; using default configuration.`); return false; }
  return true;
}

function normalizeModel(model) {
  if (model === undefined) return '';
  if (!isValidModelIdentifier(model)) {
    throw new Error('Invalid model: provide a non-empty CLI model identifier without whitespace.');
  }
  return model;
}

function modelLabel(model) { return model ? `, model=${model}` : ''; }
function effortLabel(effort) { return effort ? `, effort=${effort}` : ''; }

// Announce active sidebar selections once before launch.
function announcePrefsOverride(target, selection) {
  if (!['profile', 'model', 'reasoningEffort'].some(key => selection.overriddenByPrefs?.[key])) return;
  const base = selection.model || selection.profile || 'default';
  const effort = selection.reasoningEffort;
  process.stderr.write(`[codex-dispatch] ${target}: ${base}${effort ? '/' + effort : ''}\n`);
}

function normalizeEffort(effort) {
  if (effort === undefined || effort === null || effort === '') return '';
  const val = String(effort).trim().toLowerCase();
  if (!val) return '';
  if (!VALID_EFFORTS.has(val)) {
    throw new Error(`Unsupported reasoning effort "${effort}". Expected: low, medium, high, xhigh, max.`);
  }
  return val;
}

function formatCompactNum(n) {
  const num = Number(n || 0);
  if (num < 1000) return String(Math.round(num));
  return `${(num / 1000).toFixed(num >= 100000 ? 0 : 1)}k`;
}

function formatUsage(u) {
  const total = Number(u?.totalTokens || 0);
  if (total === 0) return '0 tok';
  const inp = Number(u?.inputTokens || 0);
  const cached = Number(u?.cachedInputTokens || 0);
  const out = Number(u?.outputTokens || 0);
  const uncached = Math.max(0, inp - cached);
  return `${formatCompactNum(total)} tok (new ${formatCompactNum(uncached)}, cached ${formatCompactNum(cached)}, out ${formatCompactNum(out)})`;
}

function addUsage(base, delta) {
  return {
    inputTokens: Number(base?.inputTokens || 0) + Number(delta?.inputTokens || 0),
    cachedInputTokens: Number(base?.cachedInputTokens || 0) + Number(delta?.cachedInputTokens || 0),
    outputTokens: Number(base?.outputTokens || 0) + Number(delta?.outputTokens || 0),
    totalTokens: Number(base?.totalTokens || 0) + Number(delta?.totalTokens || 0)
  };
}

function detectNestedSeatbelt(sandbox) {
  if (sandbox === 'danger-full-access' || (process.platform !== 'darwin' && !process.env.CODEX_SANDBOX_EXEC_BIN)) return { nested: false };
  const result = spawnSync(process.env.CODEX_SANDBOX_EXEC_BIN || '/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: 3000 });
  const detail = result.stderr || '';
  return result.status !== 0 && (result.status === 71 || /sandbox_apply|Operation not permitted/i.test(detail))
    ? { nested: true, detail } : { nested: false };
}

const detached = process.platform !== 'win32';
const running = new Set();
let interrupted = 0;

function listenForInterrupts() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(signal, () => {
      interrupted ||= code;
      process.exitCode = interrupted;
      for (const stop of running) stop();
    });
  }
}

function seconds(value, option, min) {
  const n = Number(value);
  if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(String(value)) ||
      !Number.isSafeInteger(n * 1000) || n < min) {
    throw new Error(`${option} requires ${min ? 'positive' : 'non-negative'} integer seconds.`);
  }
  return n;
}

function limits(opts, spec = {}) {
  const { timeout = opts.timeout ?? process.env.CODEX_WORKER_TIMEOUT ?? 1800,
    idleTimeout = opts.idleTimeout ?? process.env.CODEX_WORKER_IDLE_TIMEOUT ?? 0 } = spec;
  return {
    effectiveTimeoutSec: seconds(timeout, '--timeout', 1),
    effectiveIdleTimeoutSec: seconds(idleTimeout, '--idle-timeout', 0)
  };
}

function policy(value) {
  if (!['never', 'inherit'].includes(value)) throw new Error('--approval-policy requires never or inherit.');
  return value;
}

function setInput(opts, file) {
  if (!file || file.startsWith('--') || opts.inputFile !== undefined || opts.message !== undefined) throw new Error('Choose one input source: --file, positional file, - or --message.');
  opts.inputFile = file;
}

function preview(text, limit = 160) {
  return redactCredentials(String(text || '').replace(/[\p{Cc}\p{Cf}]/gu, ' ')).trim().slice(0, limit);
}

function diagnostic(result, hint, limit) {
  const { timeoutReason, elapsedSec, messages, sessionId } = result;
  const { lastActivityAt, lastActivity } = result.progress;
  const activity = lastActivityAt ? `${ageSeconds(lastActivityAt)}s ago | ${lastActivity}` : 'none';
  const header = redactCredentials(`Timeout (${timeoutReason}) after ${elapsedSec}s | last activity ${activity}\n${hint} | sessionId: ${preview(sessionId) || 'unavailable'}`);
  const cap = Math.max(0, Math.min(1500, limit));
  const size = Math.min(500, Math.max(0, Math.floor((cap - header.length) / (messages.length || 1)) - 4));
  return [header, ...messages.map(m => `  > ${preview(m, size)}`)].join('\n').slice(0, cap);
}

function ageSeconds(at) { return Math.max(0, Math.floor((Date.now() - at) / 1000)); }

// Thread counters are cumulative. A missing baseline cannot establish a delta.
function recordAttempt(worker, result) {
  const same = worker.sessionId && worker.sessionId === result.sessionId;
  const baseline = same ? worker.sessionUsage : null;
  const totals = result.usage;
  let delta = totals;
  if (same && totals) {
    const entries = Object.entries(totals).map(([key, value]) => [key, value - baseline?.[key]]);
    if (entries.every(([, n]) => Number.isSafeInteger(n) && n >= 0)) delta = Object.fromEntries(entries);
    else { delta = null; worker.usageUncertain = true; }
  }
  worker.sessionUsage = totals || baseline;
  worker.usage = delta ? addUsage(worker.usage, delta) : worker.usage;
  worker.attemptUsage = result.usage = delta;
  worker.usageAvailable = !!delta;
  worker.sessionId = result.sessionId;
  worker.timedOut = result.timedOut;
  worker.timeoutReason = result.timeoutReason;
  worker.exitCode = result.exitCode;
  worker.updatedAt = Date.now();
  if (result.progress) Object.assign(worker, result.progress);
}

function unstarted(sessionId, error = '', exitCode = interrupted || 1) {
  return { ...classifyWorkerOutput(''), receiptOutcome: 'missing', exitCode, elapsedSec: '0.0',
    stdout: '', stderrTail: redactCredentials(error), sessionId, usage: null, timedOut: false, interrupted: !!interrupted };
}

async function runSingleCodex(options) {
  const { effectiveTimeoutSec, effectiveIdleTimeoutSec, sessionId = '' } = options;
  let result;
  try { result = interrupted ? unstarted(sessionId) : await launchCodex(options); }
  catch (err) { result = unstarted(sessionId, err.message); }
  return { ...result, effectiveTimeoutSec, effectiveIdleTimeoutSec };
}

function launchCodex({
  codexBin,
  profile = 'default',
  model = '',
  reasoningEffort = '',
  sandbox = 'workspace-write',
  cwd,
  title = 'task',
  prompt,
  sessionId = '',
  skipGitCheck = false,
  effectiveTimeoutSec, effectiveIdleTimeoutSec, approvalPolicy,
  maxChars = 4000,
  label = 'task',
  onProgress = null
}) {
  return new Promise((resolvePromise) => {
    const useProfile = ensureProfileReadable(profile);
    const effort = normalizeEffort(reasoningEffort);
    const args = ['exec'];
    if (approvalPolicy !== 'inherit') args.push('-c', 'approval_policy="never"');
    if (useProfile) args.push('-p', profile);
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
    args.push('-C', cwd, '--sandbox', sandbox, '--json');
    if (skipGitCheck) args.push('--skip-git-repo-check');
    if (sessionId) {
      args.push('resume', sessionId, '-');
    } else {
      args.push('-');
    }

    const headerLine = `Codex Worker [${profile}]: ${title}`;
    const trimmedPrompt = String(prompt || '').trim();
    const fullPrompt = sessionId || trimmedPrompt.startsWith('Codex Worker [')
      ? trimmedPrompt
      : `${headerLine}\n${trimmedPrompt}`;

    if (detectNestedSeatbelt(sandbox).nested) {
      resolvePromise({ receipt: classifyWorkerOutput('sandbox-exec: sandbox_apply: Operation not permitted').receipt, receiptOutcome: 'blocked', exitCode: 71, elapsedSec: '0.0', stdout: '', stderrTail: 'Nested macOS Seatbelt sandbox detected (sandbox_apply: Operation not permitted). Refusing to weaken --sandbox ' + sandbox + ' to danger-full-access. Re-run outside the outer sandbox to preserve the requested permission boundary.', sessionId, usage: null, timedOut: false, blocked: true, blockedReason: 'nested_sandbox' });
      return;
    }
    const startMs = Date.now();
    const child = spawn(codexBin, args, { cwd, detached, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let lineBuf = '', stderr = '', resolvedSessionId = sessionId;
    const agentMessages = [], commands = new Map();
    let finalMessage = '';
    const progress = { childPid: child.pid || null, processGroupId: detached ? child.pid || null : null, startedAt: startMs };
    let usage = null, timeoutReason, stopping = false, closed = false, finished = false;
    let timer, escalation, flushTimer, lastWrite = 0, closeCode, spawnFailed = false;
    const wall = startMs + effectiveTimeoutSec * 1000;
    let idle = Infinity;

    function flush(immediate = false) {
      clearTimeout(flushTimer);
      const wait = lastWrite + 3000 - Date.now();
      if (!immediate && wait > 0) {
        flushTimer = setTimeout(flush, wait);
        return;
      }
      lastWrite = Date.now();
      try { onProgress({ ...progress, sessionId: resolvedSessionId, updatedAt: lastWrite }); }
      catch (error) {
        if (!error.message.startsWith('Timed out waiting for lock:')) stderr += '\nProgress write failed.';
        flushTimer = setTimeout(flush, 3000);
      }
    }

    function signalOwned(signal) {
      if (!child.pid || (!detached && closed)) return false;
      try { process.kill(detached ? -child.pid : child.pid, signal); return true; }
      catch (error) {
        if (error.code === 'ESRCH') return false;
        stderr += `\nCannot signal worker (${error.code}).`;
        return true;
      }
    }

    function stop(reason) {
      if (stopping || finished) return;
      stopping = true;
      timeoutReason = reason;
      clearTimeout(timer);
      if (signalOwned('SIGTERM')) {
        // The leader may exit before a descendant that ignores SIGTERM.
        escalation = setTimeout(() => {
          signalOwned('SIGKILL');
          escalation = null;
          if (closed) finish();
        }, 5000);
      }
    }

    function checkDeadline() {
      if (stopping) return;
      const remaining = Math.min(wall, idle) - Date.now();
      if (remaining <= 0) return stop(wall <= idle ? 'wall' : 'idle');
      clearTimeout(timer);
      timer = setTimeout(checkDeadline, Math.min(remaining, 2147483647));
    }

    function handleJsonLine(line) {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (!['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error',
        'item.started', 'item.updated', 'item.completed'].includes(ev?.type)) return;
      const item = ev.type.startsWith('item.') ? ev.item : null;
      if (ev.type.startsWith('item.') && typeof item?.type !== 'string') return;
      if (ev.type === 'thread.started' && (typeof ev.thread_id !== 'string' || !ev.thread_id)) return;
      checkDeadline();
      const now = Date.now();
      if (effectiveIdleTimeoutSec) idle = now + effectiveIdleTimeoutSec * 1000;
      const kind = !item ? ev.type : ['command_execution', 'file_change', 'reasoning', 'agent_message',
        'mcp_tool_call', 'web_search', 'todo_list', 'collab_tool_call'].includes(item.type) ? item.type : 'tool_call';
      let activity = 'Tool call';
      if (ev.type === 'thread.started') {
        resolvedSessionId = ev.thread_id;
        activity = 'Thread started';
      } else if (kind === 'command_execution') {
        if (ev.type === 'item.completed') commands.delete(item.id);
        else if (!commands.has(item.id)) commands.set(item.id, now);
        activity = commands.size ? 'Running command' : 'Command completed';
      } else if (kind === 'file_change') activity = 'Editing file';
      else if (kind === 'reasoning') activity = 'Reasoning';
      else if (kind === 'agent_message' && typeof item.text === 'string') {
        activity = preview(item.text);
        if (ev.type === 'item.completed') {
          finalMessage = item.text;
          agentMessages.push(preview(finalMessage, 500));
          if (agentMessages.length > 3) agentMessages.shift();
        }
      } else if (ev.type === 'error' || ev.type === 'turn.failed') {
        activity = 'Codex error';
        stderr += `\n[codex ${ev.type}] ${ev.message || ev.error?.message || ''}\n`;
      } else if (ev.type === 'turn.started') activity = 'Turn started';
      else if (ev.type === 'turn.completed') {
        activity = 'Turn completed';
        const { input_tokens: inputTokens, cached_input_tokens: cachedInputTokens = 0, output_tokens: outputTokens } = ev.usage || {};
        if ([inputTokens, cachedInputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
          usage = { inputTokens, cachedInputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
        }
      }
      Object.assign(progress, { lastActivityAt: now, lastActivity: activity, activityKind: kind,
        activeCommandCount: commands.size, commandStartedAt: commands.values().next().value ?? null });
      if (!finished) flush(ev.type === 'thread.started');
    }

    running.add(stop);
    if (effectiveIdleTimeoutSec) idle = startMs + effectiveIdleTimeoutSec * 1000;
    checkDeadline();
    flush(true);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      lineBuf += chunk;
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        handleJsonLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
      }
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });

    child.stdin.on('error', () => {}); // Early exit can close stdin before the prompt is drained.
    child.once('error', err => { spawnFailed = true; stderr += `\n${err.message}`; });
    child.once('close', code => {
      closed = true;
      closeCode = spawnFailed ? 1 : code;
      if (escalation && signalOwned(0)) return;
      finish();
    });

    function finish() {
      if (finished) return;
      finished = true;
      running.delete(stop);
      if (lineBuf.trim()) handleJsonLine(lineBuf);
      clearTimeout(timer);
      clearTimeout(escalation);
      clearTimeout(flushTimer);
      const finalMsg = redactCredentials(finalMessage);
      const classified = classifyWorkerOutput(finalMsg);
      const blocked = closeCode === 0 && !stopping && classified.blocked;
      resolvePromise({
        progress, receipt: classified.receipt, receiptOutcome: classified.outcome,
        blocked, blockedReason: blocked ? classified.blockedReason : undefined,
        exitCode: interrupted || (timeoutReason ? 124 : closeCode !== 0 ? (closeCode ?? 1) : blocked ? (classified.blockedReason === 'nested_sandbox' ? 71 : 3) : 0),
        elapsedSec: ((Date.now() - startMs) / 1000).toFixed(1),
        stdout: truncateText(finalMsg, maxChars, label, classified.receipt),
        stderrTail: redactCredentials(stderr.trim().split('\n').filter(Boolean).slice(-18).join('\n')),
        sessionId: resolvedSessionId, usage, timedOut: !!timeoutReason, timeoutReason, interrupted: !!interrupted,
        messages: timeoutReason ? agentMessages : []
      });
    }

    child.stdin.write(fullPrompt.endsWith('\n') ? fullPrompt : `${fullPrompt}\n`);
    child.stdin.end();
  });
}

// --- Swarm storage helpers ---------------------------------------------------

function nowIso() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function getSwarmDir(swarmId) {
  return join(SWARMS_DIR, swarmId);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

function stale(worker) {
  const dead = pid => Number.isSafeInteger(pid) && pid > 0 && !isPidAlive(pid);
  return worker.state === 'working' && dead(worker.pid) && (worker.childPid == null || dead(worker.childPid));
}

function resolveAgContext(explicitConvId = '') {
  let meta = {}; try { meta = JSON.parse(process.env.ANTIGRAVITY_SOURCE_METADATA || '{}'); } catch {}
  return { conversationId: explicitConvId || process.env.ANTIGRAVITY_CONVERSATION_ID || meta.conversationId || meta.tool?.conversationId || '', rootConversationId: meta.rootConversationId || meta.tool?.rootConversationId || '', projectId: process.env.ANTIGRAVITY_PROJECT_ID || meta.projectId || meta.tool?.projectId || '' };
}
function updateConversationIndex(data) {
  const dir = join(SWARMS_DIR, 'by-conversation'); mkdirSync(dir, { recursive: true });
  for (const id of new Set([data.conversationId, data.rootConversationId].filter(Boolean))) {
    if (!/^[\w-]+$/.test(id)) throw new Error('Invalid conversation ID');
    const file = join(dir, `${id}.json`), tmp = `${file}.${randomUUID()}.tmp`;
    try { writeFileSync(tmp, JSON.stringify({ swarmId: data.swarmId, cwd: data.cwd, updatedAt: Date.now() })); renameSync(tmp, file); } finally { rmSync(tmp, { force: true }); }
  }
}
function loadCurrentSwarm(explicitId = '', explicitConvId = '') {
  const { conversationId } = resolveAgContext(explicitConvId);
  let id = explicitId;
  const read = id => { try { return JSON.parse(readFileSync(join(SWARMS_DIR, id, 'swarm.json'), 'utf8')); } catch { return null; } };
  if (!id && conversationId) {
    if (!/^[\w-]+$/.test(conversationId)) throw new Error('Invalid conversation ID');
    try { const indexed = JSON.parse(readFileSync(join(SWARMS_DIR, 'by-conversation', `${conversationId}.json`), 'utf8')).swarmId; const s = read(indexed); if (s && (s.conversationId === conversationId || s.rootConversationId === conversationId)) id = indexed; } catch {}
    if (!id && existsSync(SWARMS_DIR)) {
      const matches = readdirSync(SWARMS_DIR).map(read).filter(s => s && (s.conversationId === conversationId || s.rootConversationId === conversationId)).sort((a,b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      id = matches[0]?.swarmId || '';
    }
  }
  if (!id && existsSync(CURRENT_SWARM_FILE)) {
    try { const current = JSON.parse(readFileSync(CURRENT_SWARM_FILE, 'utf8')).swarmId; const s = read(current); if (s && (!conversationId || (!s.conversationId && !s.rootConversationId && resolve(s.cwd) === resolve(process.cwd())))) id = current; } catch {}
  }
  if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('No active Codex swarm for this conversation. Run `swarm init` or pass --swarm.');
  const dir = getSwarmDir(id), file = join(dir, 'swarm.json');
  if (!existsSync(file)) throw new Error(`Swarm "${id}" not found.`);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (explicitConvId && (data.conversationId || data.rootConversationId) && ![data.conversationId, data.rootConversationId].includes(explicitConvId)) throw new Error('Swarm belongs to another conversation.');
  return { dir, file, boardFile: data.boardFile || join(dir, 'board.md'), data };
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
    const current = latest.workers[name];
    if (workerData.executionId && (current?.executionId !== workerData.executionId ||
        current.runAttempt !== workerData.runAttempt)) throw new Error('Worker changed during dispatch.');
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
  return execFileSync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, ...options });
}
function gitText(cwd, args, options = {}) { return git(cwd, args, { ...options, encoding: 'utf8' }).trim(); }
function splitZero(value) { return value.toString('utf8').split('\0').filter(Boolean); }
function buildWorktreeSnapshot(worktreePath, baseSha, { maxUntrackedBytes = 5 * 1024 * 1024 } = {}) {
  if (!baseSha) throw new Error('Missing baseSha; cannot safely snapshot this worktree.');
  let sparse = '';
  try { sparse = gitText(worktreePath, ['config', '--bool', 'core.sparseCheckout'], { stdio: ['ignore', 'pipe', 'ignore'] }); } catch { /* unset */ }
  if (sparse === 'true') throw new Error('Sparse checkout is not supported.');
  const submodules = gitText(worktreePath, ['submodule', 'status', '--recursive']);
  if (submodules.split('\n').some(line => /^[+\-U]/.test(line))) throw new Error('Uninitialized or changed submodule; snapshot refused.');
  const subDirty = gitText(worktreePath, ['submodule', 'foreach', '--quiet', '--recursive', 'git status --porcelain']);
  if (subDirty) throw new Error('Dirty submodule; snapshot refused.');
  const sourceHead = gitText(worktreePath, ['rev-parse', 'HEAD']);
  const commitsAhead = Number(gitText(worktreePath, ['rev-list', '--count', `${baseSha}..HEAD`]));
  const tmpIndex = join(tmpdir(), `codex-index-${process.pid}-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  try {
    git(worktreePath, ['read-tree', baseSha], { env });
    const untrackedFiles = splitZero(git(worktreePath, ['ls-files', '-z', '--others', '--exclude-standard'], { env }));
    for (const file of untrackedFiles) {
      const st = lstatSync(join(worktreePath, file));
      if (st.isFile() && st.size > maxUntrackedBytes) throw new Error(`New file exceeds size limit: ${file} (${st.size} bytes); use --allow-large.`);
    }
    for (let i = 0; i < untrackedFiles.length; i += 200) git(worktreePath, ['add', '-N', '--', ...untrackedFiles.slice(i, i + 200)], { env });
    const common = ['--no-ext-diff', '--no-textconv', baseSha, '--'];
    const patchBuffer = git(worktreePath, ['-c', 'diff.relative=false', 'diff', '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', ...common], { env });
    const touchedPaths = splitZero(git(worktreePath, ['-c', 'diff.relative=false', 'diff', '--name-only', '-z', ...common], { env }));
    return { baseSha, sourceHead, commitsAhead, untrackedFiles, touchedPaths, patchBuffer, patchSha256: createHash('sha256').update(patchBuffer).digest('hex'), isEmpty: patchBuffer.length === 0 };
  } finally { rmSync(tmpIndex, { force: true }); rmSync(`${tmpIndex}.lock`, { force: true }); }
}
function receiptMatches(w, s) {
  const r = w.landReceipt;
  return r?.state === 'applied' && r.baseSha === s.baseSha && r.sourceHead === s.sourceHead && r.patchSha256 === s.patchSha256;
}
function dirtyPaths(cwd) {
  const parts = splitZero(git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']));
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]; paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && i + 1 < parts.length) paths.push(parts[++i]);
  }
  return paths;
}
function pathsCollide(a, b) { return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`); }
function ageLabel(ms) { const m = Math.max(0, Math.floor(ms / 60000)); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h`; }

function readInput(inputFile) {
  if (inputFile === '-' && process.stdin.isTTY) throw new Error('Provide an input file or pipe input via a pipe or heredoc.');
  return inputFile === '-' ? readFileSync(0, 'utf8') : readFileSync(resolve(inputFile), 'utf8');
}

// Parse and validate specs BEFORE creating swarm state, so bad JSON/effort never
// leaves an empty shell swarm directory behind.
function parseSwarmSpecs(opts) {
  normalizeEffort(resolveWorkerSelection(CODEX_HOME, { reasoningEffort: opts.reasoningEffort }).reasoningEffort);
  if (opts.model !== undefined) normalizeModel(opts.model);
  const parsed = JSON.parse(readInput(opts.inputFile).trim());
  const specs = Array.isArray(parsed) ? parsed : [parsed];
  for (const s of specs) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('Each swarm spec must be a JSON object.');
    normalizeEffort(resolveWorkerSelection(CODEX_HOME, { reasoningEffort: s.reasoningEffort || opts.reasoningEffort }).reasoningEffort);
    limits(opts, s);
    if (Object.hasOwn(s, 'model')) normalizeModel(s.model);
  }
  return specs;
}

// --- Swarm subcommands -------------------------------------------------------

function initSwarm(opts) {
  const verification = opts.contract ? readContract(opts.contract) : null;
  if (verification) validateVerificationPaths(opts.cwd, verification.contract);
  mkdirSync(SWARMS_DIR, { recursive: true });
  const swarmId = opts.swarmId || `codex-swarm-${Date.now()}`;
  if (!/^[a-zA-Z0-9_-]+$/.test(swarmId)) throw new Error('Invalid swarm ID.');
  const dir = getSwarmDir(swarmId);
  mkdirSync(dir);
  mkdirSync(join(dir, 'worktrees'), { recursive: true });
  mkdirSync(join(dir, 'patches'), { recursive: true });
  const swarm = {
    swarmId,
    ...(verification ? { verification } : {}),
    engine: 'codex',
    ...resolveAgContext(opts.conversation),
    title: redactCredentials(opts.title),
    goal: redactCredentials(opts.goal),
    cwd: opts.cwd,
    ...(opts.board ? { boardFile: opts.board } : {}),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    workers: {}
  };
  summarizeVerification(swarm);
  writeFileSync(join(dir, 'swarm.json'), JSON.stringify(swarm, null, 2), 'utf8');
  updateConversationIndex(swarm);
  const boardFile = opts.board || join(dir, 'board.md');
  mkdirSync(dirname(boardFile), { recursive: true });
  withDirLock(`${boardFile}.lock`, () => {
    if (!existsSync(boardFile)) writeFileSync(boardFile, `# ${swarm.title}\n\n**Goal:** ${swarm.goal || '(none)'}\n**Repo:** \`${opts.cwd}\`\n`, 'utf8');
    else appendFileSync(boardFile, `\n### [${nowIso()}] @coordinator\nCodex swarm ${swarmId} joined this board.\n`, 'utf8');
  });
  writeFileSync(CURRENT_SWARM_FILE, JSON.stringify({ swarmId }, null, 2), 'utf8');
  return { swarmId, boardFile };
}

function recordWorkerCompletion(worker, result) {
  worker.receipt = result.receipt || classifyWorkerOutput('').receipt;
  worker.receiptOutcome = result.receiptOutcome || 'missing';
  worker.completionSnapshot = null;
  worker.previewSnapshot = null;
  let captureFailed = false;
  if (worker.workspace === 'share') {
    try { worker.completionSnapshot = captureSnapshotMeta(buildWorktreeSnapshot(worker.worktreePath, worker.baseSha, { maxUntrackedBytes: Infinity }), worker.runAttempt || 0); }
    catch { captureFailed = true; }
  }
  const gate = evaluateWorkerCompletion(worker);
  worker.landEligible = gate.eligible && !captureFailed;
  worker.landBlockReasons = [...gate.reasons, ...(captureFailed ? ['snapshot_capture_failed'] : [])];
}

function finalizeSwarmWorkerRun(ctx, worker, res) {
  recordAttempt(worker, res);
  worker.state = res.interrupted ? 'interrupted' : res.blocked ? 'blocked' : res.exitCode === 0 ? 'waiting' : 'failed';
  worker.blockedReason = res.blockedReason;
  worker.elapsedSec = res.elapsedSec;
  worker.finishedAt = Date.now();
  const diff = worker.workspace === 'share' ? getGitDiffStat(worker.cwd) : { diffStat: '', diffStatSummary: '' };
  worker.diffStat = diff.diffStat;
  persistWorkerOutput(ctx.dir, worker, res);
  recordWorkerCompletion(worker, res);
  saveSwarmWorker(ctx.file, worker.name, worker);
  postToBoard(ctx.boardFile, worker.name, compactWorkerResult(worker, res, diff.diffStatSummary));
  return diff;
}

// Serialize admission with landing. Always acquire the repository lock first.
function admit(ctx, share, prepare) {
  const claim = () => withDirLock(`${ctx.file}.lock`, () => {
    const latest = JSON.parse(readFileSync(ctx.file, 'utf8'));
    const prepared = prepare(latest);
    if (!prepared.length) return prepared;
    bumpVerification(latest);
    if (!latest.conversationId && ctx.data.conversationId) Object.assign(latest, resolveAgContext(ctx.data.conversationId));
    writeSwarm(ctx.file, latest);
    ctx.data = latest;
    return prepared;
  });
  if (!share) return claim();
  const root = gitText(ctx.data.cwd, ['rev-parse', '--show-toplevel']);
  return withDirLock(join(resolve(root, gitText(root, ['rev-parse', '--git-common-dir'])), 'swarm-land.lock'), claim);
}

function attemptFields(opts, spec) {
  return { ...limits(opts, spec), state: 'working', pid: process.pid, childPid: null, processGroupId: null,
    startedAt: Date.now(), updatedAt: Date.now(), finishedAt: null, elapsedSec: '', exitCode: null,
    timedOut: false, timeoutReason: undefined, blockedReason: undefined, attemptUsage: null, usageAvailable: false,
    lastActivity: '', lastActivityAt: null, activityKind: '', activeCommandCount: 0, commandStartedAt: null,
    outputPath: '', outputError: undefined, receipt: null, receiptOutcome: '', completionSnapshot: null,
    previewSnapshot: null, landEligible: false, landBlockReasons: ['worker_running'] };
}

function writeProgress(ctx, worker, progress) {
  withDirLock(`${ctx.file}.lock`, () => {
    const latest = JSON.parse(readFileSync(ctx.file, 'utf8'));
    const current = latest.workers[worker.name];
    if (current?.state !== 'working' || current.executionId !== worker.executionId || current.runAttempt !== worker.runAttempt) return;
    if (progress.sessionId !== current.sessionId) current.sessionUsage = null;
    Object.assign(current, progress);
    writeSwarm(ctx.file, latest);
  }, { timeoutMs: 150 });
}

function renderBatch(inline, results, ctx, header = '') {
  const timedOut = results.filter(r => r.timedOut);
  if (!timedOut.length) return renderSwarmBatch(inline, results, ctx, header);
  const perWorker = Math.floor(4000 / timedOut.length);
  const diagnostics = timedOut.map(r => diagnostic(r,
    `swarm wake --swarm ${ctx.data.swarmId} --name ${r.name}`, Math.min(perWorker, r.maxChars))).join('\n');
  // Include diagnostics in the sizing decision. The compact/index fallback
  // discards inline content, so reattach them without writing them to the index.
  const combined = redactCredentials(`${inline}\n${diagnostics}`);
  if (combined.length < 8000) return combined;
  const compact = renderSwarmBatch(combined, results, ctx, header, diagnostics.length + 1);
  return `${compact.slice(0, 7998 - diagnostics.length)}\n${diagnostics}`.slice(0, 7999);
}

async function runBatch(ctx, opts, prepared, codexBin, wake = false) {
  if (ctx.data.conversationId) updateConversationIndex(ctx.data);
  const count = Math.min(opts.concurrency, prepared.length);
  const results = new Array(prepared.length);
  let cursor = 0;
  async function runWorker() {
    while (cursor < prepared.length) {
      const idx = cursor++;
      const { name, prompt, maxChars } = prepared[idx];
      const worker = ctx.data.workers[name];
      const { profile, model, reasoningEffort, sandbox, cwd, sessionId, workspace } = worker;
      const res = await runSingleCodex({
        codexBin, profile, model, reasoningEffort, sandbox, cwd, sessionId, prompt,
        title: `@${name}`, label: name, skipGitCheck: !interrupted && !isGitRepo(cwd),
        effectiveTimeoutSec: worker.effectiveTimeoutSec, effectiveIdleTimeoutSec: worker.effectiveIdleTimeoutSec,
        approvalPolicy: opts.approvalPolicy, maxChars: Infinity,
        onProgress: progress => writeProgress(ctx, worker, progress)
      });
      const diff = finalizeSwarmWorkerRun(ctx, worker, res);
      results[idx] = { name, profile, model, reasoningEffort, workspace, maxChars, ...res, ...diff };
    }
  }
  await Promise.all(Array.from({ length: count }, runWorker));
  let anyFailed = false;
  const lines = [];
  for (const r of results) {
    const ok = r.exitCode === 0;
    if (!ok) anyFailed = true;
    const usage = r.usage ? formatUsage(r.usage) : 'usage unavailable';
    lines.push(`\n### [${ok ? 'WAITING' : `${r.blocked ? 'BLOCKED' : 'FAIL'}(${r.exitCode})`}] @${r.name} (${r.profile}${modelLabel(r.model)}${effortLabel(r.reasoningEffort)}${wake ? '' : `, ${r.workspace}`}, ${r.elapsedSec}s, ${usage})`);
    if (r.stdout) lines.push(r.stdout);
    lines.push(outputReference(r));
    const completed = ctx.data.workers[r.name];
    if (completed?.workspace === 'share' && !completed.landEligible) lines.push(`Gate: INELIGIBLE (${completed.landBlockReasons.join(', ')})`);
    if (r.diffStat) lines.push(`\n**Worktree diff:**\n\`\`\`\n${r.diffStat}\n\`\`\``);
    if (!ok && r.stderrTail) lines.push(`\n**Stderr:**\n\`\`\`\n${r.stderrTail}\n\`\`\``);
  }
  return { results, count, anyFailed, lines };
}

async function runSwarmAdd(ctx, opts, preParsedSpecs = null) {
  const codexBin = findCodexBin();
  const specs = preParsedSpecs || parseSwarmSpecs(opts);
  const baseIsGit = isGitRepo(ctx.data.cwd);
  const names = new Set();
  const prepared = admit(ctx, baseIsGit && specs.some(s => s.workspace === 'share'), latest => specs.map((s, idx) => {
    const name = String(s.name || s.id || `worker-${idx + 1}`).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    if (names.has(name) || name === '__proto__') throw new Error(`Invalid or duplicate worker @${name}.`);
    names.add(name);
    if (latest.workers[name]?.state === 'working') throw new Error(`Worker @${name} already working.`);
    const selection = resolveWorkerSelection(CODEX_HOME, { profile: s.profile || 'default', model: s.model ?? opts.model, reasoningEffort: s.reasoningEffort || opts.reasoningEffort });
    const profile = selection.profile;
    const model = normalizeModel(selection.model || undefined);
    const reasoningEffort = normalizeEffort(selection.reasoningEffort);
    announcePrefsOverride(`@${name}`, { ...selection, model, reasoningEffort });
    const sandbox = s.sandbox || s.mode || (s.workspace === 'share' ? 'workspace-write' : 'read-only');
    const workspace = s.workspace === 'share' && baseIsGit ? 'share' : 'inherit';
    let worktreePath = '';
    const baseSha = workspace === 'share' ? gitText(ctx.data.cwd, ['rev-parse', 'HEAD']) : null;
    if (workspace === 'share') {
      worktreePath = join(ctx.dir, 'worktrees', name);
      if (existsSync(worktreePath)) {
        const previous = latest.workers[name];
        if (!previous?.baseSha) throw new Error('Existing worktree has no recorded baseline.');
        if (previous.state === 'working') throw new Error('Existing worktree has an active worker.');
        const old = buildWorktreeSnapshot(worktreePath, previous.baseSha, { maxUntrackedBytes: Infinity });
        if (!old.isEmpty || old.commitsAhead) throw new Error('Existing worktree contains unlanded changes.');
        execFileSync('git', ['worktree', 'remove', worktreePath], { cwd: ctx.data.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      }
      if (!existsSync(worktreePath)) {
        execFileSync('git', ['worktree', 'add', '--detach', worktreePath, baseSha], { cwd: ctx.data.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      }
    }
    const taskCwd = worktreePath || (s.cwd ? resolve(s.cwd) : ctx.data.cwd);
    const brief = String(s.brief || s.prompt || '').trim();
    postToBoard(ctx.boardFile, 'coordinator', `@${name} (${profile}${modelLabel(model)}${effortLabel(reasoningEffort)}, ${sandbox}, ${workspace}):\n${brief}`);
    latest.workers[name] = {
      name,
      taskContext: initialContext(brief),
      profile,
      model,
      reasoningEffort,
      sandbox,
      workspace,
      cwd: taskCwd,
      worktreePath,
      baseSha,
      worktreeCreatedAt: workspace === 'share' ? Date.now() : null,
      wakeCount: 0,
      landReceipt: null,
      executionId: randomUUID().replaceAll('-', '').slice(0, 12), runAttempt: 1,
      sessionId: '', sessionUsage: null, usage: addUsage(), ...attemptFields(opts, s)
    };
    return { name, prompt: swarmPrompt(ctx, latest.workers[name], brief), maxChars: s.maxChars ?? opts.maxChars };
  }));
  return runBatch(ctx, opts, prepared, codexBin);
}

function killSwarmWorkers(ctx, { all = false, name = '', force = false }) {
  const killed = [];
  let failed = false;
  const share = Object.values(ctx.data.workers).some(w => w.workspace === 'share' && (all || w.name === name) && existsSync(w.worktreePath || ''));
  const remove = () => withDirLock(`${ctx.file}.lock`, () => {
    const latest = JSON.parse(readFileSync(ctx.file, 'utf8'));
    for (const n of all ? Object.keys(latest.workers) : [name]) {
      try {
        if (!Object.hasOwn(latest.workers, n)) throw new Error('Worker not found.');
        const w = latest.workers[n];
        if (w.state === 'working' && !stale(w)) throw new Error('Worker is active or PID ownership is uncertain, even with --force.');
        if (w.workspace === 'share' && w.worktreePath && existsSync(w.worktreePath)) {
          if (!share) throw new Error('Worktree changed during kill.');
          if (!force) {
            const snap = buildWorktreeSnapshot(w.worktreePath, w.baseSha, { maxUntrackedBytes: Infinity });
            const empty = snap.isEmpty && snap.commitsAhead === 0 && snap.untrackedFiles.length === 0;
            if (!empty && !receiptMatches(w, snap)) throw new Error('worktree has unlanded changes, untracked files, or commits; land it or use --force.');
          }
          git(latest.cwd, ['worktree', 'remove', '--force', w.worktreePath], { stdio: ['ignore', 'ignore', 'pipe'] });
        }
        w.state = 'killed'; w.pid = null; w.finishedAt = Date.now();
        killed.push(n);
      } catch (e) { failed = true; console.error(`Cannot kill @${n}: ${e.message}`); }
    }
    if (killed.length) { summarizeVerification(latest); writeSwarm(ctx.file, latest); }
  });
  if (share) {
    const root = gitText(ctx.data.cwd, ['rev-parse', '--show-toplevel']);
    withDirLock(join(resolve(root, gitText(root, ['rev-parse', '--git-common-dir'])), 'swarm-land.lock'), remove);
  } else remove();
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
    if (!ctx.data.verification && w.workspace === 'share' && w.state !== 'killed' && w.worktreePath && existsSync(w.worktreePath)) {
      try {
        snap = buildWorktreeSnapshot(w.worktreePath, w.baseSha, { maxUntrackedBytes: Infinity });
        const drift = gitText(ctx.data.cwd, ['rev-list', '--count', `${w.baseSha}..HEAD`]);
        const state = receiptMatches(w, snap) ? 'landed' : (snap.isEmpty && snap.commitsAhead === 0 && !snap.untrackedFiles.length ? 'clean' : 'dirty');
        wtNote = ` | wt: ${state} age=${ageLabel(Date.now() - (w.worktreeCreatedAt || w.startedAt || Date.now()))} mainDrift=${drift} ahead=${snap.commitsAhead} untracked=${snap.untrackedFiles.length}`;
      } catch (e) { wtNote = ` | wt: unknown (${e.message})`; }
    }
    const state = stale(w) ? 'interrupted (stale pid)' : w.state;
    if (w.state === 'working' && w.lastActivityAt) {
      wtNote += ` | last activity ${ageSeconds(w.lastActivityAt)}s ago | ${preview(w.lastActivity)}`;
      if (w.commandStartedAt) wtNote += ` (${ageSeconds(w.commandStartedAt)}s)`;
    }
    lines.push(`- @${w.name} [${state}] (${w.profile}${modelLabel(w.model)}${effortLabel(w.reasoningEffort)}, ${w.sandbox}, ${w.workspace}, ${formatUsage(w.usage)}${w.wakeCount ? `, wakes=${w.wakeCount}` : ''}${wtNote}${w.workspace === 'share' ? ` | gate=${ctx.data.verification && !snap && w.state !== 'working' && w.state !== 'killed' ? 'unknown' : formatGateTag(w, snap)}` : ''})`);
    for (const line of compactReview(w.receipt)) lines.push('  ' + line);
  }
  const boardTail = recentBoardTail(readFileSync(ctx.boardFile, 'utf8')).replace(/^(?=### Verification\s*$|State:)/gm, '> ');
  if (ctx.data.verification) lines.push(`\n${renderVerification(ctx.data, opts.worker)}`);
  lines.push(`\n### Board (recent)\n${boardTail}`);
  console.log(lines.join('\n'));
}

async function handleSwarmWake(ctx, opts) {
  const codexBin = findCodexBin();
  let targets = [];
  if (opts.name) {
    const msg = opts.message ?? readInput(opts.inputFile).trim();
    targets = [{ name: opts.name, message: msg, fresh: opts.fresh }];
  } else {
    const parsed = JSON.parse(readInput(opts.inputFile).trim());
    targets = Array.isArray(parsed) ? parsed : [parsed];
  }

  if (opts.model !== undefined) normalizeModel(opts.model);
  const names = new Set();
  for (const t of targets) {
    if (!t || typeof t.name !== 'string' || !t.name) throw new Error('Each wake target must be an object with a name.');
    if (names.has(t.name)) throw new Error(`Duplicate wake target @${t.name}.`);
    names.add(t.name);
    if (Object.hasOwn(t, 'model')) normalizeModel(t.model);
    limits(opts, t);
  }
  const share = targets.some(t => ctx.data.workers[t.name]?.workspace === 'share');
  const prepared = admit(ctx, share, latest => {
    for (const { name } of targets) {
      const w = latest.workers[name];
      const prior = ctx.data.workers[name];
      if (!Object.hasOwn(latest.workers, name) || w.state === 'killed') {
        console.log(`Worker @${name} not found or already killed.`);
        process.exitCode = 1;
        return [];
      }
      if ((w.state === 'working' && !stale(w)) || w.executionId !== prior?.executionId ||
          w.runAttempt !== prior?.runAttempt || w.workspace !== prior?.workspace) {
        throw new Error(`Worker @${name} is active or changed during wake.`);
      }
    }
    return targets.map(t => {
      const w = latest.workers[t.name];
      const selection = resolveWorkerSelection(CODEX_HOME, { profile: t.profile || w.profile, model: t.model ?? opts.model ?? w.model, reasoningEffort: t.reasoningEffort || opts.reasoningEffort || w.reasoningEffort });
      const profile = selection.profile;
      const model = normalizeModel(selection.model || undefined);
      const reasoningEffort = normalizeEffort(selection.reasoningEffort);
      announcePrefsOverride(`@${w.name}`, { ...selection, model, reasoningEffort });
      if (w.state === 'working') {
        w.state = 'interrupted';
        w.previousInterruption = { state: w.state, reason: 'stale_pid', runAttempt: w.runAttempt, pid: w.pid, childPid: w.childPid, detectedAt: Date.now() };
      }
      const fresh = opts.fresh || t.fresh === true;
      w.wakeCount = (w.wakeCount || 0) + 1;
      if (w.wakeCount >= 2 && !fresh) console.error(`@${w.name}: consider recording a summary or using --fresh.`);
      w.sessionId = fresh ? '' : w.sessionId || '';
      if (!w.sessionId) w.sessionUsage = null;
      const prompt = swarmPrompt(ctx, w, t.message, true);
      Object.assign(w, attemptFields(opts, t), { profile, model, reasoningEffort,
        taskContext: nextContext(w.taskContext, t.message), executionId: w.executionId || randomUUID().replaceAll('-', '').slice(0, 12),
        runAttempt: Number(w.runAttempt || 0) + 1, landReceipt: null, diffStat: '' });
      return { name: w.name, prompt, maxChars: t.maxChars ?? opts.maxChars,
        post: `@${w.name} (${profile}${modelLabel(model)}${effortLabel(reasoningEffort)}): ${t.message}` };
    });
  });
  if (!prepared.length) return;
  for (const p of prepared) postToBoard(ctx.boardFile, 'coordinator', p.post);
  const out = await runBatch(ctx, opts, prepared, codexBin, true);
  console.log(renderBatch([`## Codex Swarm Wake (${out.results.length} workers)`, ...out.lines].join('\n'), out.results, ctx));
  if (out.anyFailed) process.exitCode = interrupted || 1;
}

function handleSwarmLand(ctx, opts) {
  const expectedSha = opts.expectedPatchSha256 ? String(opts.expectedPatchSha256).trim().toLowerCase() : '';
  if (opts.hasExpectedPatchSha256 && !/^[0-9a-f]{64}$/.test(expectedSha)) throw new Error('Invalid --expected-patch-sha256 value.');
  if (opts.killAfterLand && !opts.apply) throw new Error('--kill requires --apply');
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
    if (!gate.ok) console.log(gate.message);
    console.log(`Exported ${patchFile} (${snapshot.touchedPaths.length} files, ${snapshot.commitsAhead} commits ahead, sha256=${snapshot.patchSha256})`);
    return;
  }
  const repoRoot = gitText(ctx.data.cwd, ['rev-parse', '--show-toplevel']);
  const lockPath = join(resolve(repoRoot, gitText(repoRoot, ['rev-parse', '--git-common-dir'])), 'swarm-land.lock');
  withDirLock(lockPath, () => {
    const latest = JSON.parse(readFileSync(ctx.file, 'utf8'));
    w = latest.workers[opts.name];
    ctx.data = latest;
    const activeGate = evaluateLandingGate(w, null, { allowUnverified: true });
    if (!activeGate.ok) throw new Error(activeGate.message);
    const snapshot = buildWorktreeSnapshot(w.worktreePath, w.baseSha, { maxUntrackedBytes: opts.allowLarge ? Infinity : 5 * 1024 * 1024 });
    const latestAfterSnap = JSON.parse(readFileSync(ctx.file, 'utf8')).workers[w.name];
    if (!latestAfterSnap || latestAfterSnap.state === 'working' || latestAfterSnap.state === 'killed' || Number(latestAfterSnap.runAttempt || 0) !== Number(w.runAttempt || 0)) {
      throw new Error('Worker changed during landing snapshot; refusing to apply.');
    }
    const gate = evaluateLandingGate(w, snapshot, { expectedPatchSha256: expectedSha, allowUnverified: opts.allowUnverified });
    if (!gate.ok) throw new Error(gate.message);
    const targetHead = gitText(repoRoot, ['rev-parse', 'HEAD']);
    if (targetHead !== snapshot.baseSha && !opts.allowDrift) throw new Error(`Main HEAD drifted from ${snapshot.baseSha} to ${targetHead}; use --allow-drift to review and proceed.`);
    const dirty = dirtyPaths(repoRoot);
    const collisions = dirty.filter(p => snapshot.touchedPaths.some(t => pathsCollide(p, t)));
    if (collisions.length) throw new Error(`Main workspace has conflicting changes: ${collisions.join(', ')}`);
    if (dirty.length) console.error(`Warning: main workspace has unrelated changes: ${dirty.join(', ')}`);
    if (snapshot.isEmpty) {
      if (snapshot.commitsAhead) throw new Error(`Snapshot is empty but ${snapshot.commitsAhead} empty or offsetting commits exist; refusing to lose history.`);
      console.log(`No changes in @${w.name} worktree.`);
      if (opts.killAfterLand) {
        const cleanup = cleanupWorktreeAfterLand(ctx, w, repoRoot);
        if (cleanup.ok) console.log(`Removed ${w.worktreePath}`);
        else console.log(`KILL_FAILED: ${w.worktreePath} (${cleanup.error})`);
      }
      return;
    }
    mkdirSync(dirname(patchFile), { recursive: true });
    const applyPatchFile = `${patchFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(applyPatchFile, snapshot.patchBuffer);
    try {
      git(repoRoot, ['apply', '--check', '--whitespace=nowarn', applyPatchFile], { stdio: 'inherit' });
      w.landReceipt = { baseSha: snapshot.baseSha, sourceHead: snapshot.sourceHead, patchSha256: snapshot.patchSha256, targetHead, attempt: Number(w.runAttempt || 0), receiptStatus: w.receipt?.status || 'MISSING', unverifiedOverride: gate.unverifiedOverride, state: 'prepared', at: Date.now() };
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
      const cleanup = cleanupWorktreeAfterLand(ctx, w, repoRoot);
      if (cleanup.ok) console.log(`Removed ${w.worktreePath}`);
      else console.log(`LANDED; KILL_FAILED: ${w.worktreePath} (${cleanup.error})`);
    }
  });
}

function handleSwarmPrune(opts) {
  const hours = opts.maxAgeHours === undefined ? 24 : opts.maxAgeHours;
  if (!Number.isFinite(hours) || hours < 0) throw new Error('--max-age-hours must be a non-negative number.');
  const swarmIds = opts.swarmId ? [opts.swarmId] : (existsSync(SWARMS_DIR) ? readdirSync(SWARMS_DIR, { withFileTypes: true }) : []).filter(x => x.isDirectory()).map(x => x.name);
  const affected = new Set();
  let refused = false;
  for (const id of swarmIds) {
    let item;
    try { item = loadCurrentSwarm(id); } catch { continue; }
    const treeDir = join(item.dir, 'worktrees');
    if (!existsSync(treeDir)) continue;
    for (const entry of readdirSync(treeDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(treeDir, entry.name);
      const w = Object.values(item.data.workers || {}).find(x => x.worktreePath && resolve(x.worktreePath) === resolve(path));
      const age = Date.now() - (w?.worktreeCreatedAt || lstatSync(path).mtimeMs);
      if (w && w.state !== 'killed' && (!opts.stale || age < hours * 3600000)) continue;
      if (w?.state === 'working' ? !stale(w) : isPidAlive(w?.pid)) { console.log(`Skipped ${path}: worker PID is alive.`); continue; }
      if (!w) {
        console.error(`Skipped ${path}: no worker record; refusing to prune orphan worktree.`);
        refused = true; continue;
      }
      if (!w.baseSha) {
        console.error(`Skipped ${path}: worker record is missing baseSha; refusing to prune.`);
        refused = true; continue;
      }
      let base;
      try { base = gitText(item.data.cwd, ['rev-parse', '--verify', '--quiet', `${w.baseSha}^{commit}`]); }
      catch {
        console.error(`Skipped ${path}: invalid baseSha "${w.baseSha}"; refusing to prune.`);
        refused = true; continue;
      }
      let sourceHead;
      try { sourceHead = gitText(path, ['rev-parse', 'HEAD']); }
      catch (e) {
        console.error(`Skipped ${path}: cannot read worktree HEAD (${e.message}); refusing to prune.`);
        refused = true; continue;
      }
      if (sourceHead !== base) {
        console.error(`Skipped ${path}: worktree HEAD ${sourceHead} does not match recorded baseSha ${base}; refusing to prune.`);
        refused = true; continue;
      }
      try {
        const snap = buildWorktreeSnapshot(path, base, { maxUntrackedBytes: Infinity });
        if (!snap.isEmpty || snap.commitsAhead || snap.untrackedFiles.length || dirtyPaths(path).length) {
          console.log(`Skipped ${path}: dirty, unlanded or ahead.`); continue;
        }
        console.log(`${opts.dryRun ? 'Would prune' : 'Pruning'} ${path}`);
        if (!opts.dryRun) {
          git(item.data.cwd, ['worktree', 'remove', path], { stdio: ['ignore', 'ignore', 'pipe'] });
          affected.add(item.data.cwd);
          if (w.state !== 'killed') { w.state = 'killed'; w.pid = null; w.finishedAt = Date.now(); saveSwarmWorker(item.file, w.name, w); }
        }
      } catch (e) { console.error(`Skipped ${path}: ${e.message}`); }
    }
  }
  for (const cwd of affected) {
    try { git(cwd, ['worktree', 'prune'], { stdio: ['ignore', 'ignore', 'pipe'] }); }
    catch (e) { console.error(`Worktree prune failed for ${cwd}: ${e.message}`); }
  }
  if (refused) process.exitCode = 1;
}

async function handleSwarm(argv) {
  const SWARM_USAGE = [
    'Usage: codex-dispatch.mjs swarm <init|add|run|wake|post|status|verify|land|kill|prune> [options]',
    '  add|run|wake: --model <model-id> (per-worker JSON model takes precedence)',
    '  add|run|wake: [--file <path>] [--timeout <sec>] [--idle-timeout <sec>] [--approval-policy <never|inherit>]',
    '  kill --swarm <id> (--name <worker> | --all) [--force]',
    '  init|run [--contract <json-file>]; status [--worker <name>]',
    '  verify --swarm <id> --check <id> [--worker <name>] [--supersedes <id>] [--approve-manual --verifier <human> [--decision pass|fail]]',
    '  land --swarm <id> --name <worker> [--apply [--kill]] [--allow-drift] [--allow-large] [--expected-patch-sha256 <sha256>] [--allow-unverified]',
    '    --kill requires --apply; after a clean land it safely removes the worker worktree.',
    '    Cleanup failure after landing prints: LANDED; KILL_FAILED: <worktreePath> (<reason>)'
  ].join('\n');
  const action = argv[0];
  if (action === '--help' || action === '-h') {
    console.log(SWARM_USAGE);
    return;
  }
  if (!['init', 'add', 'run', 'wake', 'post', 'status', 'verify', 'land', 'kill', 'prune'].includes(action)) {
    console.error(SWARM_USAGE);
    process.exitCode = 2;
    return;
  }
  const valueOptions = new Set(['--cwd', '--swarm', '--conversation', '--title', '--goal', '--name', '--author', '--message', '-m', '--concurrency', '-c', '--timeout', '--idle-timeout', '--approval-policy', '--file', '--max-chars', '--reasoning-effort', '--effort', '--model', '--board', '--expected-patch-sha256', '--max-age-hours', '--contract', '--check', '--worker', '--supersedes', '--verifier', '--decision']);
  const opts = {
    cwd: process.cwd(),
    swarmId: '',
    title: 'Codex Swarm',
    goal: '',
    name: '',
    author: 'coordinator',
    message: undefined,
    concurrency: 3,
    maxChars: 4000,
    reasoningEffort: '',
    autoKill: false,
    apply: false,
    killAfterLand: false,
    expectedPatchSha256: '',
    hasExpectedPatchSha256: false,
    all: false,
    inputFile: undefined
  };

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (['--contract', '--check', '--worker', '--supersedes', '--verifier', '--decision'].includes(a) && (!argv[i + 1] || argv[i + 1].startsWith('-'))) throw new Error(`${a} requires a value.`);
    if (a === '--help' || a === '-h') { console.log(SWARM_USAGE); return; }
    if (action === 'kill' && ((a === '--name' && (!argv[i+1] || argv[i+1].startsWith('-') || opts.name)) ||
        (a === '--all' && opts.all))) { console.error(SWARM_USAGE); process.exitCode = 2; return; }
    if (valueOptions.has(a) && i + 1 >= argv.length) throw new Error(`${a} requires a value.`);
    if (a === '--cwd') opts.cwd = resolve(argv[++i]);
    else if (a === '--swarm') opts.swarmId = argv[++i];
    else if (a === '--contract') opts.contract = argv[++i];
    else if (a === '--check') opts.check = argv[++i];
    else if (a === '--worker') opts.worker = argv[++i];
    else if (a === '--supersedes') opts.supersedes = argv[++i];
    else if (a === '--verifier') opts.verifier = argv[++i];
    else if (a === '--decision') opts.decision = argv[++i];
    else if (a === '--approve-manual') opts.approveManual = true;
    else if (a === '--conversation') opts.conversation = argv[++i];
    else if (a === '--title') opts.title = argv[++i];
    else if (a === '--goal') opts.goal = argv[++i];
    else if (a === '--name') opts.name = argv[++i];
    else if (a === '--author') opts.author = argv[++i];
    else if (a === '--message' || a === '-m') {
      if (opts.message !== undefined || opts.inputFile !== undefined) throw new Error('Conflicting input sources for --message.');
      opts.message = argv[++i];
    }
    else if (a === '--concurrency' || a === '-c') opts.concurrency = Math.max(1, Number(argv[++i]) || 3);
    else if (a === '--timeout') opts.timeout = seconds(argv[++i], a, 1);
    else if (a === '--idle-timeout') opts.idleTimeout = seconds(argv[++i], a, 0);
    else if (a === '--approval-policy') opts.approvalPolicy = policy(argv[++i]);
    else if (a === '--file' && ['add', 'run', 'wake'].includes(action)) setInput(opts, argv[++i]);
    else if (a === '--max-chars') opts.maxChars = Number(argv[++i]) || 4000;
    else if (a === '--reasoning-effort' || a === '--effort') opts.reasoningEffort = argv[++i];
    else if (a.startsWith('--model=')) opts.model = normalizeModel(a.slice('--model='.length));
    else if (a === '--model') { if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--model requires a model identifier.'); opts.model = argv[++i]; }
    else if (a === '--auto-kill') opts.autoKill = true;
    else if (a === '--board') opts.board = resolve(argv[++i]);
    else if (a === '--apply') opts.apply = true;
    else if (a === '--kill') opts.killAfterLand = true;
    else if (a.startsWith('--expected-patch-sha256=')) { opts.hasExpectedPatchSha256 = true; opts.expectedPatchSha256 = a.slice('--expected-patch-sha256='.length); }
    else if (a === '--expected-patch-sha256') { opts.hasExpectedPatchSha256 = true; opts.expectedPatchSha256 = argv[++i]; }
    else if (a === '--allow-unverified') opts.allowUnverified = true;
    else if (a === '--allow-drift') opts.allowDrift = true;
    else if (a === '--allow-large') opts.allowLarge = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--fresh') opts.fresh = true;
    else if (a === '--stale') opts.stale = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--max-age-hours') opts.maxAgeHours = Number(argv[++i]);
    else if (a === '--all') opts.all = true;
    else if (a === '-' || !a.startsWith('-')) setInput(opts, a);
    else if (action === 'land') throw new Error(`Unknown option for swarm land: ${a}`);
    else throw new Error(`Unknown option: ${a}`);
  }

  if (action === 'kill' && (Boolean(opts.name) === opts.all || opts.inputFile !== undefined)) {
    console.error(SWARM_USAGE); process.exitCode = 2; return;
  }
  opts.inputFile ??= '-';
  if (['add', 'run', 'wake'].includes(action)) {
    if (opts.message !== undefined && (action !== 'wake' || !opts.name)) throw new Error('--message requires wake --name.');
    listenForInterrupts();
  }
  if (action === 'init') {
    const { swarmId, boardFile } = initSwarm(opts);
    console.log(`Initialized Codex swarm: ${swarmId}\nBoard: ${boardFile}`);
    return;
  }

  if (action === 'run') {
    // Parse/validate first: invalid JSON or effort must not create a swarm dir.
    const specs = parseSwarmSpecs(opts);
    const { swarmId, boardFile } = initSwarm(opts);
    const ctx = loadCurrentSwarm(swarmId, opts.conversation);
    const out = await runSwarmAdd(ctx, opts, specs);
    const header = [`## Codex Swarm Run: ${swarmId} (${out.results.length} workers, concurrency=${out.count})`, `Board: ${boardFile}`];
    if (opts.autoKill && !interrupted) {
      const clean = killSwarmWorkers(ctx, { all: true, force: false });
      header.push(`Cleanup: ${clean.killed.length ? `killed ${clean.killed.join(', ')}` : 'none'}${clean.failed ? ' (dirty/unlanded worktrees preserved)' : ''}`);
    }
    console.log(renderBatch([...header, ...out.lines].join('\n'), out.results, ctx, header.join('\n')));
    if (out.anyFailed) process.exitCode = interrupted || 1;
    return;
  }

  const ctx = action === 'prune' && !opts.swarmId ? null : loadCurrentSwarm(opts.swarmId, opts.conversation);
  if (ctx && ['add', 'wake'].includes(action) && !ctx.data.conversationId) {
    const ag = resolveAgContext(opts.conversation);
    if (ag.conversationId) Object.assign(ctx.data, ag);
  }
  if (ctx && ['post', 'land'].includes(action)) {
    const ag = resolveAgContext(opts.conversation);
    if (!ctx.data.conversationId && ag.conversationId) {
      withDirLock(`${ctx.file}.lock`, () => { const latest = JSON.parse(readFileSync(ctx.file, 'utf8')); if (!latest.conversationId) Object.assign(latest, ag); writeSwarm(ctx.file, latest); ctx.data = latest; });
    }
    if (ctx.data.conversationId) updateConversationIndex(ctx.data);
  }

  if (action === 'verify') { verifyCheck(ctx, opts, writeSwarm); console.log('Verification recorded.'); return; }

  if (action === 'post') {
    const msg = opts.message || readInput(opts.inputFile);
    postToBoard(ctx.boardFile, opts.author, msg);
    console.log(`Posted to ${ctx.boardFile}`);
    return;
  }

  if (action === 'status') { handleSwarmStatus(ctx, opts); return; }

  if (action === 'add') {
    const out = await runSwarmAdd(ctx, opts);
    console.log(renderBatch([`## Codex Swarm Add (${out.results.length} workers, concurrency=${out.count})`, ...out.lines].join('\n'), out.results, ctx));
    if (out.anyFailed) process.exitCode = interrupted || 1;
    return;
  }

  if (action === 'wake') { await handleSwarmWake(ctx, opts); return; }
  if (action === 'land') { handleSwarmLand(ctx, opts); return; }

  if (action === 'kill') {
    const res = killSwarmWorkers(ctx, { all: opts.all, name: opts.name, force: opts.force });
    for (const n of res.killed) console.log(`Killed: ${n}`);
    if (res.failed) process.exitCode = 1;
    return;
  }

  if (action === 'prune') { handleSwarmPrune(opts); return; }

  console.error(SWARM_USAGE);
  process.exit(2);
}

const STATE_FILE = process.env.CODEX_STATE_FILE ? resolve(process.env.CODEX_STATE_FILE) : join(CODEX_HOME, 'codex-worker-state.json');
function recordSingle(task, options) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  withDirLock(`${STATE_FILE}.lock`, () => {
    let state; try { state = JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { state = {}; }
    const tasks = Array.isArray(state) ? state : (Array.isArray(state.tasks) ? state.tasks : []);
    const next = tasks.filter(t => t.runKey !== task.runKey); next.push(task);
    const tmp = `${STATE_FILE}.${randomUUID()}.tmp`;
    try { writeFileSync(tmp, JSON.stringify({ tasks: next.slice(-60) }, null, 2)); renameSync(tmp, STATE_FILE); } finally { rmSync(tmp, { force: true }); }
  }, options);
}
async function handleSingle(argv) {
  const SINGLE_USAGE = 'Usage: codex-dispatch.mjs single [options] [--file <path>|input-file|-] [--timeout <sec>] [--idle-timeout <sec>] [--approval-policy <never|inherit>]';
  const valueOptions = new Set(['--model', '--profile', '--reasoning-effort', '--effort', '--sandbox', '--cwd', '--conversation', '--session-id', '--timeout', '--idle-timeout', '--approval-policy', '--file', '--max-chars']);
  const o = { profile: 'default', reasoningEffort: '', sandbox: 'workspace-write', cwd: process.cwd(), maxChars: 4000 };
  for (let i=0; i<argv.length; i++) { const a=argv[i];
    if (a === '--help' || a === '-h') { console.log(SINGLE_USAGE); return; }
    if (valueOptions.has(a) && i + 1 >= argv.length) throw new Error(`${a} requires a value.`);
    if (a.startsWith('--model=')) o.model=normalizeModel(a.slice('--model='.length)); else if (a === '--model') { if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--model requires a model identifier.'); o.model=argv[++i]; } else if (a === '--profile') o.profile=argv[++i]; else if (a === '--reasoning-effort' || a === '--effort') o.reasoningEffort=argv[++i]; else if (a === '--sandbox') o.sandbox=argv[++i]; else if (a === '--cwd') o.cwd=resolve(argv[++i]);
    else if (a === '--conversation') o.conversation=argv[++i]; else if (a === '--session-id') o.sessionId=argv[++i]; else if (a === '--resume') o.resume=true;
    else if (a === '--skip-git-repo-check') o.skip=true; else if (a === '--timeout') o.timeout=seconds(argv[++i], a, 1);
    else if (a === '--idle-timeout') o.idleTimeout=seconds(argv[++i], a, 0);
    else if (a === '--approval-policy') o.approvalPolicy=policy(argv[++i]);
    else if (a === '--file') setInput(o,argv[++i]); else if (a === '--max-chars') o.maxChars=Number(argv[++i]);
    else if (a === '-' || !a.startsWith('-')) setInput(o,a); else throw new Error(`Unknown option: ${a}`);
  }
  if (o.model !== undefined) normalizeModel(o.model);
  const deadlines = limits(o);
  const ag=resolveAgContext(o.conversation), prompt=readInput(o.inputFile ?? '-');
  let previous;
  if (o.resume || o.sessionId) {
    let state; try { state=JSON.parse(readFileSync(STATE_FILE,'utf8')); } catch { state={}; }
    const tasks=Array.isArray(state) ? state : state.tasks || [];
    previous=[...tasks].reverse().find(t => t.id === 'single' && t.sessionId && t.cwd && resolve(t.cwd) === resolve(o.cwd) && (o.sessionId ? t.sessionId === o.sessionId : (ag.conversationId ? (t.conversationId === ag.conversationId || t.rootConversationId === ag.conversationId) : (!t.conversationId && !t.rootConversationId))));
    if (!o.sessionId && !previous) throw new Error('No previous single session for this conversation and cwd.');
    if (!o.sessionId) o.sessionId=previous.sessionId;
    if (o.model === undefined && previous?.model) o.model=normalizeModel(previous.model);
  }
  Object.assign(o, resolveWorkerSelection(CODEX_HOME, { profile: o.profile, model: o.model, reasoningEffort: o.reasoningEffort }));
  o.model = normalizeModel(o.model || undefined);
  o.reasoningEffort = normalizeEffort(o.reasoningEffort);
  announcePrefsOverride('single', o);
  const title=prompt.match(/^Codex Worker \[(?:default|luna|terra|sol)\]:[ \t]*([^\r\n]+)/)?.[1] || prompt.trim().split(/\r?\n/)[0]?.slice(0,140) || 'task';
  listenForInterrupts();
  const start = Date.now();
  const task = { runKey: randomUUID(), id: 'single', title: redactCredentials(title), profile: o.profile,
    model: o.model || '', reasoningEffort: o.reasoningEffort || '', sandbox: o.sandbox, cwd: o.cwd, ...ag,
    ...deadlines, pid: process.pid, childPid: null, processGroupId: null, executionId: previous?.executionId || randomUUID(),
    runAttempt: Number(previous?.runAttempt || 0) + 1, sessionId: o.sessionId || '', usage: previous?.usage || addUsage(),
    sessionUsage: previous?.sessionUsage || null, usageUncertain: previous?.usageUncertain, timedOut: false,
    status: 'running', startedAt: start, updatedAt: start };
  const codexBin = findCodexBin();
  recordSingle(task);
  const result = await runSingleCodex({ codexBin, profile: o.profile, model: o.model || '', reasoningEffort: o.reasoningEffort,
    sandbox: o.sandbox, cwd: o.cwd, title, prompt: singlePrompt(prompt), sessionId: o.sessionId, skipGitCheck: o.skip,
    ...deadlines, approvalPolicy: o.approvalPolicy, maxChars: o.maxChars,
    onProgress: p => recordSingle({ ...task, ...p, sessionUsage: p.sessionId === task.sessionId ? task.sessionUsage : null }, { timeoutMs: 150 })
  });
  recordAttempt(task, result);
  Object.assign(task, { receipt: result.receipt, receiptOutcome: result.receiptOutcome,
    status: result.interrupted ? 'interrupted' : result.timedOut ? 'timeout' : result.blocked ? 'blocked' : result.exitCode === 0 ? 'ok' : 'fail',
    blockedReason: result.blockedReason, elapsedSec: Number(result.elapsedSec), finishedAt: Date.now() });
  recordSingle(task);
  if (result.timedOut) console.error(diagnostic(result, 'single --resume', o.maxChars));
  if (result.receipt?.present && !['pass', 'blocked'].includes(result.receiptOutcome)) console.error(`[receipt] outcome=${result.receiptOutcome}`);
  if (result.stdout) console.log(result.stdout); if (result.stderrTail && result.exitCode) console.error(result.stderrTail);
  if (o.sandbox !== 'read-only' && isGitRepo(o.cwd)) { const d=getGitDiffStat(o.cwd); if (d.status || d.diffStat) console.log(`\nGit status:\n${d.status || '(clean)'}\nDiff stat:\n${d.diffStat || '(none)'}`); }
  process.exitCode=interrupted || result.exitCode;
}
const sub = process.argv[2];
if (sub === '--help' || sub === '-h') {
  console.log('Usage: codex-dispatch.mjs <single|swarm> ...');
} else if (sub === 'single') {
  handleSingle(process.argv.slice(3)).catch((e) => { console.error(e.message || e); process.exitCode = 1; });
} else if (sub === 'swarm') {
  handleSwarm(process.argv.slice(3)).catch((e) => { console.error(e.message || e); process.exitCode = interrupted || e.exitCode || 1; });
} else {
  console.error('Usage: codex-dispatch.mjs <single|swarm> ...');
  process.exit(2);
}
