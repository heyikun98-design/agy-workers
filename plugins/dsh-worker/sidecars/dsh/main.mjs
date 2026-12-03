import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');

const sessionCache = new Map();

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

function isPeakUtc(ms = Date.now()) {
  const d = new Date(ms);
  const day = d.getUTCDay();
  if (day === 0 || day === 6) return false;
  const h = d.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

function estimateCostUsd(modelOrTier, usage, timestampMs) {
  if (!usage) return 0;
  const isPro = String(modelOrTier || '').includes('pro');
  const mult = isPeakUtc(timestampMs) ? 2 : 1;
  const hitRate = (isPro ? 0.022 : 0.003) * mult;
  const missRate = (isPro ? 0.66 : 0.15) * mult;
  const outRate = (isPro ? 1.98 : 0.60) * mult;
  const miss = Number(usage.inputTokens || 0);
  const hit = Number(usage.cacheReadTokens || 0);
  const out = Number(usage.outputTokens || 0);
  return (miss * missRate + hit * hitRate + out * outRate) / 1e6;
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
            if (typeof commandLine !== 'string' || !/\bdsh-dispatch\b|\bswarm\s+init\b/i.test(commandLine)) continue;
            for (const m of commandLine.matchAll(/--swarm(?:=|\s+)["']?([a-zA-Z0-9_-]+)/g)) found.add(m[1]);
          }
        }
        cached = { key, found }; transcriptCache.set(file, cached);
      }
      for (const id of cached.found) ids.add(id);
    } catch {}
  }
  return ids;
}
function readLatestSwarm(swarmsDir, conversationId, appDataDirs) {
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
    } else {
      const { swarmId } = JSON.parse(readFileSync(join(swarmsDir, 'current.json'), 'utf8'));
      if (!swarmId || !/^[a-zA-Z0-9_-]+$/.test(swarmId)) return null;
      dir = join(swarmsDir, swarmId);
      data = JSON.parse(readFileSync(join(dir, 'swarm.json'), 'utf8'));
    }
    const boardPath = data.boardFile || join(dir, 'board.md');
    const boardPosts = [];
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
        if (isCoordinator) {
          const assignment = body.match(/^@([^\s:(]+)(?:\s*\([^\n]*?\))?\s*[:：]\s*/);
          if (assignment) {
            target = assignment[1];
            body = body.slice(assignment[0].length);
          }
        }
        body = body.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim().slice(0, 1600);
        const clean = body.replace(/\*\*/g, '').replace(/`/g, '').replace(/^\s*(?:[-•]\s+|\d+\.\s+)/gm, '').replace(/^结果[：:]\s*/, '').replace(/\s+/g, ' ').trim();
        const summary = clean.length > 84 ? clean.slice(0, 83) + '…' : clean;
        return {
          id: `${key}:${occurrence}`,
          time: formatLocalTime(fullTime),
          fullTime, author, isCoordinator, target, summary, body,
          hasMore: body.length > summary.length + 10,
          head: `${fullTime} · @${author}`
        };
      });
      boardPosts.push(...posts.slice(-8).reverse());
    }
    return { data, boardPosts };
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
  const info = { id: entry.id, model: model || 'deepseek-flash', effort: effort || 'high', ...usage, costUsd: estimateCostUsd(model || 'deepseek-flash', usage, entry.mtimeMs), updatedAt: entry.mtimeMs };
  sessionCache.set(entry.path, { key, info });
  return info;
}

export async function getStatus(query = {}, options = {}) {
  const dshHome = options.dshHome || query.dshHome || DSH_HOME;
  const appDataDirs = options.appDataDirs || query.appDataDirs || defaultAppDataDirs();
  const conversationId = String(query.conversationId || '');
  const now = Date.now();
  const swarmInfo = readLatestSwarm(join(dshHome, 'swarms'), conversationId, appDataDirs);
  const singleState = readSingleState(join(dshHome, 'dsh-worker-state.json'));
  const tasks = singleState.tasks.filter(t => !conversationId || t.conversationId === conversationId || t.rootConversationId === conversationId);
  const knownIds = new Set(tasks.map(t => t.sessionId).filter(Boolean));
  for (const w of Object.values(swarmInfo?.data?.workers || {})) if (w.sessionId) knownIds.add(w.sessionId);
  const files = listRecentSessionFiles(join(dshHome, 'sessions'), conversationId ? Infinity : 6).filter(f => !conversationId || knownIds.has(f.id)).slice(0, 6);
  const sessions = await Promise.all(files.map(parseSession));
  const swarmUpdated = timestamp(swarmInfo?.data?.updatedAt);
  const isRunning = t => t.status === 'running' && isPidAlive(t.pid) && now - timestamp(t.updatedAt || t.startedAt) <= 15 * 60_000;
  const latestSingle = tasks.slice().sort((a, b) => timestamp(b.updatedAt || b.finishedAt || b.startedAt) - timestamp(a.updatedAt || a.finishedAt || a.startedAt))[0];
  const runningSingle = tasks.filter(isRunning).sort((a, b) => timestamp(b.updatedAt || b.startedAt) - timestamp(a.updatedAt || a.startedAt))[0];
  const selectedSingle = runningSingle || latestSingle;
  const singleUpdated = timestamp(selectedSingle?.updatedAt || selectedSingle?.finishedAt || selectedSingle?.startedAt);
  const swarmRunning = Object.values(swarmInfo?.data?.workers || {}).some(w => w.state === 'working' && Number.isInteger(w.pid) && isPidAlive(w.pid) && now - timestamp(w.updatedAt || w.startedAt) <= 15 * 60_000);

  let swarmMeta = null;
  let boardPosts = [];
  let displayedAgents = [];
  let displayState = 'idle';

  const useSwarm = swarmInfo && (swarmRunning || (!runningSingle && (!selectedSingle || swarmUpdated >= singleUpdated)));

  if (useSwarm) {
    swarmMeta = { id: swarmInfo.data.swarmId, title: swarmInfo.data.title, goal: swarmInfo.data.goal };
    boardPosts = swarmInfo.boardPosts;
    const workers = Object.values(swarmInfo.data.workers || {}).map((w) => {
      const stale = w.state === 'working' && now - timestamp(w.updatedAt || w.startedAt) > 15 * 60_000;
      const running = w.state === 'working' && !stale && Number.isInteger(w.pid) && isPidAlive(w.pid);
      const costUsd = estimateCostUsd(w.tier === 'pro' ? 'deepseek-v4-pro' : 'deepseek-flash', w.usage, w.finishedAt || w.updatedAt || now);
      return {
        id: w.name,
        title: `@${w.name}`,
        tier: w.tier,
        effort: w.effort,
        mode: w.mode,
        workspace: w.workspace,
        status: running ? 'running' : (w.state === 'working' ? 'waiting' : w.state),
        usage: w.usage,
        costUsd,
        elapsedSec: w.elapsedSec,
        startedAt: w.startedAt,
        finishedAt: w.finishedAt || w.updatedAt
      };
    });
    const active = workers.filter((w) => w.status === 'running');
    displayState = active.length > 0 ? 'active' : (workers.length > 0 ? 'last' : 'idle');
    displayedAgents = active.length > 0 ? active : workers;
  } else if (selectedSingle) {
    const running = isRunning(selectedSingle);
    displayState = running ? 'active' : 'last';
    displayedAgents = [{
      ...selectedSingle,
      status: running ? 'running' : (selectedSingle.status === 'running' ? 'waiting' : selectedSingle.status),
      costUsd: estimateCostUsd(selectedSingle.tier === 'pro' ? 'deepseek-v4-pro' : 'deepseek-flash', selectedSingle.usage, selectedSingle.finishedAt || selectedSingle.startedAt || now)
    }];
  }

  const runningCount = displayedAgents.filter((a) => a.status === 'running').length;
  const totalTokens = displayedAgents.reduce((acc, a) => acc + Number(a.usage?.totalTokens || 0), 0);
  const totalCostUsd = displayedAgents.reduce((acc, a) => acc + Number(a.costUsd || 0), 0);

  return {
    authMode: process.env.DEEPSEEK_API_KEY ? 'API Key' : 'Desktop',
    displayState,
    runningCount,
    swarm: swarmMeta,
    displayedAgents,
    boardPosts,
    summary: { totalTokens, totalCostUsd },
    sessions,
    updatedAt: new Date().toISOString()
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { Response, SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();
  app.page('/', () => new Response(readFileSync(join(HERE, 'index.html'), 'utf8'), { contentType: 'text/html' }));
  app.page('/logo.svg', () => new Response(readFileSync(join(HERE, '../../assets/logo.svg'), 'utf8'), { contentType: 'image/svg+xml' }));
  app.api('/api/status', async (query) => {
    try { return await getStatus(query); }
    catch (err) { return { error: String(err.message || err), displayedAgents: [], boardPosts: [], sessions: [] }; }
  }, 'GET');
  app.run();
}
