import { publicVerification } from '../../lib/swarm-verification.mjs';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getUpdateStatus, dismissUpdateVersion } from '../../lib/update-check.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '../..');
const require = createRequire(import.meta.url);
const { Logs } = require('../../lib/logs.cjs');

const prefsApi = require('../../lib/prefs.cjs');

const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code !== 'ESRCH'; }
}

function formatLocalTime(fullTime) {
  const m = String(fullTime || '').match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  if (m) {
    const d = new Date(`${m[1]}T${m[2]}Z`);
    if (!Number.isNaN(d.getTime())) {
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
  }
  return String(fullTime || '').match(/\b(\d{2}:\d{2})(?::\d{2})?\b/)?.[1] || fullTime;
}

function resetDelay(resetMs, now) {
  if (resetMs === undefined) return { label: '', stale: false };
  if (resetMs <= now) return { label: '待更新', stale: true };
  const minutes = Math.ceil((resetMs - now) / 60_000);
  const rest = minutes % 60;
  if (minutes >= 1440) return { label: `${Math.floor(minutes / 1440)}d`, stale: false };
  if (minutes < 60) return { label: `${minutes}m`, stale: false };
  return { label: `${Math.floor(minutes / 60)}h${rest ? `${rest}m` : ''}`, stale: false };
}

function formatRemainingQuota(q, now) {
  if (!q || typeof q.used !== 'number') return { remaining: null, label: '—' };
  const remaining = Math.max(0, Math.min(100, 100 - q.used));
  const delay = resetDelay(q.reset, now);
  if (delay.stale) return { remaining: 100, label: delay.label, resetDelay: delay.label };
  return { remaining, label: delay.label ? `剩余 ${remaining}% (${delay.label}后重置)` : `剩余 ${remaining}%`, resetDelay: delay.label };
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

function readSwarm(data, swarmsDir) {
  try {
    const dir = join(swarmsDir, data.swarmId);
    const boardPath = data.boardFile || join(dir, 'board.md');
    const boardPosts = [], activity = new Map();
    let allBoardPosts = [];
    if (existsSync(boardPath)) {
      const raw = readFileSync(boardPath, 'utf8');
      const matches = [...raw.matchAll(/^### \[([^\]\n]+)\]\s+@([^\s\n]+)[^\n]*\n?/gm)];
      const occurrences = new Map();
      const posts = matches.map((match, index) => {
        const fullTime = match[1].trim();
        const author = match[2].trim();
        const key = `${fullTime}|${author}`;
        const occurrence = occurrences.get(key) || 0;
        occurrences.set(key, occurrence + 1);
        const isCoordinator = author.toLowerCase() === 'coordinator';
        let text = raw.slice(match.index + match[0].length, matches[index + 1]?.index ?? raw.length).trim();
        let target = null;
        if (isCoordinator) {
          const dispatch = text.match(/^@([^\s(:：]+)(?:\s*\([^\n]*?\))?\s*[:：]\s*/);
          if (dispatch) {
            target = dispatch[1];
            text = text.slice(dispatch[0].length);
          }
        }
        const body = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim().slice(0, 1600);
        const { summary, hasMore } = summarizeBoardBody(body, isCoordinator);
        return {
          id: `${key}|${occurrence}`,
          time: formatLocalTime(fullTime),
          fullTime, author, isCoordinator, target, agentId: isCoordinator ? target : author, summary, body,
          hasMore,
          head: `${fullTime} · @${author}`
        };
      });
      for (const post of posts) {
        if (!post.agentId) continue;
        const item = activity.get(post.agentId) || {};
        const { activitySummary } = summarizeBoardBody(post.body, post.isCoordinator);
        if (post.isCoordinator) { item.dispatchedBy = post.author; item.currentTask = activitySummary; }
        else item.lastReport = activitySummary;
        activity.set(post.agentId, item);
      }
      allBoardPosts = posts.reverse();
      boardPosts.push(...allBoardPosts.slice(0, 8));
    }
    return { data, boardPosts, allBoardPosts, activity };
  } catch { return null; }
}

const transcriptCache = new Map();
function appDataDefaults() {
  const dirs = [join(homedir(), '.gemini/antigravity'), join(homedir(), '.gemini/antigravity-ide')];
  let d = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (d) { d = resolve(d); for (let i=0; i<8; i++) { dirs.unshift(d); if (d.endsWith(`${sep}sidecar_data`)) dirs.unshift(dirname(d)); const parent=dirname(d); if (parent===d) break; d=parent; } }
  return [...new Set(dirs)];
}
function transcriptEvidence(conversationId, dirs = appDataDefaults()) {
  const ownedSwarmIds = new Set(), rawWorkerTitles = new Set();
  let coordinatorModel = '';
  if (!/^[\w-]+$/.test(conversationId)) return { ownedSwarmIds, rawWorkerTitles, coordinatorModel };
  for (const dir of dirs) {
    const file=join(dir,'brain',conversationId,'.system_generated','logs','transcript.jsonl');
    try {
      const st=statSync(file), key=`${st.mtimeMs}:${st.size}`; let entry=transcriptCache.get(file);
      if (!entry || entry.key!==key) {
        const raw=readFileSync(file,'utf8');
        const ids=new Set(), titles=new Set();
        const isCodexCommand = (commandLine) => {
          const segments = commandLine.split(/(?:&&|\|\||[;|\n])/);
          return segments.some(segment => {
            const tokens = segment.trim().match(/(?:"[^"]*"|'[^']*'|\S+)/g) || [];
            const unquote = token => token.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_, doubleQuoted, singleQuoted) => doubleQuoted ?? singleQuoted);
            let index = 0;
            while (index < tokens.length && (/^[A-Za-z_][\w]*=/.test(tokens[index]) || tokens[index] === 'env')) index++;
            if (index >= tokens.length) return false;
            const executable = unquote(tokens[index]).split(/[\\/]/).at(-1);
            if (/^codex(?:-dispatch(?:\.mjs)?)?$/.test(executable)) return true;
            if (/^(?:node|nodejs)$/.test(executable)) {
              return tokens.slice(index + 1).some(token => /(?:^|[\\/])codex-dispatch\.mjs$/.test(unquote(token)));
            }
            if (executable === 'npx' || executable === 'bunx') return /^codex(?:-dispatch)?$/.test(unquote(tokens[index + 1] || ''));
            return false;
          });
        };
        for (const line of raw.split('\n')) {
          let row;
          try { row=JSON.parse(line); } catch { continue; }
          if (row?.type !== 'PLANNER_RESPONSE' || !Array.isArray(row.tool_calls)) continue;
          for (const call of row.tool_calls) {
            if (call?.name !== 'run_command') continue;
            let args=call.args;
            if (typeof args === 'string') { try { args=JSON.parse(args); } catch { continue; } }
            const commandLine=args?.CommandLine;
            if (typeof commandLine !== 'string') continue;
            if (/\bswarm\s+(?:init|run)\b/.test(commandLine)) {
              const swarmId=commandLine.match(/(?:^|\s)--swarm\s+([\w-]+)/)?.[1];
              if (swarmId) ids.add(swarmId);
            }
            if (!isCodexCommand(commandLine)) continue;
            for (const match of commandLine.matchAll(/Codex Worker \[([\w-]+)\]:[ \t]*([^\r\n]+)/g)) {
              const title=match[2].split(/\\+(?:n|r|012)/,1)[0].trim().slice(0,140);
              if (title && !/用短标题替换此行末尾|替换此行末尾/.test(title)) titles.add(title);
            }
          }
        }
        entry={key, ids, titles, model: [...raw.matchAll(/"model":"([\w.-]+)"/g)].at(-1)?.[1] || ''}; transcriptCache.set(file,entry);
      }
      for (const id of entry.ids) ownedSwarmIds.add(id);
      for (const title of entry.titles) rawWorkerTitles.add(title);
      if (entry.model) coordinatorModel = entry.model;
    } catch {}
  }
  return { ownedSwarmIds, rawWorkerTitles, coordinatorModel };
}
function readJson(file, fallback) { try { return JSON.parse(readFileSync(file,'utf8')); } catch { return fallback; } }
function timestamp(value) { if (typeof value === 'number') return value; return Date.parse(value || '') || 0; }
function isRunning(task, now) {
  const start = timestamp(task.startedAt || task.updatedAt);
  const timeout = task.effectiveTimeoutSec > 0 ? task.effectiveTimeoutSec * 1000 : 35 * 60_000;
  return (task.status === 'running' || task.state === 'working') && start > 0 &&
    now - start < timeout && (isPidAlive(task.pid) || isPidAlive(task.childPid));
}
function parseWorkspaces(value) {
  try { const a=typeof value==='string' ? JSON.parse(value) : value; return Array.isArray(a) ? a.map(v => { try { return v.startsWith('file:') ? fileURLToPath(v) : v; } catch { return ''; } }).filter(Boolean).map(v=>resolve(v)) : []; } catch { return []; }
}
function inWorkspaces(cwd, workspaces) {
  if (!workspaces.length) return true;
  if (!cwd) return false;
  const target = resolve(cwd);
  return workspaces.some(ws => target === ws || target.startsWith(`${ws}${sep}`));
}
// Antigravity records the coordinator model per step, e.g. claude-opus-5-5-medium -> Claude Opus 5.5 · Medium.
function coordinatorInfo(id) {
  if (!id) return null;
  const parts = String(id).split('-').filter(Boolean);
  const effort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(parts.at(-1)) ? parts.pop() : '';
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  return { id, name: parts.map(p => /^\d+$/.test(p) ? p : cap(p)).join(' ').replace(/(\d) (?=\d)/g, '$1.'), effort: effort ? cap(effort) : '' };
}
async function getStatus(query = {}, options = {}) {
  const updateCheck = options.updateCheck ?? (Object.keys(options).length === 0 ? {} : { enabled: false });
  const update = await getUpdateStatus(PLUGIN_ROOT, updateCheck).catch(() => null);
  const home=options.codexHome || CODEX_HOME, swarmsDir=join(home,'swarms');
  const conversationId=String(query.conversationId || '');
  const workspaces=parseWorkspaces(query.workspaces);
  const evidence=conversationId ? transcriptEvidence(conversationId, options.appDataDirs || appDataDefaults()) : {ownedSwarmIds:new Set(),rawWorkerTitles:new Set()};
  const now=Date.now();
  const scanResult=await new Logs(home).scan();
  const { quota = {}, agents, recentWorkers, unreadable }=scanResult;
  const swarms=[]; try { for (const e of readdirSync(swarmsDir, {withFileTypes:true})) { if (!e.isDirectory() || e.name === 'by-conversation') continue; const data=readJson(join(swarmsDir,e.name,'swarm.json'), null); if (data?.swarmId === e.name) swarms.push(data); } } catch {}
  const state=readJson(join(home,'codex-worker-state.json'), {}), tasks=Array.isArray(state) ? state : (Array.isArray(state.tasks) ? state.tasks : []);
  const knownOther = new Set();
  if (conversationId) {
    for (const s of swarms) if (s.conversationId!==conversationId && s.rootConversationId!==conversationId && !(!s.conversationId && evidence.ownedSwarmIds.has(s.swarmId))) for (const w of Object.values(s.workers || {})) if (w.sessionId) knownOther.add(w.sessionId);
    for (const t of tasks) if (t.conversationId!==conversationId && t.rootConversationId!==conversationId && t.sessionId) knownOther.add(t.sessionId);
  }
  const matches = s => conversationId
    ? (s.conversationId===conversationId || s.rootConversationId===conversationId || (!s.conversationId && evidence.ownedSwarmIds.has(s.swarmId)))
    : inWorkspaces(s.cwd, workspaces);
  const candidates=swarms.filter(matches).sort((a,b)=>timestamp(b.updatedAt)-timestamp(a.updatedAt));
  const ownedTasks=tasks.filter(t => t.id==='single' && (conversationId ? (t.conversationId===conversationId || t.rootConversationId===conversationId) : inWorkspaces(t.cwd, workspaces)));
  const knownOwned=new Set([...ownedTasks.map(t=>t.sessionId), ...candidates.flatMap(s=>Object.values(s.workers||{}).map(w=>w.sessionId))].filter(Boolean));
  const raw=[...(agents||[]).map(a=>({...a,status:'running'})), ...(recentWorkers||[]).map(a=>({...a,status:'ok',updatedAt:a.finishedAt}))].filter(a=> {
    if (!a.isWorker || (a.sessionId && (knownOther.has(a.sessionId) || knownOwned.has(a.sessionId)))) return false;
    if (!conversationId) return inWorkspaces(a.cwd, workspaces);
    return evidence.rawWorkerTitles.has(a.title);
  }).map(a=>({...a,id:a.sessionId || a.title,usage:{totalTokens:a.totalTokens}}));
  const singles=[...ownedTasks.map(t=>({...t,id:t.runKey || t.sessionId || t.id,status:isRunning(t,now)?'running':(t.status==='running'?'fail':t.status)})),...raw];
  singles.sort((a,b)=>timestamp(b.updatedAt || b.finishedAt || b.startedAt)-timestamp(a.updatedAt || a.finishedAt || a.startedAt));
  const swarmViews = candidates.map(data => ({ data, workers: Object.values(data.workers || {}).map(w => ({
    id: w.name, title: `@${w.name}`, profile: w.profile, model: w.model, reasoningEffort: w.reasoningEffort || '',
    sandbox: w.sandbox, workspace: w.workspace, usage: w.usage, elapsedSec: w.elapsedSec,
    status: isRunning(w, now) ? 'running' : w.state === 'working' ? 'interrupted' : w.state,
    startedAt: w.startedAt, finishedAt: w.finishedAt || w.updatedAt,
    lastActivity: w.lastActivity, lastActivityAt: w.lastActivityAt, activityKind: w.activityKind,
    activeCommandCount: w.activeCommandCount, commandStartedAt: w.commandStartedAt
  })) }));
  const liveSwarm=swarmViews[0]?.workers.some(w=>w.status==='running') ? swarmViews[0] : null;
  const liveSingle=singles.filter(t=>t.status==='running');
  let selected=liveSwarm || (!liveSingle.length ? swarmViews[0] : null);
  if (selected && !liveSwarm && singles.length && timestamp(singles[0].updatedAt || singles[0].finishedAt || singles[0].startedAt)>timestamp(selected.data.updatedAt)) selected=null;
  let displayedAgents, info=null;
  if (selected) { info=readSwarm(selected.data,swarmsDir); displayedAgents=[...selected.workers, ...liveSingle]; }
  else displayedAgents=liveSingle.length ? liveSingle : singles.slice(0,1);
  const workerIds = new Set(selected?.workers.map(w => w.id) || []);
  displayedAgents = displayedAgents.map(a => {
    const activity = workerIds.has(a.id) ? info?.activity.get(a.id) || {} : {};
    const currentTask = activity.currentTask || '';
    const lastReport = activity.lastReport || '';
    const live = a.lastActivity && a.lastActivityAt
      ? `${a.lastActivity} · ${Math.max(0, Math.floor((now - timestamp(a.lastActivityAt)) / 1000))}s ago`
      : a.lastActivity;
    return { ...a, dispatchedBy: activity.dispatchedBy || 'coordinator', currentTask, lastReport,
      activityText: (a.status === 'running' ? live || currentTask || lastReport : lastReport || currentTask) || (!workerIds.has(a.id) ? a.title || '' : '') };
  });
  const delegationFlow = displayedAgents.filter(a => workerIds.has(a.id)).map(a => ({ id:a.id, name:a.id, from:a.dispatchedBy, status:a.status, task:a.currentTask })).sort((a,b) => Number(b.status === 'running') - Number(a.status === 'running'));
  const runningCount=displayedAgents.filter(a=>a.status==='running').length;
  return { quota:[['5h','5 小时剩余'],['Week','一周剩余']].filter(([bucket]) => quota[bucket] != null).map(([bucket,title]) => ({bucket,title,...formatRemainingQuota(quota[bucket],now)})), planType:scanResult.planType || '', prefs:prefsApi.readPrefs(home), profiles:prefsApi.readProfileCatalog(home), models:prefsApi.readModelCatalog(home), swarm:info ? {id:info.data.swarmId,title:info.data.title,goal:info.data.goal,verification:publicVerification(info.data)}:null, coordinator:coordinatorInfo(evidence.coordinatorModel), displayState:runningCount?'active':displayedAgents.length?'last':'idle', runningCount, displayedAgents, delegationFlow, boardPosts:info?.boardPosts || [], allBoardPosts:info?.allBoardPosts || [], unreadable:Boolean(unreadable),updatedAt:new Date().toISOString(), ...(update ? { update } : {}) };
}
function dismissUpdate(body = {}, options = {}) {
  try {
    const { dismissedVersion } = dismissUpdateVersion(body?.version, options.updateCheck);
    return { ok: true, dismissedVersion };
  } catch (err) { return { error: String(err.message || err) }; }
}
function updatePrefs(body = {}, options = {}) {
  const home = options.codexHome || CODEX_HOME;
  try { return { ok: true, prefs: prefsApi.writePrefs(home, body), profiles: prefsApi.readProfileCatalog(home), models: prefsApi.readModelCatalog(home) }; }
  catch (err) { return { error: String(err.message || err) }; }
}
export { getStatus, updatePrefs, dismissUpdate, transcriptEvidence, parseWorkspaces, isPidAlive };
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
  const app=new SidecarApp();
  app.page('/',()=>new Response(readFileSync(join(HERE,'index.html'),'utf8'),{contentType:'text/html'}));
  app.page('/logo.svg',()=>new Response(readFileSync(join(HERE,'../../assets/logo.svg'),'utf8'),{contentType:'image/svg+xml'}));
  app.api('/api/status',async query=>{ try { return await getStatus(query); } catch (err) { return {error:String(err.message || err),quota:[],displayedAgents:[],boardPosts:[]}; } },'GET');
  app.api('/api/prefs', body => updatePrefs(body), 'POST');
  app.api('/api/update/dismiss', body => dismissUpdate(body), 'POST');
  app.run();
}
