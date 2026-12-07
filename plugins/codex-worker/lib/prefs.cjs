'use strict';

const { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');

const VALID_PREF_PROFILES = ['auto', 'default', 'luna', 'terra', 'sol'];
const VALID_PREF_EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
const prefsPath = codexHome => join(codexHome, 'worker-prefs.json');

function readPrefs(codexHome) {
  try {
    const data = JSON.parse(readFileSync(prefsPath(codexHome), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid preferences');
    return {
      profile: VALID_PREF_PROFILES.includes(data.profile) ? data.profile : 'auto',
      reasoningEffort: VALID_PREF_EFFORTS.includes(data.reasoningEffort) ? data.reasoningEffort : '',
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null
    };
  } catch { return { profile: 'auto', reasoningEffort: '', updatedAt: null }; }
}

function writePrefs(codexHome, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid preferences patch');
  for (const key of Object.keys(patch)) {
    if (key !== 'profile' && key !== 'reasoningEffort') throw new Error(`Invalid preference: ${key}`);
  }
  if (Object.hasOwn(patch, 'profile') && !VALID_PREF_PROFILES.includes(patch.profile)) throw new Error('Invalid profile');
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

function resolveWorkerSelection(codexHome, requested = {}) {
  const prefs = readPrefs(codexHome);
  const profile = prefs.profile !== 'auto', reasoningEffort = prefs.reasoningEffort !== '';
  return { profile: profile ? prefs.profile : requested.profile, reasoningEffort: reasoningEffort ? prefs.reasoningEffort : requested.reasoningEffort, overriddenByPrefs: { profile, reasoningEffort } };
}

module.exports = { VALID_PREF_PROFILES, VALID_PREF_EFFORTS, prefsPath, readPrefs, writePrefs, readProfileCatalog, resolveWorkerSelection };
