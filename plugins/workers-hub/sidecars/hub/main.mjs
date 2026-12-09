import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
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
      const result = await backend.getStatus(query, options[name]);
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
  const { swarm, displayState, runningCount, displayedAgents, boardPosts } = status;
  const details = name === 'codex'
    ? { quota: status.quota, planType: status.planType }
    : { summary: status.summary, balance: status.balance, authMode: status.authMode };
  return { available: true, ...details, swarm, displayState, runningCount, displayedAgents, boardPosts };
}

function boardTime(post) {
  const time = Date.parse(String(post.fullTime ?? '').replace(BOARD_TIME_UTC, '$1T$2Z'));
  return Number.isNaN(time) ? -Infinity : time;
}

export async function getStatus(query = {}, options = {}) {
  const results = await Promise.allSettled(BACKENDS.map(name => readBackendStatus(name, query, options)));
  const [codex, dsh] = results.map(result => result.status === 'fulfilled'
    ? result.value
    : { available: false, error: errorMessage(result.reason) });
  const board = [
    ...(codex.boardPosts ?? []).map(post => ({ ...post, backend: 'codex' })),
    ...(dsh.boardPosts ?? []).map(post => ({ ...post, backend: 'dsh' }))
  ].sort((a, b) => boardTime(b) - boardTime(a)).slice(0, 20);

  return {
    updatedAt: new Date().toISOString(),
    conversationId: String(query.conversationId || ''),
    coordinator: codex.coordinator || dsh.coordinator || null,
    backends: { codex: publicBackendStatus('codex', codex), dsh: publicBackendStatus('dsh', dsh) },
    board
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { Response, SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();
  app.page('/', () => new Response(readFileSync(join(HERE, 'index.html'), 'utf8'), { contentType: 'text/html' }));
  app.page('/logo.svg', () => new Response(readFileSync(join(HERE, '../../assets/logo.svg'), 'utf8'), { contentType: 'image/svg+xml' }));
  app.api('/api/status', async (query = {}) => {
    try {
      const { conversationId, workspaces } = query;
      return await getStatus({ conversationId, workspaces });
    } catch (error) {
      return { error: errorMessage(error), backends: {}, board: [] };
    }
  }, 'GET');
  app.run();
}
