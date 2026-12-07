import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const VALID_PREF_TIERS = ['auto', 'flash', 'pro'];
export const VALID_PREF_EFFORTS = ['', 'low', 'high', 'max'];
export const prefsPath = dshHome => join(dshHome, 'worker-prefs.json');

export function readPrefs(dshHome) {
  try {
    const data = JSON.parse(readFileSync(prefsPath(dshHome), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid preferences');
    return {
      tier: VALID_PREF_TIERS.includes(data.tier) ? data.tier : 'auto',
      effort: VALID_PREF_EFFORTS.includes(data.effort) ? data.effort : '',
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null
    };
  } catch { return { tier: 'auto', effort: '', updatedAt: null }; }
}

export function writePrefs(dshHome, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid preferences patch');
  for (const key of Object.keys(patch)) {
    if (key !== 'tier' && key !== 'effort') throw new Error(`Invalid preference: ${key}`);
  }
  if (Object.hasOwn(patch, 'tier') && !VALID_PREF_TIERS.includes(patch.tier)) throw new Error('Invalid tier');
  if (Object.hasOwn(patch, 'effort') && !VALID_PREF_EFFORTS.includes(patch.effort)) throw new Error('Invalid effort');
  const result = { ...readPrefs(dshHome), ...patch, updatedAt: new Date().toISOString() };
  mkdirSync(dshHome, { recursive: true });
  const file = prefsPath(dshHome), tmp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 }); renameSync(tmp, file); }
  finally { try { unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  return result;
}

export function readTierCatalog(pluginRoot) {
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
  const tier = prefs.tier !== 'auto', effort = prefs.effort !== '';
  return { tier: tier ? prefs.tier : requested.tier, effort: effort ? prefs.effort : requested.effort, overriddenByPrefs: { tier, effort } };
}
