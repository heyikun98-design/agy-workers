import { existsSync, readFileSync, realpathSync, mkdirSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const REPO_SLUG = 'heyikun98-design/agy-workers';
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const FAILURE_COOLDOWN_MS = 60 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 2500;
export const RELEASE_API_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
export const MANIFEST_RAW_URL = pluginName => `https://raw.githubusercontent.com/${REPO_SLUG}/main/plugins/${pluginName}/plugin.json`;
export const CHANGELOG_URL = `https://github.com/${REPO_SLUG}/blob/main/CHANGELOG.md`;

export function parseSemver(input) {
  if (typeof input !== 'string') return null;
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.exec(input);
  if (!match) return null;
  const [, major, minor, patch, prerelease = ''] = match;
  if (![major, minor, patch].every(n => Number.isSafeInteger(Number(n)))) return null;
  if (prerelease.split('.').some(p => /^0\d+$/.test(p))) return null;
  return { major: Number(major), minor: Number(minor), patch: Number(patch), prerelease,
    normalized: `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ''}` };
}

export function compareSemver(a, b) {
  a = parseSemver(a); b = parseSemver(b);
  if (!a || !b) return null;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease || !b.prerelease) return a.prerelease ? -1 : 1;
  const left = a.prerelease.split('.'), right = b.prerelease.split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] === undefined) return -1;
    if (right[i] === undefined) return 1;
    if (left[i] === right[i]) continue;
    const ln = /^\d+$/.test(left[i]), rn = /^\d+$/.test(right[i]);
    if (ln && rn) return BigInt(left[i]) > BigInt(right[i]) ? 1 : -1;
    if (ln !== rn) return ln ? -1 : 1;
    return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function resolveConfigDir({ env = process.env, homeDir = homedir() } = {}) {
  return env.AGY_WORKERS_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'agy-workers');
}
export function resolveCachePath(options = {}) {
  return options.cacheFile || (options.env || process.env).AGY_WORKERS_UPDATE_CACHE_FILE || join(resolveConfigDir(options), 'update-check.json');
}
export function resolveNoCheckMarker(options = {}) {
  return join(resolveConfigDir(options), 'no-update-check');
}

export function detectSuppression({ pluginRoot, env = process.env, homeDir = homedir(), gitExec = execFileSync } = {}) {
  const result = (suppressed, reason, isGitCheckout = false) => ({ suppressed, reason, isGitCheckout });
  if (['1', 'true', 'yes'].includes(String(env.AGY_WORKERS_NO_UPDATE_CHECK).toLowerCase()) ||
      ['0', 'false', 'no'].includes(String(env.AGY_WORKERS_UPDATE_CHECK).toLowerCase())) return result(true, 'env_opt_out');
  try {
    if (existsSync(resolveNoCheckMarker({ env, homeDir }))) return result(true, 'marker_file');
    const cwd = realpathSync(pluginRoot);
    const git = args => String(gitExec('git', args, { cwd, env, encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })).trim();
    git(['rev-parse', '--show-toplevel']);
    try {
      if (['false', '0'].includes(git(['config', '--get', 'agy-workers.updateCheck']).toLowerCase())) return result(true, 'git_config', true);
    } catch { /* Unset config is normal. */ }
    try {
      let ahead;
      try { ahead = git(['rev-list', '--count', '@{u}..HEAD']); }
      catch { ahead = git(['rev-list', '--count', 'origin/main..HEAD']); }
      if (/^\d+$/.test(ahead) && Number(ahead) > 0) return result(true, 'local_ahead', true);
    } catch { /* Missing tracking refs do not suppress installed clones. */ }
    return result(false, '', true);
  } catch { return result(false, ''); }
}

export function safeHttpsUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('https://') || /[\s\u0000-\u001f\u007f]/.test(value)) return null;
  try { return new URL(value).protocol === 'https:' ? value : null; } catch { return null; }
}

export async function fetchLatestVersion({ pluginName, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env, releaseUrl, manifestUrl } = {}) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('Update check timeout')); }, timeoutMs);
  });
  const fetchEntry = async (url, source) => {
    const response = await fetchImpl(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!response.ok) return null;
    const data = await response.json();
    const version = parseSemver(source === 'release' ? data.tag_name : data.version);
    const link = source === 'release' ? safeHttpsUrl(data.html_url) : CHANGELOG_URL;
    return version && link ? { latestVersion: version.normalized, releaseUrl: link, source } : null;
  };
  try {
    const entries = await Promise.allSettled([
      Promise.race([fetchEntry(releaseUrl || env.AGY_WORKERS_UPDATE_RELEASE_URL || RELEASE_API_URL, 'release'), timeout]),
      Promise.race([fetchEntry(manifestUrl || env.AGY_WORKERS_UPDATE_MANIFEST_URL || MANIFEST_RAW_URL(pluginName), 'manifest'), timeout]),
    ]);
    const [release, manifest] = entries.map(e => e.status === 'fulfilled' ? e.value : null);
    return release && (!manifest || compareSemver(release.latestVersion, manifest.latestVersion) >= 0) ? release : manifest;
  } finally { clearTimeout(timer); }
}

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
function writeCache(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch { /* Already renamed or never created. */ }
  }
}
const refreshing = new Map();
function refresh(cachePath, options) {
  if (!refreshing.has(cachePath)) {
    const pending = (async () => {
      const latest = await fetchLatestVersion(options);
      const previous = readJson(cachePath); // Preserve dismissals made while fetching.
      if (latest) {
        const { failedAt, ...rest } = previous;
        writeCache(cachePath, { ...rest, ...latest, checkedAt: Date.now() });
      } else writeCache(cachePath, { ...previous, failedAt: Date.now() });
    })().catch(() => {}).finally(() => refreshing.delete(cachePath));
    refreshing.set(cachePath, pending);
  }
  return refreshing.get(cachePath);
}

export async function getUpdateStatus(pluginRoot, options = {}) {
  if (options.enabled === false) return null;
  try {
    const { name: pluginName, version: localVersion } = readJson(join(pluginRoot, 'plugin.json'));
    if (typeof pluginName !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(pluginName) || !parseSemver(localVersion)) return null;
    const { suppressed, isGitCheckout } = detectSuppression({ ...options, pluginRoot });
    if (suppressed) return null;
    const cachePath = resolve(resolveCachePath(options));
    const now = options.now ?? Date.now();
    let cache = readJson(cachePath);
    const fresh = Number.isFinite(cache.checkedAt) && now - cache.checkedAt < CACHE_TTL_MS && parseSemver(cache.latestVersion);
    const inCooldown = !fresh && Number.isFinite(cache.failedAt) && now - cache.failedAt < FAILURE_COOLDOWN_MS;
    if (!fresh && !inCooldown) {
      const pending = refresh(cachePath, { ...options, pluginName });
      if (options.awaitCheck) { await pending; cache = readJson(cachePath); }
      else pending.catch(() => {});
    }
    if (compareSemver(cache.latestVersion, localVersion) > 0 && cache.dismissedVersion !== cache.latestVersion) {
      return { available: true, plugin: pluginName, currentVersion: localVersion, latestVersion: cache.latestVersion,
        releaseUrl: safeHttpsUrl(cache.releaseUrl) || CHANGELOG_URL,
        updateCommand: isGitCheckout ? 'git pull' : 'git pull && bash scripts/install.sh --copy', checkedAt: cache.checkedAt || now };
    }
  } catch { /* Update reminders must never break the host. */ }
  return null;
}

export function dismissUpdateVersion(version, options = {}) {
  const parsed = parseSemver(version);
  if (!parsed) throw new Error('Invalid version');
  const path = resolveCachePath(options);
  writeCache(path, { ...readJson(path), dismissedVersion: parsed.normalized });
  return { ok: true, dismissedVersion: parsed.normalized };
}

async function main() {
  const args = process.argv.slice(2);
  let pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'), timeoutMs = 2000;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--plugin-root') pluginRoot = args[++i];
    else if (args[i] === '--timeout') {
      const value = Number(args[++i]);
      if (Number.isFinite(value) && value > 0) timeoutMs = value;
    }
  }
  const result = await getUpdateStatus(pluginRoot, { awaitCheck: true, timeoutMs });
  if (args.includes('--json')) console.log(JSON.stringify(result));
  else if (result?.available) {
    const beta = parseSemver(result.latestVersion)?.prerelease ? ' (beta, optional)' : '';
    console.log(`Update: agy-workers v${result.latestVersion}${beta} is available (installed v${result.currentVersion}). Run: ${result.updateCommand} (${result.releaseUrl})`);
  }
}
try {
  if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
} catch { /* Direct invocation also fails quietly. */ }
