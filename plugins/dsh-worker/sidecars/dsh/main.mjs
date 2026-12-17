import { publicVerification } from '../../lib/swarm-verification.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readPrefs, writePrefs, readTierCatalog, resolveAuthConfig, publicAuthProfiles, switchAuthProfile } from '../../lib/prefs.mjs';
import { getUpdateStatus, dismissUpdateVersion } from '../../lib/update-check.mjs';

export { resolveAuthConfig };

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '../..');
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');

const sessionCache = new Map();
const balanceCache = new Map();
const modelsCache = new Map();
const BALANCE_CACHE_MS = 60_000;
const MODELS_CACHE_MS = 5 * 60_000;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; }
}

function formatLocalTime(fullTime) {
  const m = String(fullTime || '').match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  if (m) {
    const d = new Date(`${m[1]}T${m[2]}Z`);
    if (!Number.isNaN(d.getTime())) {
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
  }
  return String(fullTime || '').match(/\b(\d{2}:\d{2})/)?.[1] || fullTime;
}


export function isPeakBeijing(tsMs = Date.now()) {
  const date = new Date(tsMs);
  const day = date.getUTCDay(), hour = date.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

export function estimateCostCny(usage, tierOrModel, tsMs = Date.now()) {
  const pro = String(tierOrModel || '').toLowerCase().includes('pro');
  const rates = pro ? [4.5, 0.15, 13.5] : [1, 0.02, 4];
  return ((Number(usage?.inputTokens) || 0) * rates[0] + (Number(usage?.cacheReadTokens) || 0) * rates[1] + (Number(usage?.outputTokens) || 0) * rates[2]) * (isPeakBeijing(tsMs) ? 2 : 1) / 1e6;
}

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

function formatBalanceAmount(amount, currency) {
  const value = Number(amount);
  const formatted = Number.isFinite(value) ? value.toFixed(2) : '0.00';
  if (currency === 'CNY') return `¥${formatted}`;
  if (currency === 'USD') return `$${formatted}`;
  return `${formatted} ${currency || ''}`.trim();
}

export async function fetchApiBalance({ apiKey = process.env.DEEPSEEK_API_KEY, baseUrl = process.env.DEEPSEEK_BASE_URL, fetchImpl = globalThis.fetch } = {}) {
  if (!apiKey || typeof fetchImpl !== 'function') return null;
  const keyFingerprint = createHash('sha256').update(String(apiKey)).update('\0').update(normalizeBaseUrl(baseUrl)).digest('hex');
  const cached = balanceCache.get(keyFingerprint);
  if (cached && Date.now() - cached.at < BALANCE_CACHE_MS) return cached.value;

  let value = null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetchImpl(`${normalizeBaseUrl(baseUrl)}/user/balance`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: controller.signal
    });
    if (response?.ok) {
      const payload = await response.json();
      const info = payload?.balance_infos?.[0];
      if (info && typeof info === 'object') {
        const currency = String(info.currency || '');
        const total = Number(info.total_balance);
        const granted = Number(info.granted_balance);
        const toppedUp = Number(info.topped_up_balance);
        if ([total, granted, toppedUp].every(Number.isFinite)) {
          value = {
            available: Boolean(payload.is_available), currency, total, granted, toppedUp,
            formatted: formatBalanceAmount(total, currency)
          };
        }
      }
    }
  } catch {
    // Balance is optional; keep status polling quiet when the endpoint is unavailable.
  } finally {
    clearTimeout(timeout);
  }
  balanceCache.set(keyFingerprint, { at: Date.now(), value });
  return value;
}

function modelsEndpointFor(auth) {
  if (!auth || auth.mode !== 'api' || !auth.apiKey) return '';
  if (auth.provider === 'opencode-go') {
    const base = String(auth.baseUrl || 'https://opencode.ai/zen/go/v1').trim().replace(/\/+$/, '');
    return `${base}/models`;
  }
  const raw = String(auth.baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  return `${raw}/models`;
}

export async function fetchApiModels({ auth, fetchImpl = globalThis.fetch } = {}) {
  const endpoint = modelsEndpointFor(auth);
  if (!endpoint || typeof fetchImpl !== 'function') return [];
  const allowKey = Array.isArray(auth.allowedModels) ? auth.allowedModels.join(',') : '';
  const keyFingerprint = createHash('sha256').update(String(auth.apiKey)).update('\0').update(endpoint).update('\0').update(allowKey).digest('hex');
  const cached = modelsCache.get(keyFingerprint);
  if (cached && Date.now() - cached.at < MODELS_CACHE_MS) return cached.value;

  let value = [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${auth.apiKey}`, Accept: 'application/json' },
      signal: controller.signal
    });
    if (response?.ok) {
      const payload = await response.json();
      const raw = Array.isArray(payload?.data) ? payload.data : [];
      const allowSet = Array.isArray(auth.allowedModels) && auth.allowedModels.length ? new Set(auth.allowedModels) : null;
      const seen = new Set();
      for (const item of raw) {
        const id = String(item?.id || '').trim();
        if (!id || id.includes(auth.apiKey) || seen.has(id)) continue;
        if (allowSet && !allowSet.has(id)) continue;
        seen.add(id);
        const name = String(item?.name || id).trim();
        value.push({ id, name: name.includes(auth.apiKey) ? id : name });
      }
    }
  } catch {
    // Model discovery is optional; fall back quietly when offline or unsupported.
  } finally {
    clearTimeout(timeout);
  }
  modelsCache.set(keyFingerprint, { at: Date.now(), value });
  return value;
}

const transcriptCache = new Map();
function timestamp(value) { return typeof value === 'number' ? value : (Date.parse(value) || 0); }
function defaultAppDataDirs() {
  const dirs = [join(homedir(), '.gemini', 'antigravity'), join(homedir(), '.gemini', 'antigravity-ide')];
  let dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dir) {
    dir = resolve(dir);
    while (true) { if (dir.endsWith('/sidecar_data')) { dirs.unshift(dirname(dir)); break; } const parent = dirname(dir); if (parent === dir) break; dir = parent; }
  }
  return dirs;
}
function ownedSwarms(conversationId, appDataDirs) {
  const ids = new Set();
  if (!conversationId || conversationId === '.' || conversationId === '..' || /[\\/]/.test(conversationId)) return ids;
  for (const base of appDataDirs) {
    const file = join(base, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = statSync(file), key = `${st.mtimeMs}:${st.size}`;
      let cached = transcriptCache.get(file);
      if (!cached || cached.key !== key) {
        const raw = readFileSync(file, 'utf8');
        const found = new Set();
        for (const line of raw.split('\n')) {
          let entry;
          try { entry = JSON.parse(line); } catch { continue; }
          if (entry?.type !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
          for (const toolCall of entry.tool_calls) {
            if (toolCall?.name !== 'run_command') continue;
            let args = toolCall.args;
            if (typeof args === 'string') {
              try { args = JSON.parse(args); } catch { continue; }
            }
            const commandLine = args?.CommandLine;
            if (typeof commandLine !== 'string' || !/\bdsh-dispatch\b|\bswarm\s+(?:init|run)\b/i.test(commandLine)) continue;
            for (const m of commandLine.matchAll(/--swarm(?:=|\s+)["']?([a-zA-Z0-9_-]+)/g)) found.add(m[1]);
          }
        }
        cached = { key, found, model: [...raw.matchAll(/"model":"([\w.-]+)"/g)].at(-1)?.[1] || '' }; transcriptCache.set(file, cached);
      }
      for (const id of cached.found) ids.add(id);
    } catch {}
  }
  return ids;
}
// Antigravity records the coordinator model per step, e.g. claude-opus-5-5-medium -> Claude Opus 5.5 · Medium.
function coordinatorInfo(id) {
  if (!id) return null;
  const parts = String(id).split('-').filter(Boolean);
  const effort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(parts.at(-1)) ? parts.pop() : '';
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  return { id, name: parts.map(p => /^\d+$/.test(p) ? p : cap(p)).join(' ').replace(/(\d) (?=\d)/g, '$1.'), effort: effort ? cap(effort) : '' };
}
function coordinatorFor(conversationId, appDataDirs) {
  if (!conversationId) return null;
  ownedSwarms(conversationId, appDataDirs);
  for (const base of appDataDirs) {
    const cached = transcriptCache.get(join(base, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'));
    if (cached?.model) return coordinatorInfo(cached.model);
  }
  return null;
}
function summarizeBoardBody(body, isCoordinator) {
  const cleaned = body.replace(/\*\*/g, '').replace(/`/g, '').replace(/^[ \t]*(?:[-•]|\d+\.)[ \t]+/gm, '').replace(/^\s*结果\s*[:：]\s*/, '');
  const flattened = cleaned.replace(/\s+/g, ' ').trim();
  const structured = !isCoordinator && (
    /(?:^|\n)\s*(?:Output:|Output-Error:|diffstat:|status:\s)/i.test(cleaned) ||
    /^```ya?ml\b/i.test(body.trim())
  );
  let headline = flattened;
  if (structured) {
    const first = body.split(/\r?\n/)
      .filter(line => !/^\s*```/.test(line))
      .map(line => line.replace(/\*\*/g, '').replace(/`/g, '').replace(/^[ \t]*(?:[-•]|\d+\.)[ \t]+/, '').replace(/^\s*结果\s*[:：]\s*/, '').replace(/\s+/g, ' ').trim())
      .find(Boolean);
    headline = first || flattened;
  }
  const summary = headline.length > 84 ? `${headline.slice(0, 83)}…` : headline;
  const activitySummary = headline.length > 96 ? `${headline.slice(0, 95)}…` : headline;
  return { summary, activitySummary, hasMore: body.length > summary.length + 10 || (body.includes('\n') && body.length > summary.length) };
}

function parseWorkspaces(value) {
  try { const a = typeof value === 'string' ? JSON.parse(value) : value; return Array.isArray(a) ? a.map(v => { try { return v.startsWith('file:') ? fileURLToPath(v) : v; } catch { return ''; } }).filter(Boolean).map(v => resolve(v)) : []; } catch { return []; }
}
function readLatestSwarm(swarmsDir, conversationId, appDataDirs, workspaces = []) {
  try {
    let data, dir;
    if (conversationId) {
      const owned = ownedSwarms(conversationId, appDataDirs);
      const candidates = [];
      for (const entry of readdirSync(swarmsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          const candidate = JSON.parse(readFileSync(join(swarmsDir, entry.name, 'swarm.json'), 'utf8'));
          if (candidate.conversationId === conversationId || candidate.rootConversationId === conversationId || (!candidate.conversationId && owned.has(candidate.swarmId))) candidates.push({ data: candidate, dir: join(swarmsDir, entry.name) });
        } catch {}
      }
      candidates.sort((a, b) => timestamp(b.data.updatedAt) - timestamp(a.data.updatedAt));
      if (!candidates.length) return null;
      ({ data, dir } = candidates[0]);
    } else if (workspaces.length) {
      const candidates = readdirSync(swarmsDir, { withFileTypes: true }).filter(e => e.isDirectory()).flatMap(e => { try { const candidate = JSON.parse(readFileSync(join(swarmsDir, e.name, 'swarm.json'), 'utf8')); const cwd = candidate.cwd && resolve(candidate.cwd); return cwd && workspaces.some(ws => cwd === ws || cwd.startsWith(`${ws}${sep}`)) ? [{ data: candidate, dir: join(swarmsDir, e.name) }] : []; } catch { return []; } }).sort((a, b) => timestamp(b.data.updatedAt) - timestamp(a.data.updatedAt));
      if (!candidates.length) return null;
      ({ data, dir } = candidates[0]);
    } else {
      const { swarmId } = JSON.parse(readFileSync(join(swarmsDir, 'current.json'), 'utf8'));
      if (!swarmId || !/^[a-zA-Z0-9_-]+$/.test(swarmId)) return null;
      dir = join(swarmsDir, swarmId);
      data = JSON.parse(readFileSync(join(dir, 'swarm.json'), 'utf8'));
    }
    const boardPath = data.boardFile || join(dir, 'board.md');
    const boardPosts = [];
    const activity = {};
    let allBoardPosts = [];
    if (existsSync(boardPath)) {
      const raw = readFileSync(boardPath, 'utf8');
      const headers = [...raw.matchAll(/^### \[([^\]]+)\]\s+@([^\s]+)[^\n]*$/gm)];
      const occurrences = new Map();
      const posts = headers.map((match, index) => {
        const fullTime = match[1];
        const author = match[2];
        const isCoordinator = author.toLowerCase() === 'coordinator';
        const key = `${fullTime}:${author}`;
        const occurrence = occurrences.get(key) || 0;
        occurrences.set(key, occurrence + 1);
        let body = raw.slice(match.index + match[0].length, headers[index + 1]?.index ?? raw.length).trim();
        let target = null;
        const assignment = body.match(/^@([^\s:(]+)(?:\s*\([^\n]*?\))?\s*[:：]\s*/);
        if (assignment && (isCoordinator || assignment[1] !== author)) {
          target = assignment[1];
          if (isCoordinator) body = body.slice(assignment[0].length);
        }
        body = body.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim().slice(0, 1600);
        const { summary, activitySummary, hasMore } = summarizeBoardBody(body, isCoordinator);
        if (target) {
          const task = isCoordinator ? activitySummary : activitySummary.replace(/^@[^\s:(]+(?:\s*\([^\n]*?\))?\s*[:：]\s*/, '').slice(0, 96);
          activity[target] = { ...activity[target], dispatchedBy: author, currentTask: task };
        }
        if (!isCoordinator) activity[author] = { ...activity[author], lastReport: activitySummary };
        return {
          id: `${key}:${occurrence}`,
          time: formatLocalTime(fullTime),
          fullTime, author, isCoordinator, target: isCoordinator ? target : null, agentId: isCoordinator ? target : author, summary, body,
          hasMore,
          head: `${fullTime} · @${author}`
        };
      });
      allBoardPosts = posts.reverse();
      boardPosts.push(...allBoardPosts.slice(0, 8));
    }
    return { data, boardPosts, allBoardPosts, activity };
  } catch {
    return null;
  }
}

function readSingleState(stateFile) {
  try {
    if (!existsSync(stateFile)) return { tasks: [] };
    const data = JSON.parse(readFileSync(stateFile, 'utf8'));
    return Array.isArray(data.tasks) ? data : { tasks: [] };
  } catch { return { tasks: [] }; }
}

function listRecentSessionFiles(sessionsDir, limit = 6) {
  if (!existsSync(sessionsDir)) return [];
  const found = [];
  try {
    for (const proj of readdirSync(sessionsDir)) {
      const projDir = join(sessionsDir, proj);
      try { if (!statSync(projDir).isDirectory()) continue; } catch { continue; }
      for (const sess of readdirSync(projDir)) {
        const zstdFile = join(projDir, sess, 'session.v4.jsonl.zstd');
        try {
          const fst = statSync(zstdFile);
          found.push({ id: sess, path: zstdFile, mtimeMs: fst.mtimeMs, size: fst.size });
        } catch { /* skip */ }
      }
    }
  } catch { /* ignore */ }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit);
}

function zstdRead(filePath) {
  return new Promise((resolve) => {
    execFile('zstd', ['-dc', filePath], { maxBuffer: 8 * 1024 * 1024, timeout: 4000 }, (err, stdout) => {
      resolve(err ? '' : (stdout || ''));
    });
  });
}

async function parseSession(entry) {
  const key = `${entry.mtimeMs}:${entry.size}`;
  const cached = sessionCache.get(entry.path);
  if (cached && cached.key === key) return cached.info;
  const raw = await zstdRead(entry.path);
  let model = '', effort = '', inputTokens = 0, outputTokens = 0, cacheReadTokens = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type === 'request/header') {
      const cfg = obj?.data?.header?.config;
      if (cfg?.model) model = cfg.model;
      if (cfg?.reasoningEffort) effort = cfg.reasoningEffort;
    } else if (obj.type === 'assistant/message') {
      const u = obj?.data?.message?.usage || obj?.data?.usage;
      if (u) {
        inputTokens += Number(u.inputTokens || u.input || 0);
        outputTokens += Number(u.outputTokens || u.output || 0);
        cacheReadTokens += Number(u.cacheReadTokens || u.cacheRead || 0);
      }
    }
  }
  const usage = { inputTokens, outputTokens, cacheReadTokens, totalTokens: inputTokens + outputTokens + cacheReadTokens };
  const info = { id: entry.id, model: model || 'deepseek-flash', effort: effort || 'high', ...usage, updatedAt: entry.mtimeMs };
  sessionCache.set(entry.path, { key, info });
  return info;
}

export async function getStatus(query = {}, options = {}) {
  const updateCheck = options.updateCheck ?? (Object.keys(options).length === 0 ? {} : { enabled: false });
  const dshHome = options.dshHome || query.dshHome || DSH_HOME;
  const appDataDirs = options.appDataDirs || query.appDataDirs || defaultAppDataDirs();
  const conversationId = String(query.conversationId || '');
  const now = Date.now();
  const swarmInfo = readLatestSwarm(join(dshHome, 'swarms'), conversationId, appDataDirs, parseWorkspaces(query.workspaces));
  const singleState = readSingleState(join(dshHome, 'dsh-worker-state.json'));
  const tasks = singleState.tasks.filter(t => !conversationId || t.conversationId === conversationId || t.rootConversationId === conversationId);
  const knownIds = new Set(tasks.map(t => t.sessionId).filter(Boolean));
  for (const w of Object.values(swarmInfo?.data?.workers || {})) if (w.sessionId) knownIds.add(w.sessionId);
  const files = listRecentSessionFiles(join(dshHome, 'sessions'), conversationId ? Infinity : 6).filter(f => !conversationId || knownIds.has(f.id)).slice(0, 6);
  const sessions = await Promise.all(files.map(parseSession));
  const auth = Object.hasOwn(options, 'apiKey')
    ? (options.apiKey ? { mode: 'api', apiKey: options.apiKey, baseUrl: options.baseUrl || '' } : { mode: 'desktop' })
    : resolveAuthConfig(dshHome);
  const [balance, models, update] = await Promise.all([
    (auth.mode === 'api' && auth.provider !== 'opencode-go')
      ? fetchApiBalance({ apiKey: auth.apiKey, baseUrl: options.baseUrl ?? auth.baseUrl, fetchImpl: options.fetchImpl })
      : Promise.resolve(null),
    fetchApiModels({ auth, fetchImpl: options.fetchImpl }),
    getUpdateStatus(PLUGIN_ROOT, updateCheck).catch(() => null)
  ]);
  const swarmUpdated = timestamp(swarmInfo?.data?.updatedAt);
  const isLive = task => {
    const start = timestamp(task.startedAt || task.updatedAt);
    const lifetime = task.effectiveTimeoutSec > 0 ? task.effectiveTimeoutSec * 1000 : 20 * 60_000;
    return now <= start + lifetime && (isPidAlive(task.pid) || isPidAlive(task.childPid));
  };
  const isRunning = t => t.status === 'running' && isLive(t);
  const latestSingle = tasks.slice().sort((a, b) => timestamp(b.updatedAt || b.finishedAt || b.startedAt) - timestamp(a.updatedAt || a.finishedAt || a.startedAt))[0];
  const runningSingles = tasks.filter(isRunning).sort((a, b) => timestamp(b.updatedAt || b.startedAt) - timestamp(a.updatedAt || a.startedAt));
  const runningSingle = runningSingles[0];
  const selectedSingle = runningSingle || latestSingle;
  const singleUpdated = timestamp(selectedSingle?.updatedAt || selectedSingle?.finishedAt || selectedSingle?.startedAt);
  const swarmRunning = Object.values(swarmInfo?.data?.workers || {}).some(w => w.state === 'working' && isLive(w));

  let swarmMeta = null;
  let boardPosts = [];
  let displayedAgents = [];
  let delegationFlow = [];
  let allBoardPosts = [];
  let displayState = 'idle';

  const useSwarm = swarmInfo && (swarmRunning || (!runningSingle && (!selectedSingle || swarmUpdated >= singleUpdated)));

  if (useSwarm) {
    swarmMeta = { id: swarmInfo.data.swarmId, title: swarmInfo.data.title, goal: swarmInfo.data.goal, verification: publicVerification(swarmInfo.data) };
    boardPosts = swarmInfo.boardPosts;
    allBoardPosts = swarmInfo.allBoardPosts;
    const workers = Object.values(swarmInfo.data.workers || {}).map((w) => {
      const running = w.state === 'working' && isLive(w);
      const activity = swarmInfo.activity[w.name] || {};
      return {
        id: w.name,
        title: `@${w.name}`,
        tier: w.tier,
        effort: w.effort,
        mode: w.mode,
        workspace: w.workspace,
        status: running ? 'running' : (w.state === 'working' ? 'waiting' : w.state),
        usage: w.usage,
        elapsedSec: w.elapsedSec,
        startedAt: w.startedAt,
        finishedAt: w.finishedAt,
        updatedAt: w.updatedAt,
        model: w.model,
        dispatchedBy: activity.dispatchedBy || 'coordinator',
        currentTask: activity.currentTask || '',
        lastReport: activity.lastReport || '',
        lastActivity: w.lastActivity,
        lastActivityAt: w.lastActivityAt,
        activityText: running ? (w.lastActivity || activity.currentTask || activity.lastReport || '') : (activity.lastReport || activity.currentTask || '')
      };
    });
    delegationFlow = workers.map(w => ({ id: w.id, name: w.title, from: w.dispatchedBy, status: w.status, task: w.currentTask })).sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'));
    const active = workers.filter((w) => w.status === 'running');
    displayState = active.length > 0 ? 'active' : (workers.length > 0 ? 'last' : 'idle');
    displayedAgents = active.length > 0 ? active : workers;
  } else if (selectedSingle) {
    const liveSingles = runningSingles.length ? runningSingles : [selectedSingle];
    displayState = runningSingles.length ? 'active' : 'last';
    displayedAgents = liveSingles.map(t => {
      const running = isRunning(t);
      return {
        ...t,
        id: t.runKey || t.sessionId || t.id,
        status: running ? 'running' : (t.status === 'running' ? 'waiting' : t.status),
        dispatchedBy: 'coordinator',
        activityText: (running && t.lastActivity) || String(t.title || '').slice(0, 96)
      };
    });
  }

  displayedAgents = displayedAgents.map(a => ({ ...a, costCny: estimateCostCny(a.usage, a.tier === 'pro' ? 'pro' : (a.model || a.tier), timestamp(a.startedAt || a.finishedAt || a.updatedAt) || now) }));
  const totalCostCny = displayedAgents.reduce((sum, a) => sum + a.costCny, 0);
  const runningCount = displayedAgents.filter((a) => a.status === 'running').length;
  const usageSummary = displayedAgents.reduce((acc, a) => {
    acc.inputTokens += Number(a.usage?.inputTokens || 0);
    acc.cacheReadTokens += Number(a.usage?.cacheReadTokens || 0);
    acc.outputTokens += Number(a.usage?.outputTokens || 0);
    return acc;
  }, { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 });
  const totalTokens = usageSummary.inputTokens + usageSummary.cacheReadTokens + usageSummary.outputTokens;
  const cacheDenominator = usageSummary.inputTokens + usageSummary.cacheReadTokens;

  return {
    prefs: readPrefs(dshHome),
    ...publicAuthProfiles(dshHome),
    coordinator: coordinatorFor(conversationId, appDataDirs),
    tiers: readTierCatalog(PLUGIN_ROOT, auth),
    models,
    authMode: auth.mode === 'api' ? (auth.provider === 'opencode-go' ? 'OpenCode Go' : 'API Key') : 'Desktop',
    displayState,
    runningCount,
    swarm: swarmMeta,
    displayedAgents,
    boardPosts,
    allBoardPosts,
    delegationFlow,
    summary: { totalTokens, ...usageSummary, totalCostCny, cacheHitRate: cacheDenominator > 0 ? Math.round(usageSummary.cacheReadTokens * 100 / cacheDenominator) : null },
    balance,
    ...(update ? { update } : {}),
    sessions,
    updatedAt: new Date().toISOString()
  };
}

export function updatePrefs(body, options = {}) {
  const dshHome = options.dshHome || DSH_HOME;
  try {
    if (Object.hasOwn(body || {}, 'authProfile')) return updateAuthProfile(body, options);
    return { ok: true, prefs: writePrefs(dshHome, body), tiers: readTierCatalog(PLUGIN_ROOT, resolveAuthConfig(dshHome)) };
  }
  catch (error) { return { error: String(error.message || error) }; }
}

async function updateAuthProfile(body, options) {
  try {
    if (Object.keys(body).some(key => key !== 'authProfile')) throw new Error('Invalid authentication request');
    switchAuthProfile(options.dshHome || DSH_HOME, body.authProfile);
    const status = await getStatus({}, options);
    const { prefs, authProfile, authProfiles, authOverride, authMode, tiers, models, balance } = status;
    return { ok: true, prefs, authProfile, authProfiles, authOverride, authMode, tiers, models, balance };
  } catch { return { error: 'Unable to switch authentication profile' }; }
}

export function dismissUpdate(body = {}, options = {}) {
  try {
    const { dismissedVersion } = dismissUpdateVersion(body?.version, options.updateCheck);
    return { ok: true, dismissedVersion };
  } catch (err) { return { error: String(err?.message || err) }; }
}

const entry = process.argv[1];
if (import.meta.main ?? (entry && existsSync(entry) && import.meta.url === pathToFileURL(realpathSync(entry)).href)) {
  const { Response, SidecarApp } = await import('sidecar_sdk').catch(error => {
    // Symlink installs resolve to the checkout, outside Antigravity's node_modules tree.
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.startsWith("Cannot find package 'sidecar_sdk'")) throw error;
    const gemini = join(homedir(), '.gemini');
    const sdk = [
      join(gemini, 'config'),
      join(process.env.ANTIGRAVITY_APP_DATA_DIR || join(gemini, 'antigravity'), 'lib'),
    ].map(root => join(root, 'node_modules', 'sidecar_sdk', 'index.mjs')).find(file => existsSync(file));
    if (!sdk) throw error;
    return import(pathToFileURL(sdk).href);
  });
  const app = new SidecarApp();
  app.page('/', () => new Response(readFileSync(join(HERE, 'index.html'), 'utf8'), { contentType: 'text/html' }));
  app.page('/logo.svg', () => new Response(readFileSync(join(HERE, '../../assets/logo.svg'), 'utf8'), { contentType: 'image/svg+xml' }));
  app.api('/api/status', async (query) => {
    try { return await getStatus(query); }
    catch (err) { return { error: String(err.message || err), displayedAgents: [], boardPosts: [], sessions: [] }; }
  }, 'GET');
  app.api('/api/prefs', body => updatePrefs(body), 'POST');
  app.api('/api/update/dismiss', body => dismissUpdate(body), 'POST');
  app.run();
}
