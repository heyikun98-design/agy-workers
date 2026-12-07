'use strict';

const { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');

const VALID_PREF_PROFILES = ['auto', 'default', 'luna', 'terra', 'sol'];
const VALID_PREF_EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
const isValidModelIdentifier = model => typeof model === 'string' && model.length > 0 && model === model.trim() && !/[\s\x00-\x1f\x7f]/.test(model) && !model.startsWith('-');
const prefsPath = codexHome => join(codexHome, 'worker-prefs.json');

function readPrefs(codexHome) {
  try {
    const data = JSON.parse(readFileSync(prefsPath(codexHome), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid preferences');
    return {
      profile: VALID_PREF_PROFILES.includes(data.profile) ? data.profile : 'auto',
      model: isValidModelIdentifier(data.model) ? data.model : '',
      reasoningEffort: VALID_PREF_EFFORTS.includes(data.reasoningEffort) ? data.reasoningEffort : '',
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null
    };
  } catch { return { profile: 'auto', model: '', reasoningEffort: '', updatedAt: null }; }
}

function writePrefs(codexHome, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid preferences patch');
  for (const key of Object.keys(patch)) {
    if (key !== 'profile' && key !== 'model' && key !== 'reasoningEffort') throw new Error(`Invalid preference: ${key}`);
  }
  if (Object.hasOwn(patch, 'profile') && !VALID_PREF_PROFILES.includes(patch.profile)) throw new Error('Invalid profile');
  if (Object.hasOwn(patch, 'model') && patch.model !== '' && !isValidModelIdentifier(patch.model)) throw new Error('Invalid model');
  if (Object.hasOwn(patch, 'reasoningEffort') && !VALID_PREF_EFFORTS.includes(patch.reasoningEffort)) throw new Error('Invalid reasoning effort');
  const result = { ...readPrefs(codexHome), ...patch, updatedAt: new Date().toISOString() };
  mkdirSync(codexHome, { recursive: true });
  const file = prefsPath(codexHome), tmp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 }); renameSync(tmp, file); }
  finally { try { unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  return result;
}

function readProfileCatalog(codexHome) {
  return ['default', 'luna', 'terra', 'sol'].map(id => {
    let text;
    try { text = readFileSync(join(codexHome, id === 'default' ? 'config.toml' : `${id}.config.toml`), 'utf8'); }
    catch { return { id, model: '', defaultEffort: '', available: false }; }
    const values = {};
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break;
      const match = /^\s*(model|model_reasoning_effort)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
      if (!match) continue;
      try { values[match[1]] = match[2][0] === '"' ? JSON.parse(match[2]) : match[2].slice(1, -1); } catch { /* ignore malformed values */ }
    }
    return { id, model: values.model || '', defaultEffort: values.model_reasoning_effort || '', available: true };
  });
}

function readModelCatalog(codexHome) {
  let models = [];
  try {
    const cache = JSON.parse(readFileSync(join(codexHome, 'models_cache.json'), 'utf8'));
    if (Array.isArray(cache.models)) models = cache.models;
  } catch { /* A missing or corrupt cache falls back to profile models. */ }
  const visible = models
    .filter(m => m && isValidModelIdentifier(m.slug) && (m.visibility === 'list' || m.visibility === undefined))
    .sort((a, b) => (Number.isFinite(a.priority) ? a.priority : Infinity) - (Number.isFinite(b.priority) ? b.priority : Infinity));
  const result = [], seen = new Set();
  const add = (slug, displayName) => {
    if (!isValidModelIdentifier(slug) || seen.has(slug)) return;
    seen.add(slug);
    result.push({ slug, displayName: typeof displayName === 'string' && displayName.trim() ? displayName : slug });
  };
  for (const model of visible) add(model.slug, model.display_name || model.displayName);
  for (const profile of readProfileCatalog(codexHome)) add(profile.model, profile.model);
  return result;
}

function resolveWorkerSelection(codexHome, requested = {}) {
  const prefs = readPrefs(codexHome);
  const profile = prefs.profile !== 'auto', model = prefs.model !== '', reasoningEffort = prefs.reasoningEffort !== '';
  return { profile: profile ? prefs.profile : requested.profile, model: model ? prefs.model : (requested.model || ''), reasoningEffort: reasoningEffort ? prefs.reasoningEffort : requested.reasoningEffort, overriddenByPrefs: { profile, model, reasoningEffort } };
}

module.exports = { VALID_PREF_PROFILES, VALID_PREF_EFFORTS, prefsPath, readPrefs, writePrefs, readProfileCatalog, readModelCatalog, isValidModelIdentifier, resolveWorkerSelection };
