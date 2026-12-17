function redactCredentials(value, extraSecrets = []) {
  let text = String(value ?? '');
  const secrets = [...extraSecrets.map(value => String(value ?? '').trim()).filter(value => value.length >= 4).map(value => ({ value, minTokenLength: 4 })),
    ...Object.entries(process.env)
      .filter(([key]) => /(?:API_?KEY|TOKEN|SECRET|PASSWORD|AUTHORIZATION)$/i.test(key))
      .map(([, value]) => value.trim()).filter(value => value.length >= 8).map(value => ({ value, minTokenLength: 6 }))];
  const redactBody = text => {
    for (const { value: secret, minTokenLength } of secrets.sort((a, b) => b.value.length - a.value.length)) {
      // Unusual secrets containing syntax are redacted token-by-token to preserve YAML.
      for (const token of String(secret).match(/[A-Za-z0-9_./+=@%-]+/g) || []) {
        if (token.length < minTokenLength || /^(?:PASS|PARTIAL|BLOCKED|FAIL|N\/A|true|false|null)$/i.test(token)) continue;
        const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        text = text.replace(new RegExp(escaped + '(?![ \t]*:)', 'g'), 'REDACTED');
      }
    }
    return text.replace(/\b(?:oc_sk_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9-]+)(?![A-Za-z0-9_-])/g, 'REDACTED')
      .replace(/\b(Bearer[ \t]+)[A-Za-z0-9._~+\/-]+=*/gi, '$1REDACTED');
  };
  return text.split(/(\r?\n)/).map(line => {
    const key = line.match(/^(\s*[a-z_][\w-]*\s*:)(.*)$/i);
    return key ? key[1] + redactBody(key[2]) : redactBody(line);
  }).join('');
}
function sanitizePublic(value) {
  if (typeof value === 'string') return redactCredentials(value).replace(/file:\/\/\/[^\s<>"']+|[A-Za-z]:\\[^\s<>"']+|(?<![\w/])\/(?!\/)[^\s<>"'()]+/g, '[path]');
  if (Array.isArray(value)) { const out = value.map(sanitizePublic); return out.every((v, i) => v === value[i]) ? value : out; }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value), out = entries.map(([k, v]) => [sanitizePublic(k), sanitizePublic(v)]);
    return out.every(([k, v], i) => k === entries[i][0] && v === entries[i][1]) ? value : Object.fromEntries(out);
  }
  return value;
}
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getUpdateStatus, dismissUpdateVersion } from '../../lib/update-check.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '../..');
const BACKENDS = ['codex', 'dsh'];
const BOARD_TIME_UTC = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/;

export async function loadBackend(name, options = {}) {
  const injected = options[`${name}Module`];
  if (injected) return injected;

  const entry = join(`${name}-worker`, 'sidecars', name, 'main.mjs');
  const paths = [
    process.env[`AGY_WORKERS_HUB_${name.toUpperCase()}_SIDECAR`],
    resolve(realpathSync(HERE), '../../..', entry),
    join(homedir(), '.gemini', 'config', 'plugins', entry)
  ];
  const file = paths.find(candidate => candidate && existsSync(candidate));
  if (!file) return { available: false, error: 'not installed' };
  return import(pathToFileURL(resolve(file)).href);
}

async function readBackendStatus(name, query, options) {
  const timeoutMs = options.timeoutMs ?? 2500;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    const status = loadBackend(name, options).then(async backend => {
      if (backend.available === false) return backend;
      const result = await backend.getStatus(query, { ...(options[name] || {}), updateCheck: { enabled: false } });
      return { ...result, available: true };
    });
    return await Promise.race([status, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(error) {
  return String(error?.message || error);
}

function publicBackendStatus(name, status) {
  if (!status.available) return status;
  const { prefs, swarm, displayState, runningCount, displayedAgents, delegationFlow, boardPosts, allBoardPosts } = status;
  const details = name === 'codex'
    ? { quota: status.quota, planType: status.planType, profiles: status.profiles, models: status.models }
    : { summary: status.summary, balance: status.balance, authMode: status.authMode, tiers: status.tiers, ...(status.models !== undefined ? { models: status.models } : {}), ...Object.fromEntries(['authProfile', 'authProfiles', 'authOverride'].filter(key => status[key] !== undefined).map(key => [key, status[key]])) };
  return { available: true, ...details, prefs, swarm: swarm && Object.hasOwn(swarm, 'verification') ? { ...swarm, verification: sanitizePublic(swarm.verification) } : swarm, displayState, runningCount, displayedAgents, delegationFlow, boardPosts, allBoardPosts };
}

function boardTime(post) {
  const time = Date.parse(String(post.fullTime ?? '').replace(BOARD_TIME_UTC, '$1T$2Z'));
  return Number.isNaN(time) ? -Infinity : time;
}

function mergeBoardPosts(codexPosts, dshPosts) {
  // Stable sorting keeps Codex first when timestamps tie.
  const posts = [
    ...(codexPosts ?? []).map(post => ({ ...post, backend: 'codex' })),
    ...(dshPosts ?? []).map(post => ({ ...post, backend: 'dsh' }))
  ].sort((a, b) => boardTime(b) - boardTime(a));
  const seen = new Set();
  return posts.filter(post => {
    const key = `${post.fullTime || ''}|${post.author || ''}|${post.body || post.summary || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function getStatus(query = {}, options = {}) {
  const updateCheck = options.updateCheck ?? (Object.keys(options).length === 0 ? {} : { enabled: false });
  const [results, update] = await Promise.all([
    Promise.allSettled(BACKENDS.map(name => readBackendStatus(name, query, options))),
    getUpdateStatus(PLUGIN_ROOT, updateCheck).catch(() => null)
  ]);
  const [codex, dsh] = results.map(result => result.status === 'fulfilled'
    ? result.value
    : { available: false, error: errorMessage(result.reason) });
  return {
    updatedAt: new Date().toISOString(),
    conversationId: String(query.conversationId || ''),
    coordinator: codex.coordinator || dsh.coordinator || null,
    backends: { codex: publicBackendStatus('codex', codex), dsh: publicBackendStatus('dsh', dsh) },
    board: mergeBoardPosts(codex.boardPosts, dsh.boardPosts).slice(0, 20),
    allBoardPosts: mergeBoardPosts(codex.allBoardPosts ?? codex.boardPosts, dsh.allBoardPosts ?? dsh.boardPosts),
    ...(update ? { update } : {})
  };
}

export function dismissUpdate(body = {}, options = {}) {
  try {
    const { dismissedVersion } = dismissUpdateVersion(body?.version, options.updateCheck);
    return { ok: true, dismissedVersion };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

export async function updatePrefs(body = {}, options = {}) {
  const { backend, ...patch } = body ?? {};
  if (!BACKENDS.includes(backend)) return { error: 'Invalid backend' };

  const mod = await loadBackend(backend, options);
  if (mod.available === false || typeof mod.updatePrefs !== 'function') {
    return { error: mod.error || 'backend unavailable' };
  }
  const result = await mod.updatePrefs(patch, options[backend]);
  if (result?.error || !result?.ok) return { error: result?.error || 'Failed to update preferences' };
  return { ...result, backend };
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
  app.api('/api/status', async (query = {}) => {
    try {
      const { conversationId, workspaces } = query;
      return await getStatus({ conversationId, workspaces });
    } catch (error) {
      return { error: errorMessage(error), backends: {}, board: [], allBoardPosts: [] };
    }
  }, 'GET');
  app.api('/api/prefs', async (body = {}) => updatePrefs(body), 'POST');
  app.api('/api/update/dismiss', async (body = {}) => dismissUpdate(body), 'POST');
  app.run();
}
