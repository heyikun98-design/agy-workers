import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const VALID_PREF_TIERS = ['auto', 'flash', 'pro'];
export const VALID_PREF_EFFORTS = ['', 'low', 'high', 'max'];
const isValidModelIdentifier = model => typeof model === 'string' && model.length > 0 && model === model.trim() && !/[\s\x00-\x1f\x7f]/.test(model) && !model.startsWith('-');
export const prefsPath = dshHome => join(dshHome, 'worker-prefs.json');

export function readPrefs(dshHome) {
  try {
    const data = JSON.parse(readFileSync(prefsPath(dshHome), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid preferences');
    const model = isValidModelIdentifier(data.model) ? data.model : '';
    return {
      tier: VALID_PREF_TIERS.includes(data.tier) ? data.tier : 'auto',
      ...(model ? { model } : {}),
      effort: VALID_PREF_EFFORTS.includes(data.effort) ? data.effort : '',
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null
    };
  } catch { return { tier: 'auto', effort: '', updatedAt: null }; }
}

export function writePrefs(dshHome, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid preferences patch');
  for (const key of Object.keys(patch)) {
    if (key !== 'tier' && key !== 'effort' && key !== 'model') throw new Error(`Invalid preference: ${key}`);
  }
  if (Object.hasOwn(patch, 'tier') && !VALID_PREF_TIERS.includes(patch.tier)) throw new Error('Invalid tier');
  if (Object.hasOwn(patch, 'effort') && !VALID_PREF_EFFORTS.includes(patch.effort)) throw new Error('Invalid effort');
  if (Object.hasOwn(patch, 'model') && patch.model !== '' && !isValidModelIdentifier(patch.model)) throw new Error('Invalid model');
  const prev = readPrefs(dshHome);
  const nextModel = Object.hasOwn(patch, 'model')
    ? patch.model
    : (Object.hasOwn(patch, 'tier') && patch.tier !== 'auto' ? '' : (prev.model || ''));
  const nextTier = Object.hasOwn(patch, 'tier')
    ? patch.tier
    : (nextModel ? 'auto' : prev.tier);
  const nextEffort = Object.hasOwn(patch, 'effort') ? patch.effort : prev.effort;
  const result = {
    tier: nextTier,
    ...(nextModel ? { model: nextModel } : {}),
    effort: nextEffort,
    updatedAt: new Date().toISOString()
  };
  mkdirSync(dshHome, { recursive: true });
  const file = prefsPath(dshHome), tmp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 }); renameSync(tmp, file); }
  finally { try { unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  return result;
}

export function readTierCatalog(pluginRoot, auth = null) {
  if (auth?.mode === 'api' && auth?.provider === 'opencode-go') {
    const efforts = ['low', 'high', 'max'].filter(effort => existsSync(join(pluginRoot, 'patches', `opencode-go-effort-${effort}.yml`)));
    return [
      { id: 'flash', model: 'deepseek-v4.1-flash', efforts, available: efforts.length > 0 },
      { id: 'pro', model: '已限制（仅允许 V4.1 Flash 系列）', efforts: [], available: false }
    ];
  }
  return [
    { id: 'flash', model: 'deepseek-flash', candidates: ['low', 'high', 'max'], prefix: 'effort' },
    { id: 'pro', model: 'deepseek-v4-pro', candidates: ['high', 'max'], prefix: 'pro' }
  ].map(({ id, model, candidates, prefix }) => {
    const efforts = candidates.filter(effort => existsSync(join(pluginRoot, 'patches', `${prefix}-${effort}.yml`)));
    return { id, model, efforts, available: efforts.length > 0 };
  });
}

export function resolveWorkerSelection(dshHome, requested = {}) {
  const prefs = readPrefs(dshHome);
  const tier = prefs.tier !== 'auto', effort = prefs.effort !== '', model = Boolean(prefs.model);
  const effectiveModel = model ? prefs.model : (requested.model || '');
  return {
    tier: tier ? prefs.tier : requested.tier,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    effort: effort ? prefs.effort : requested.effort,
    overriddenByPrefs: { tier, ...(model ? { model: true } : {}), effort }
  };
}

// Authentication is shared by the dispatcher and both sidecars.
function readAuthFile(dshHome, strict = false) {
  try {
    const data = JSON.parse(readFileSync(join(dshHome, 'worker-auth.json'), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid authentication configuration');
    return data;
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw new Error('Invalid authentication configuration');
    return {};
  }
}
function authProfiles(config) {
  if (config.profiles && typeof config.profiles === 'object' && !Array.isArray(config.profiles)) {
    return { ...config.profiles, ...(!Object.hasOwn(config.profiles, 'desktop') ? { desktop: { label: 'Desktop', mode: 'desktop' } } : {}) };
  }
  const { active, profiles, ...legacy } = config;
  const saved = typeof legacy.apiKey === 'string' && legacy.apiKey;
  return { ...(saved ? { default: { ...legacy, mode: 'api', label: legacy.label || 'API Key' } } : {}), desktop: { label: 'Desktop', mode: 'desktop' } };
}
function activeProfile(config, profiles) {
  if (config.profiles) return Object.hasOwn(profiles, config.active) ? config.active : 'desktop';
  return config.mode !== 'desktop' && typeof config.apiKey === 'string' && config.apiKey ? 'default' : 'desktop';
}
export function resolveAuthConfig(dshHome) {
  if (process.env.DEEPSEEK_API_KEY) return { mode: 'api', apiKey: process.env.DEEPSEEK_API_KEY, baseUrl: process.env.DEEPSEEK_BASE_URL || '' };
  if (process.env.OPENCODE_API_KEY) return { mode: 'api', provider: 'opencode-go', apiKey: process.env.OPENCODE_API_KEY, baseUrl: '' };
  const config = readAuthFile(dshHome);
  const profile = config.profiles ? authProfiles(config)[activeProfile(config, authProfiles(config))] : config;
  if (profile?.mode === 'desktop') return { mode: 'desktop' };
  if ((profile?.mode === 'api' || !profile?.mode) && typeof profile?.apiKey === 'string' && profile.apiKey) {
    const provider = typeof profile.provider === 'string' ? profile.provider.trim() : '';
    const allowedModels = Array.isArray(profile.allowedModels) ? profile.allowedModels.map(m => String(m || '').trim()).filter(Boolean) : [];
    return { mode: 'api', ...(provider ? { provider } : {}), ...(allowedModels.length ? { allowedModels } : {}), apiKey: profile.apiKey, baseUrl: typeof profile.baseUrl === 'string' ? profile.baseUrl : '' };
  }
  return { mode: 'desktop' };
}
export function publicAuthProfiles(dshHome) {
  const config = readAuthFile(dshHome), profiles = authProfiles(config), active = activeProfile(config, profiles);
  const override = process.env.DEEPSEEK_API_KEY ? 'DEEPSEEK_API_KEY' : process.env.OPENCODE_API_KEY ? 'OPENCODE_API_KEY' : '';
  const secrets = [...Object.values(profiles).map(p => p?.apiKey), process.env.DEEPSEEK_API_KEY, process.env.OPENCODE_API_KEY].filter(k => typeof k === 'string' && k);
  const safe = value => secrets.reduce((s, key) => s.split(key).join('[redacted]'), String(value || ''));
  const list = Object.entries(profiles).map(([id, p]) => {
    p = p && typeof p === 'object' ? p : {};
    const key = typeof p.apiKey === 'string' ? p.apiKey : '';
    let baseUrl = typeof p.baseUrl === 'string' ? p.baseUrl : '';
    try { if (baseUrl) { const url = new URL(baseUrl); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; baseUrl = url.toString(); } } catch { baseUrl = ''; }
    return { id: safe(id), label: safe(p.label || id), mode: p.mode === 'desktop' ? 'desktop' : 'api', provider: safe(p.provider), baseUrl: safe(baseUrl), keyHint: key.length > 10 ? safe(`${key.slice(0, 5)}...${key.slice(-3)}`) : '', active: id === active };
  });
  return { authProfile: safe(active), authProfiles: list, authOverride: override };
}
export function switchAuthProfile(dshHome, id) {
  const config = readAuthFile(dshHome, true), profiles = authProfiles(config);
  if (typeof id !== 'string' || !Object.hasOwn(profiles, id)) throw new Error('Invalid authentication profile');
  const profile = profiles[id];
  if (!profile || typeof profile !== 'object' || (profile.mode !== 'desktop' && ((profile.mode && profile.mode !== 'api') || typeof profile.apiKey !== 'string' || !profile.apiKey))) throw new Error('Invalid authentication profile');
  const previous = activeProfile(config, profiles);
  mkdirSync(dshHome, { recursive: true });
  const file = join(dshHome, 'worker-auth.json'), tmp = `${file}.${randomUUID()}.tmp`;
  const next = { ...config, active: id, profiles };
  try { writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 }); renameSync(tmp, file); }
  finally { try { unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  if (id !== previous) writePrefs(dshHome, { model: '' });
  return publicAuthProfiles(dshHome);
}
