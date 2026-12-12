#!/usr/bin/env node
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { withDirLock } from '../lib/dir-lock.mjs';
import { readContract, validatePaths as validateVerificationPaths, render as renderVerification, verify as verifyCheck, bump as bumpVerification, summary as summarizeVerification } from '../lib/swarm-verification.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SWARM_RECEIPT_PROMPT_LINES, redactCredentials, persistWorkerOutput, compactWorkerResult, outputReference, renderSwarmBatch, classifyWorkerOutput, captureSnapshotMeta, evaluateWorkerCompletion, evaluateLandingGate, formatGateTag } from './receipt-gate.mjs';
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

function truncateText(text, maxChars, label) {
  if (maxChars === Infinity) return String(text || '');
  const trimmed = (text || '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  const outDir = join(tmpdir(), 'codex-worker-logs');
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `${label}-${Date.now()}.txt`);
  writeFileSync(file, trimmed, 'utf8');
  const head = trimmed.slice(0, Math.floor(maxChars * 0.5));
  const tail = trimmed.slice(-Math.floor(maxChars * 0.45));
  return `${head}\n\n...[truncated ${trimmed.length - maxChars} chars; full output: ${file}]...\n\n${tail}`;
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

function runSingleCodex({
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
  timeoutSec = 600,
  maxChars = 4000,
  label = 'task',
  onProgress = null
}) {
  return new Promise((resolvePromise) => {
    let useProfile;
    let effort;
    try {
      useProfile = ensureProfileReadable(profile);
      effort = normalizeEffort(reasoningEffort);
    } catch (err) {
      resolvePromise({ receipt: classifyWorkerOutput('').receipt, receiptOutcome: 'missing', blocked: false, blockedReason: undefined, exitCode: 1, elapsedSec: '0.0', stdout: '', stderrTail: redactCredentials(err.message || err), sessionId, usage: {}, timedOut: false });
      return;
    }

    const args = ['-a', 'never', 'exec'];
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
      resolvePromise({ receipt: classifyWorkerOutput('sandbox-exec: sandbox_apply: Operation not permitted').receipt, receiptOutcome: 'blocked', exitCode: 71, elapsedSec: '0.0', stdout: '', stderrTail: 'Nested macOS Seatbelt sandbox detected (sandbox_apply: Operation not permitted). Refusing to weaken --sandbox ' + sandbox + ' to danger-full-access. Re-run outside the outer sandbox to preserve the requested permission boundary.', sessionId, usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }, timedOut: false, blocked: true, blockedReason: 'nested_sandbox' });
      return;
    }
    const startMs = Date.now();
    const child = spawn(codexBin, args, { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });

    let lineBuf = '';
    let resolvedSessionId = sessionId || '';
    let agentMessages = [];
    const usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };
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
      if (ev.type === 'thread.started' && ev.thread_id) {
        resolvedSessionId = ev.thread_id;
        if (onProgress) onProgress({ sessionId: resolvedSessionId, usage: { ...usage } });
      } else if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
        agentMessages.push(ev.item.text);
      } else if (ev.type === 'error' && ev.message) {
        stderr += `\n[codex error] ${ev.message}\n`;
      } else if (ev.type === 'turn.failed' && ev.error?.message) {
        stderr += `\n[codex turn.failed] ${ev.error.message}\n`;
      } else if (ev.type === 'turn.completed' && ev.usage) {
        const inp = Number(ev.usage.input_tokens || 0);
        const cached = Number(ev.usage.cached_input_tokens || 0);
        const out = Number(ev.usage.output_tokens || 0);
        usage.inputTokens += inp;
        usage.cachedInputTokens += cached;
        usage.outputTokens += out;
        usage.totalTokens += inp + out;
        if (onProgress) onProgress({ sessionId: resolvedSessionId, usage: { ...usage } });
      }
    }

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
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ receipt: classifyWorkerOutput('').receipt, receiptOutcome: 'missing', blocked: false, blockedReason: undefined, exitCode: 1, elapsedSec: ((Date.now() - startMs) / 1000).toFixed(1), stdout: '', stderrTail: redactCredentials(err.message || err), sessionId: resolvedSessionId, usage, timedOut: false });
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (lineBuf.trim()) handleJsonLine(lineBuf);
      const errLines = stderr.trim().split('\n').filter(Boolean);
      const finalMsg = redactCredentials(agentMessages.length ? agentMessages[agentMessages.length - 1] : '');
      const classified = classifyWorkerOutput(finalMsg);
      const blocked = code === 0 && !timedOut ? classified : { blocked: false, blockedReason: undefined };
      resolvePromise({
        receipt: classified.receipt,
        receiptOutcome: classified.outcome,
        blocked: blocked.blocked,
        blockedReason: blocked.blockedReason,
        exitCode: timedOut ? 124 : code !== 0 ? (code ?? 1) : blocked.blocked ? (blocked.blockedReason === 'nested_sandbox' ? 71 : 3) : 0,
        elapsedSec: ((Date.now() - startMs) / 1000).toFixed(1),
        stdout: truncateText(finalMsg, maxChars, label),
        stderrTail: redactCredentials(errLines.slice(-18).join('\n')),
        sessionId: resolvedSessionId,
        usage,
        timedOut
      });
    });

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
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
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
    title: opts.title,
    goal: opts.goal,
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
    if (!existsSync(boardFile)) writeFileSync(boardFile, `# ${opts.title}\n\n**Goal:** ${opts.goal || '(none)'}\n**Repo:** \`${opts.cwd}\`\n`, 'utf8');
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

// Shared add/wake run finalization: state/usage/receipt/output/gate/board/batch
// entry. Callers keep their own usage policy (add stores the run's usage, wake
// accumulates) and diff cwd so both subcommands retain their exact contracts.
function finalizeSwarmWorkerRun(ctx, worker, res, { usage, diffCwd }) {
  worker.sessionId = res.sessionId || worker.sessionId;
  worker.usage = usage;
  worker.state = res.blocked ? 'blocked' : (res.exitCode === 0 ? 'waiting' : 'failed');
  if (res.blocked) worker.blockedReason = res.blockedReason; else delete worker.blockedReason;
  worker.pid = null;
  worker.elapsedSec = res.elapsedSec;
  worker.finishedAt = Date.now();
  const diff = worker.workspace === 'share' ? getGitDiffStat(diffCwd) : { diffStat: '', diffStatSummary: '' };
  worker.diffStat = diff.diffStat;
  persistWorkerOutput(ctx.dir, worker, res);
  recordWorkerCompletion(worker, res);
  saveSwarmWorker(ctx.file, worker.name, worker);
  postToBoard(ctx.boardFile, worker.name, compactWorkerResult(worker, res, diff.diffStatSummary));
  return diff;
}

function advanceVerification(ctx) {
  if (!ctx.data.verification) return;
  withDirLock(`${ctx.file}.lock`, () => {
    const data = JSON.parse(readFileSync(ctx.file, 'utf8'));
    bumpVerification(data); writeSwarm(ctx.file, data); ctx.data = data;
  });
}

async function runSwarmAdd(ctx, opts, preParsedSpecs = null) {
  const codexBin = findCodexBin();
  const specs = preParsedSpecs || parseSwarmSpecs(opts);
  const baseIsGit = isGitRepo(ctx.data.cwd);
  const results = new Array(specs.length);
  let cursor = 0;

  const previousExecutions = Object.fromEntries(Object.entries(ctx.data.workers || {}).map(([name, w]) => [name, w.executionId || null]));
  const prepared = specs.map((s, idx) => {
    const name = String(s.name || s.id || `worker-${idx + 1}`).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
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
        const previous = ctx.data.workers[name];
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
    ctx.data.workers[name] = {
      name,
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
      executionId: randomUUID().replaceAll('-', '').slice(0, 12), outputPath: '', outputError: undefined, runAttempt: 1, receipt: null, receiptOutcome: '', completionSnapshot: null, previewSnapshot: null, landEligible: false, landBlockReasons: ['worker_running'],
      state: 'working',
      pid: process.pid,
      sessionId: '',
      usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
      startedAt: Date.now(),
      updatedAt: Date.now(),
      elapsedSec: ''
    };
    return { name, profile, model, reasoningEffort, sandbox, workspace, taskCwd, brief, skipGitCheck: !isGitRepo(taskCwd), timeout: s.timeout || opts.timeout, maxChars: s.maxChars || opts.maxChars };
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
      const prompt = [
        `You are Swarm member @${w.name} (cwd: ${w.taskCwd}).`,
        ...(ctx.data.goal ? [`Overall goal: ${ctx.data.goal}`] : []),
        `Shared board: ${ctx.boardFile} (read on demand ONLY if you need contracts posted by other members; your final report is posted to the board automatically).`,
        `--- Task ---`,
        w.brief,
        `--- Reporting Requirements ---`,
        ...SWARM_RECEIPT_PROMPT_LINES
      ].join('\n');

      const res = await runSingleCodex({
        codexBin,
        profile: w.profile,
        model: w.model,
        reasoningEffort: w.reasoningEffort,
        sandbox: w.sandbox,
        cwd: w.taskCwd,
        title: `@${w.name}`,
        prompt,
        skipGitCheck: w.skipGitCheck,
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
      results[idx] = { ...w, ...res, diffStatSummary: diff.diffStatSummary, diffStat: cur.diffStat, sessionId: cur.sessionId };
    }
  }

  const count = Math.min(opts.concurrency, prepared.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));

  let anyFailed = false;
  const lines = [];
  for (const r of results) {
    const ok = r.exitCode === 0;
    if (!ok) anyFailed = true;
    lines.push(`\n### [${ok ? 'WAITING' : `${r.blocked ? 'BLOCKED' : 'FAIL'}(${r.exitCode})`}] @${r.name} (${r.profile}${modelLabel(r.model)}${effortLabel(r.reasoningEffort)}, ${r.workspace}, ${r.elapsedSec}s, ${formatUsage(r.usage)})`);
    if (r.stdout) lines.push(r.stdout);
    lines.push(outputReference(r));
    const completed = ctx.data.workers[r.name];
    if (completed?.workspace === 'share' && !completed.landEligible) lines.push(`Gate: INELIGIBLE (${completed.landBlockReasons.join(', ')})`);
    if (r.diffStat) lines.push(`\n**Worktree diff:**\n\`\`\`\n${r.diffStat}\n\`\`\``);
    if (!ok && r.stderrTail) lines.push(`\n**Stderr:**\n\`\`\`\n${r.stderrTail}\n\`\`\``);
  }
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
          const empty = snap.isEmpty && snap.commitsAhead === 0 && snap.untrackedFiles.length === 0;
          if (!empty && !receiptMatches(w, snap)) throw new Error('worktree has unlanded changes, untracked files, or commits; land it or use --force.');
        }
        git(ctx.data.cwd, ['worktree', 'remove', '--force', w.worktreePath], { stdio: ['ignore', 'ignore', 'pipe'] });
      }
      w.state = 'killed'; w.pid = null; w.finishedAt = Date.now();
      saveSwarmWorker(ctx.file, n, w);
      killed.push(n);
    } catch (e) { failed = true; console.error(`Cannot kill @${n}: ${e.message}`); }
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
    lines.push(`- @${w.name} [${w.state}] (${w.profile}${modelLabel(w.model)}${effortLabel(w.reasoningEffort)}, ${w.sandbox}, ${w.workspace}, ${formatUsage(w.usage)}${w.wakeCount ? `, wakes=${w.wakeCount}` : ''}${wtNote}${w.workspace === 'share' ? ` | gate=${ctx.data.verification && !snap && w.state !== 'working' && w.state !== 'killed' ? 'unknown' : formatGateTag(w, snap)}` : ''})`);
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
    const msg = opts.message || readInput(opts.inputFile).trim();
    targets = [{ name: opts.name, message: msg, fresh: opts.fresh }];
  } else {
    const parsed = JSON.parse(readInput(opts.inputFile).trim());
    targets = Array.isArray(parsed) ? parsed : [parsed];
  }

  if (opts.model !== undefined) normalizeModel(opts.model);
  for (const t of targets) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) throw new Error('Each wake target must be a JSON object.');
    if (Object.hasOwn(t, 'model')) normalizeModel(t.model);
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
      const selection = resolveWorkerSelection(CODEX_HOME, { profile: t.profile || w.profile, model: t.model ?? opts.model ?? w.model, reasoningEffort: t.reasoningEffort || opts.reasoningEffort || w.reasoningEffort });
      const profile = selection.profile;
      const model = normalizeModel(selection.model || undefined);
      const reasoningEffort = normalizeEffort(selection.reasoningEffort);
      announcePrefsOverride(`@${w.name}`, { ...selection, model, reasoningEffort });
      const fresh = opts.fresh || t.fresh === true;
      if (fresh) w.sessionId = '';
      w.wakeCount = (w.wakeCount || 0) + 1;
      if (w.wakeCount >= 2 && !fresh) console.error(`@${w.name}: consider recording a summary or using --fresh.`);
      const prevUsage = w.usage || {};
      w.profile = profile;
      w.model = model;
      w.reasoningEffort = reasoningEffort;
      const startWake = () => {
        const latestWorker = JSON.parse(readFileSync(ctx.file, 'utf8')).workers[w.name];
        if (!latestWorker || latestWorker.state === 'killed' || latestWorker.state === 'working') throw new Error(`Worker @${w.name} is no longer available for wake.`);
        w.executionId = latestWorker.executionId || randomUUID().replaceAll('-', '').slice(0, 12);
        w.outputPath = '';
        w.outputError = undefined;
        w.runAttempt = latestWorker.runAttempt;
        w.landReceipt = latestWorker.landReceipt;
        w.state = 'working';
        Object.assign(w, { runAttempt: Number(w.runAttempt || 0) + 1, receipt: null, receiptOutcome: '', completionSnapshot: null, previewSnapshot: null, landEligible: false, landBlockReasons: ['worker_running'] });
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

      postToBoard(ctx.boardFile, 'coordinator', `@${w.name} (${profile}${modelLabel(model)}${effortLabel(reasoningEffort)}): ${t.message}`);
      const prompt = [
        `Coordinator woke @${w.name} (re-read shared board ${ctx.boardFile} on demand ONLY if you need updated cross-member contracts):`,
        t.message,
        ...SWARM_RECEIPT_PROMPT_LINES
      ].join('\n');

      const res = await runSingleCodex({
        codexBin,
        profile,
        model,
        reasoningEffort,
        sandbox: w.sandbox,
        cwd: w.cwd,
        title: `@${w.name}`,
        prompt,
        sessionId: w.sessionId,
        skipGitCheck: !isGitRepo(w.cwd),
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
      results[idx] = { name: w.name, profile, model, reasoningEffort, ...res, diffStatSummary: diff.diffStatSummary, diffStat: w.diffStat };
    }
  }

  await Promise.all(Array.from({ length: Math.min(opts.concurrency, targets.length) }, () => wakeWorker()));
  let anyFailed = false;
  const lines = [`## Codex Swarm Wake (${results.length} workers)`];
  for (const r of results) {
    const ok = r.exitCode === 0;
    if (!ok) anyFailed = true;
    lines.push(`\n### [${ok ? 'WAITING' : `${r.blocked ? 'BLOCKED' : 'FAIL'}(${r.exitCode})`}] @${r.name} (${r.profile || 'default'}${modelLabel(r.model)}${effortLabel(r.reasoningEffort)}, ${r.elapsedSec}s, ${formatUsage(r.usage)})`);
    if (r.stdout) lines.push(r.stdout);
    lines.push(outputReference(r));
    const completed = ctx.data.workers[r.name];
    if (completed?.workspace === 'share' && !completed.landEligible) lines.push(`Gate: INELIGIBLE (${completed.landBlockReasons.join(', ')})`);
    if (r.diffStat) lines.push(`\n**Worktree diff:**\n\`\`\`\n${r.diffStat}\n\`\`\``);
    if (!ok && r.stderrTail) lines.push(`\n**Stderr:**\n\`\`\`\n${r.stderrTail}\n\`\`\``);
  }
  console.log(renderSwarmBatch(lines.join('\n'), results, ctx));
  if (anyFailed) process.exit(1);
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
      if (isPidAlive(w?.pid)) { console.log(`Skipped ${path}: worker PID is alive.`); continue; }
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
  const valueOptions = new Set(['--cwd', '--swarm', '--conversation', '--title', '--goal', '--name', '--author', '--message', '-m', '--concurrency', '-c', '--timeout', '--max-chars', '--reasoning-effort', '--effort', '--model', '--board', '--expected-patch-sha256', '--max-age-hours', '--contract', '--check', '--worker', '--supersedes', '--verifier', '--decision']);
  const opts = {
    cwd: process.cwd(),
    swarmId: '',
    title: 'Codex Swarm',
    goal: '',
    name: '',
    author: 'coordinator',
    message: '',
    concurrency: 3,
    timeout: 600,
    maxChars: 4000,
    reasoningEffort: '',
    autoKill: false,
    apply: false,
    killAfterLand: false,
    expectedPatchSha256: '',
    hasExpectedPatchSha256: false,
    all: false,
    inputFile: '-'
  };

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (['--contract', '--check', '--worker', '--supersedes', '--verifier', '--decision'].includes(a) && (!argv[i + 1] || argv[i + 1].startsWith('-'))) throw new Error(`${a} requires a value.`);
    if (a === '--help' || a === '-h') { console.log(SWARM_USAGE); return; }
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
    else if (a === '--message' || a === '-m') opts.message = argv[++i];
    else if (a === '--concurrency' || a === '-c') opts.concurrency = Math.max(1, Number(argv[++i]) || 3);
    else if (a === '--timeout') opts.timeout = Number(argv[++i]) || 600;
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
    else if (a === '-' || !a.startsWith('-')) opts.inputFile = a;
    else if (action === 'land') throw new Error(`Unknown option for swarm land: ${a}`);
    else throw new Error(`Unknown option: ${a}`);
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
    if (opts.autoKill) {
      const clean = killSwarmWorkers(ctx, { all: true, force: false });
      header.push(`Cleanup: ${clean.killed.length ? `killed ${clean.killed.join(', ')}` : 'none'}${clean.failed ? ' (dirty/unlanded worktrees preserved)' : ''}`);
    }
    console.log(renderSwarmBatch([...header, ...out.lines].join('\n'), out.results, ctx, header.join('\n')));
    if (out.anyFailed) process.exit(1);
    return;
  }

  const ctx = action === 'prune' && !opts.swarmId ? null : loadCurrentSwarm(opts.swarmId, opts.conversation);
  if (ctx && ['add', 'wake', 'post', 'land'].includes(action)) {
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
    console.log(renderSwarmBatch([`## Codex Swarm Add (${out.results.length} workers, concurrency=${out.count})`, ...out.lines].join('\n'), out.results, ctx));
    if (out.anyFailed) process.exit(1);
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
function recordSingle(task) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  withDirLock(`${STATE_FILE}.lock`, () => {
    let state; try { state = JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { state = {}; }
    const tasks = Array.isArray(state) ? state : (Array.isArray(state.tasks) ? state.tasks : []);
    const next = tasks.filter(t => t.runKey !== task.runKey); next.push(task);
    const tmp = `${STATE_FILE}.${randomUUID()}.tmp`;
    try { writeFileSync(tmp, JSON.stringify({ tasks: next.slice(-60) }, null, 2)); renameSync(tmp, STATE_FILE); } finally { rmSync(tmp, { force: true }); }
  });
}
async function handleSingle(argv) {
  const SINGLE_USAGE = 'Usage: codex-dispatch.mjs single [options] [input-file|-]';
  const valueOptions = new Set(['--model', '--profile', '--reasoning-effort', '--effort', '--sandbox', '--cwd', '--conversation', '--session-id', '--timeout', '--max-chars']);
  const o = { profile: 'default', reasoningEffort: '', sandbox: 'workspace-write', cwd: process.cwd(), timeout: 600, maxChars: 4000, input: '-' };
  for (let i=0; i<argv.length; i++) { const a=argv[i];
    if (a === '--help' || a === '-h') { console.log(SINGLE_USAGE); return; }
    if (valueOptions.has(a) && i + 1 >= argv.length) throw new Error(`${a} requires a value.`);
    if (a.startsWith('--model=')) o.model=normalizeModel(a.slice('--model='.length)); else if (a === '--model') { if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--model requires a model identifier.'); o.model=argv[++i]; } else if (a === '--profile') o.profile=argv[++i]; else if (a === '--reasoning-effort' || a === '--effort') o.reasoningEffort=argv[++i]; else if (a === '--sandbox') o.sandbox=argv[++i]; else if (a === '--cwd') o.cwd=resolve(argv[++i]);
    else if (a === '--conversation') o.conversation=argv[++i]; else if (a === '--session-id') o.sessionId=argv[++i]; else if (a === '--resume') o.resume=true;
    else if (a === '--skip-git-repo-check') o.skip=true; else if (a === '--timeout') o.timeout=Number(argv[++i]); else if (a === '--max-chars') o.maxChars=Number(argv[++i]);
    else if (a === '-' || !a.startsWith('-')) o.input=a; else throw new Error(`Unknown option: ${a}`);
  }
  if (o.model !== undefined) normalizeModel(o.model);
  const ag=resolveAgContext(o.conversation), prompt=readInput(o.input);
  if (o.resume || o.sessionId) {
    let state; try { state=JSON.parse(readFileSync(STATE_FILE,'utf8')); } catch { state={}; }
    const tasks=Array.isArray(state) ? state : state.tasks || [];
    const previous=[...tasks].reverse().find(t => t.id === 'single' && t.sessionId && t.cwd && resolve(t.cwd) === resolve(o.cwd) && (o.sessionId ? t.sessionId === o.sessionId : (ag.conversationId ? (t.conversationId === ag.conversationId || t.rootConversationId === ag.conversationId) : (!t.conversationId && !t.rootConversationId))));
    if (!o.sessionId && !previous) throw new Error('No previous single session for this conversation and cwd.');
    if (!o.sessionId) o.sessionId=previous.sessionId;
    if (o.model === undefined && previous?.model) o.model=normalizeModel(previous.model);
  }
  Object.assign(o, resolveWorkerSelection(CODEX_HOME, { profile: o.profile, model: o.model, reasoningEffort: o.reasoningEffort }));
  o.model = normalizeModel(o.model || undefined);
  o.reasoningEffort = normalizeEffort(o.reasoningEffort);
  announcePrefsOverride('single', o);
  const title=prompt.match(/^Codex Worker \[(?:default|luna|terra|sol)\]:[ \t]*([^\r\n]+)/)?.[1] || prompt.trim().split(/\r?\n/)[0]?.slice(0,140) || 'task';
  const start=Date.now(), task={ runKey: randomUUID(), id:'single', title, profile:o.profile, model:o.model || '', reasoningEffort:o.reasoningEffort || '', sandbox:o.sandbox, cwd:o.cwd, ...ag, pid:process.pid, sessionId:o.sessionId || '', usage:{}, status:'running', startedAt:start, updatedAt:start };
  const codexBin=findCodexBin(); recordSingle(task);
  const result=await runSingleCodex({ codexBin, profile:o.profile, model:o.model || '', reasoningEffort:o.reasoningEffort, sandbox:o.sandbox, cwd:o.cwd, title, prompt, sessionId:o.sessionId, skipGitCheck:o.skip, timeoutSec:o.timeout, maxChars:o.maxChars, onProgress: p => { Object.assign(task,p,{updatedAt:Date.now()}); recordSingle(task); } });
  Object.assign(task,{receipt:result.receipt || classifyWorkerOutput('').receipt, receiptOutcome:result.receiptOutcome || 'missing', pid:null, sessionId:result.sessionId, usage:result.usage, status:result.blocked?'blocked':(result.exitCode===0?'ok':'fail'), blockedReason:result.blockedReason, elapsedSec:Number(result.elapsedSec), updatedAt:Date.now(), finishedAt:Date.now()}); recordSingle(task);
  if (result.receipt?.present && !['pass', 'blocked'].includes(result.receiptOutcome)) console.error(`[receipt] outcome=${result.receiptOutcome}`);
  if (result.stdout) console.log(result.stdout); if (result.stderrTail && result.exitCode) console.error(result.stderrTail);
  if (o.sandbox !== 'read-only' && isGitRepo(o.cwd)) { const d=getGitDiffStat(o.cwd); if (d.status || d.diffStat) console.log(`\nGit status:\n${d.status || '(clean)'}\nDiff stat:\n${d.diffStat || '(none)'}`); }
  process.exitCode=result.exitCode;
}
const sub = process.argv[2];
if (sub === '--help' || sub === '-h') {
  console.log('Usage: codex-dispatch.mjs <single|swarm> ...');
} else if (sub === 'single') {
  handleSingle(process.argv.slice(3)).catch((e) => { console.error(e.message || e); process.exitCode = 1; });
} else if (sub === 'swarm') {
  handleSwarm(process.argv.slice(3)).catch((e) => { console.error(e.message || e); process.exit(e.exitCode || 1); });
} else {
  console.error('Usage: codex-dispatch.mjs <single|swarm> ...');
  process.exit(2);
}
