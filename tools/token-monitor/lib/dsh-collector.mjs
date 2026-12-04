/**
 * DSH telemetry collector.
 *
 * Primary source: session_projcache/sessions/<sessionId>.json
 * Enhancement / fallback: recursive sessions/ tree, session.v4.jsonl[.zstd]
 *
 * DSH usage.inputTokens is already *uncached* new input (unlike Codex), so
 * it maps directly to uncachedInputTokens.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

import {
  UNAVAILABLE,
  createEmptyTokens,
  createUnavailableTokens,
  isAvailable,
  normalizeTokens,
  sumTokenBuckets,
} from './schema.mjs';

/**
 * Known DeepSeek list prices in CNY per million tokens.
 * Input is split into cache-hit and cache-miss; output is billed separately.
 * Unknown models deliberately stay 'unavailable' (never estimated).
 */
export const DEEPSEEK_CNY_PER_MILLION = Object.freeze({
  'deepseek-chat': { cacheHit: 0.2, cacheMiss: 2, output: 3 },
  'deepseek-reasoner': { cacheHit: 0.2, cacheMiss: 2, output: 3 },
  'deepseek-flash': { cacheHit: 0.2, cacheMiss: 2, output: 3 },
  'deepseek-pro': { cacheHit: 0.2, cacheMiss: 2, output: 3 },
  'deepseek-v3': { cacheHit: 0.2, cacheMiss: 2, output: 3 },
  'deepseek-v3.1': { cacheHit: 0.2, cacheMiss: 2, output: 3 },
  'deepseek-v3.2': { cacheHit: 0.2, cacheMiss: 2, output: 3 },
});

function defaultDshRoot() {
  return process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh');
}

function errorMessage(error) {
  if (error && typeof error === 'object' && 'message' in error) {
    return String(error.message);
  }
  return String(error);
}

function firstNumber(...values) {
  for (const value of values) {
    if (isAvailable(value)) return value;
  }
  return UNAVAILABLE;
}

/* ------------------------------------------------------------------ */
/* zstd support (multi-frame files written incrementally by DSH)      */
/* ------------------------------------------------------------------ */

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAX = 0x184d2a5f;

function zstdFrameEnd(buffer, start) {
  if (buffer.length - start < 5) return -1;
  let offset = start + 4;
  const descriptor = buffer[offset];
  offset += 1;
  const fcsFlag = descriptor >> 6;
  const singleSegment = (descriptor >> 5) & 1;
  const checksum = (descriptor >> 2) & 1;
  const dictFlag = descriptor & 3;

  if (!singleSegment) offset += 1;
  offset += [0, 1, 2, 4][dictFlag];
  offset += [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag];
  if (offset > buffer.length) return -1;

  while (offset + 3 <= buffer.length) {
    const header =
      buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16);
    offset += 3;
    const lastBlock = header & 1;
    const blockType = (header >> 1) & 3;
    const blockSize = header >> 3;

    if (blockType === 0 || blockType === 2) offset += blockSize;
    else if (blockType === 1) offset += 1;
    else return -1;

    if (offset > buffer.length) return -1;
    if (lastBlock) break;
  }

  if (checksum) offset += 4;
  return offset <= buffer.length ? offset : -1;
}

function decompressZstd(buffer) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    return execFileSync('zstd', ['-dc'], { input: buffer, maxBuffer: 256 * 1024 * 1024 });
  }

  const chunks = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const magic = buffer.readUInt32LE(offset);
    if (magic === ZSTD_MAGIC) {
      const end = zstdFrameEnd(buffer, offset);
      if (end < 0) break;
      chunks.push(zlib.zstdDecompressSync(buffer.subarray(offset, end)));
      offset = end;
    } else if (magic >= ZSTD_SKIPPABLE_MIN && magic <= ZSTD_SKIPPABLE_MAX) {
      if (offset + 8 > buffer.length) break;
      offset += 8 + buffer.readUInt32LE(offset + 4);
    } else {
      break;
    }
  }
  return Buffer.concat(chunks);
}

/* ------------------------------------------------------------------ */
/* Filesystem helpers                                                  */
/* ------------------------------------------------------------------ */

function walkFiles(root, predicate, output = []) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return output;
  }
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) walkFiles(fullPath, predicate, output);
    else if (entry.isFile() && predicate(entry.name, fullPath)) {
      output.push(fullPath);
    }
  }
  return output;
}

function newestFile(files) {
  let best = null;
  let bestMtime = -Infinity;
  for (const file of files) {
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (mtime > bestMtime) {
        bestMtime = mtime;
        best = file;
      }
    } catch {
      // ignore stat failures
    }
  }
  return best;
}

function findProjcacheFile(dir, sessionId) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const matches = entries.filter(
    (name) => name.endsWith('.json') && name.includes(sessionId),
  );
  if (matches.length === 0) return null;
  const exact = matches.find((name) => name === `${sessionId}.json`);
  if (exact) return path.join(dir, exact);
  return newestFile(matches.map((name) => path.join(dir, name)));
}

function findSessionLog(files, sessionId) {
  const matches = files.filter((file) => {
    const parent = path.basename(path.dirname(file));
    return parent === sessionId || file.includes(sessionId);
  });
  if (matches.length === 0) return null;
  const plain = matches.filter((file) => file.endsWith('.jsonl'));
  return newestFile(plain.length > 0 ? plain : matches);
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readDshEvents(file) {
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch {
    return null;
  }

  let text;
  if (file.endsWith('.zstd')) {
    try {
      text = decompressZstd(buffer).toString('utf8');
    } catch {
      return null;
    }
  } else {
    text = buffer.toString('utf8');
  }

  const events = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Skip malformed lines.
    }
  }
  return events;
}

/* ------------------------------------------------------------------ */
/* projcache source                                                    */
/* ------------------------------------------------------------------ */

function rowValue(row) {
  if (!row || typeof row !== 'object') return null;
  if ('val' in row) return row.val;
  return row;
}

function tokensFromProjcache(file) {
  const document = readJsonFile(file);
  if (!document) return null;
  const record = document.record ?? document;
  const rows = record?.rows;
  if (!rows || typeof rows !== 'object') return null;

  const usage = rowValue(rows.tokenUsage);
  const totals = usage?.totals ?? usage;
  if (!totals || typeof totals !== 'object') return null;

  const hasNumbers = [
    totals.uncachedInputTokens,
    totals.cacheReadTokens,
    totals.cacheWriteTokens,
    totals.outputTokens,
    totals.inputTokens,
  ].some((value) => isAvailable(value));
  if (!hasNumbers) return null;

  const stats = rowValue(rows.sessionStats);
  const selection = rowValue(rows.modelSelection);
  const lastUsed = selection?.lastUsed ?? selection;

  return {
    tokens: normalizeTokens({
      uncachedInputTokens: firstNumber(
        totals.uncachedInputTokens,
        totals.inputTokens,
      ),
      cacheReadTokens: firstNumber(totals.cacheReadTokens),
      cacheWriteTokens: firstNumber(totals.cacheWriteTokens),
      outputTokens: firstNumber(totals.outputTokens),
      reasoningTokens: firstNumber(
        totals.reasoningTokens,
        totals.reasoning_tokens,
      ),
      thinkingTokens: firstNumber(
        totals.thinkingTokens,
        totals.thinking_tokens,
      ),
    }),
    turns: firstNumber(stats?.turns),
    steps: firstNumber(stats?.steps),
    model:
      typeof lastUsed?.model === 'string' && lastUsed.model.trim() !== ''
        ? lastUsed.model
        : UNAVAILABLE,
    effort:
      typeof lastUsed?.reasoningEffort === 'string' &&
      lastUsed.reasoningEffort.trim() !== ''
        ? lastUsed.reasoningEffort
        : UNAVAILABLE,
    file,
  };
}

/* ------------------------------------------------------------------ */
/* session.v4.jsonl source                                             */
/* ------------------------------------------------------------------ */

function addUsageField(fields, key, value) {
  fields[key].total += 1;
  if (isAvailable(value)) {
    fields[key].sum += value;
    fields[key].available += 1;
  }
}

function resolvedUsageField(fields, key) {
  const entry = fields[key];
  if (entry.total === 0 || entry.available !== entry.total) return UNAVAILABLE;
  return entry.sum;
}

function tokensFromDshEvents(events) {
  const fields = {
    uncachedInputTokens: { sum: 0, available: 0, total: 0 },
    cacheReadTokens: { sum: 0, available: 0, total: 0 },
    cacheWriteTokens: { sum: 0, available: 0, total: 0 },
    outputTokens: { sum: 0, available: 0, total: 0 },
    reasoningTokens: { sum: 0, available: 0, total: 0 },
    thinkingTokens: { sum: 0, available: 0, total: 0 },
  };

  const models = [];
  const modelSet = new Set();
  const turns = new Set();
  const steps = new Set();
  let lastModel = UNAVAILABLE;
  let lastEffort = UNAVAILABLE;
  let usageCount = 0;

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const data =
      event.data && typeof event.data === 'object' ? event.data : {};

    if (event.type === 'request/header') {
      const config = data.header?.config ?? data.config;
      if (config && typeof config === 'object') {
        if (typeof config.model === 'string' && config.model.trim() !== '') {
          lastModel = config.model;
          if (!modelSet.has(config.model)) {
            modelSet.add(config.model);
            models.push(config.model);
          }
        }
        if (
          typeof config.reasoningEffort === 'string' &&
          config.reasoningEffort.trim() !== ''
        ) {
          lastEffort = config.reasoningEffort;
        }
      }
    }

    if (event.type === 'modelSelection') {
      const selection = data.lastUsed ?? data;
      if (
        typeof selection?.model === 'string' &&
        selection.model.trim() !== ''
      ) {
        lastModel = selection.model;
        if (!modelSet.has(selection.model)) {
          modelSet.add(selection.model);
          models.push(selection.model);
        }
      }
      if (
        typeof selection?.reasoningEffort === 'string' &&
        selection.reasoningEffort.trim() !== ''
      ) {
        lastEffort = selection.reasoningEffort;
      }
    }

    if (event.type === 'assistant/message') {
      const source = data.message?.source;
      if (typeof source?.model === 'string' && source.model.trim() !== '') {
        lastModel = source.model;
        if (!modelSet.has(source.model)) {
          modelSet.add(source.model);
          models.push(source.model);
        }
      }

      const usage = data.usage;
      if (usage && typeof usage === 'object') {
        usageCount += 1;
        addUsageField(
          fields,
          'uncachedInputTokens',
          firstNumber(usage.inputTokens, usage.input_tokens),
        );
        addUsageField(
          fields,
          'cacheReadTokens',
          firstNumber(usage.cacheReadTokens, usage.cache_read_tokens),
        );
        addUsageField(
          fields,
          'cacheWriteTokens',
          firstNumber(usage.cacheWriteTokens, usage.cache_write_tokens),
        );
        addUsageField(
          fields,
          'outputTokens',
          firstNumber(usage.outputTokens, usage.output_tokens),
        );
        addUsageField(
          fields,
          'reasoningTokens',
          firstNumber(usage.reasoningTokens, usage.reasoning_tokens),
        );
        addUsageField(
          fields,
          'thinkingTokens',
          firstNumber(usage.thinkingTokens, usage.thinking_tokens),
        );
      }
    }

    if (event.type === 'turn/start' || event.type === 'assistant/message') {
      if (isAvailable(data.turn)) turns.add(String(data.turn));
    }
    if (event.type === 'step/start') {
      if (isAvailable(data.turn)) turns.add(String(data.turn));
      if (isAvailable(data.step)) {
        steps.add(`${data.turn}:${data.step}`);
      }
    }
  }

  return {
    tokens:
      usageCount > 0
        ? normalizeTokens({
            uncachedInputTokens: resolvedUsageField(
              fields,
              'uncachedInputTokens',
            ),
            cacheReadTokens: resolvedUsageField(fields, 'cacheReadTokens'),
            cacheWriteTokens: resolvedUsageField(fields, 'cacheWriteTokens'),
            outputTokens: resolvedUsageField(fields, 'outputTokens'),
            reasoningTokens: resolvedUsageField(fields, 'reasoningTokens'),
            thinkingTokens: resolvedUsageField(fields, 'thinkingTokens'),
          })
        : null,
    models,
    model: lastModel,
    effort: lastEffort,
    turns: turns.size > 0 ? turns.size : UNAVAILABLE,
    steps: steps.size > 0 ? steps.size : UNAVAILABLE,
  };
}

/* ------------------------------------------------------------------ */
/* Fallback / pricing                                                  */
/* ------------------------------------------------------------------ */

function fallbackTokens(usage) {
  if (!usage || typeof usage !== 'object') return createUnavailableTokens();
  return normalizeTokens({
    uncachedInputTokens: firstNumber(
      usage.uncachedInputTokens,
      usage.inputTokens,
      usage.uncached_input_tokens,
    ),
    cacheReadTokens: firstNumber(
      usage.cacheReadTokens,
      usage.cachedInputTokens,
      usage.cache_read_tokens,
    ),
    cacheWriteTokens: firstNumber(
      usage.cacheWriteTokens,
      usage.cache_write_tokens,
    ),
    outputTokens: firstNumber(usage.outputTokens, usage.output_tokens),
    reasoningTokens: firstNumber(
      usage.reasoningTokens,
      usage.reasoning_tokens,
    ),
    thinkingTokens: firstNumber(
      usage.thinkingTokens,
      usage.thinking_tokens,
    ),
  });
}

function pricingFor(model) {
  if (typeof model !== 'string' || model.trim() === '') return null;
  const key = model.trim().toLowerCase().replace(/^[^/]+\//, '');
  return DEEPSEEK_CNY_PER_MILLION[key] ?? null;
}

function estimateCostCny(tokens, model) {
  const pricing = pricingFor(model);
  if (!pricing) return UNAVAILABLE;
  if (
    !isAvailable(tokens.uncachedInputTokens) ||
    !isAvailable(tokens.cacheReadTokens) ||
    !isAvailable(tokens.cacheWriteTokens) ||
    !isAvailable(tokens.outputTokens)
  ) {
    return UNAVAILABLE;
  }

  const cost =
    (tokens.uncachedInputTokens * pricing.cacheMiss +
      tokens.cacheReadTokens * pricing.cacheHit +
      tokens.cacheWriteTokens * pricing.cacheMiss +
      tokens.outputTokens * pricing.output) /
    1_000_000;
  return Number(cost.toFixed(6));
}

function mergeModels(...lists) {
  const models = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const model of list) {
      if (typeof model !== 'string' || model.trim() === '') continue;
      if (!seen.has(model)) {
        seen.add(model);
        models.push(model);
      }
    }
  }
  return models;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Collect DSH session usage.
 */
export function collectDshSessions({
  sessionIds = [],
  dshRoot,
  since, until,
  fallbackUsageBySession = {},
} = {}) {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
    return {
      status: 'ok',
      sessions: [],
      totals: createEmptyTokens(),
      estimatedCostCny: 0,
    };
  }

  const root =
    typeof dshRoot === 'string' && dshRoot.trim() !== ''
      ? dshRoot
      : defaultDshRoot();
  const fallback =
    fallbackUsageBySession && typeof fallbackUsageBySession === 'object'
      ? fallbackUsageBySession
      : {};

  const projcacheDir = path.join(
    root,
    'storages',
    'session_projcache',
    'sessions',
  );
  const sessionLogFiles = walkFiles(
    path.join(root, 'sessions'),
    (name) => name === 'session.v4.jsonl' || name === 'session.v4.jsonl.zstd',
  );

  const sessions = [];
  const resolvedTokens = [];
  const costs = [];

  for (const rawSessionId of sessionIds) {
    const sessionId = String(rawSessionId);
    const projcacheFile = findProjcacheFile(projcacheDir, sessionId);
    let proj = projcacheFile ? tokensFromProjcache(projcacheFile) : null;

    const logFile = findSessionLog(sessionLogFiles, sessionId);
    const events = logFile ? readDshEvents(logFile) : null;
    const bound = v => v == null ? null : (typeof v === 'number' ? v : Date.parse(v));
    const lo = bound(since), hi = bound(until);
    const eventTime = e => bound(e.time);
    // A bounded request cannot use whole-session summaries, even if every
    // observed log event falls inside the window: the log may be incomplete.
    const bounded = since != null || until != null;
    if (bounded) proj = null;
    const selected = bounded && events ? events.filter(e => { const t = eventTime(e); return Number.isFinite(t) && (lo == null || t >= lo) && (hi == null || t <= hi); }) : events;
    const log = selected ? tokensFromDshEvents(selected) : null;

    let tokens = null;
    let source = null;
    let turns = UNAVAILABLE;
    let steps = UNAVAILABLE;
    let model = UNAVAILABLE;
    let effort = UNAVAILABLE;

    if (proj?.tokens) {
      tokens = proj.tokens;
      source = 'projcache';
      turns = proj.turns;
      steps = proj.steps;
      model = proj.model;
      effort = proj.effort;
    }

    if (log?.tokens) {
      if (tokens) {
        source = 'projcache+session-log';
      } else {
        tokens = log.tokens;
        source = 'session-log';
      }
      if (turns === UNAVAILABLE) turns = log.turns;
      if (steps === UNAVAILABLE) steps = log.steps;
      if (model === UNAVAILABLE) model = log.model;
      if (effort === UNAVAILABLE) effort = log.effort;
    }

    const models = mergeModels(
      model === UNAVAILABLE ? [] : [model],
      proj ? [proj.model] : [],
      log ? log.models : [],
    );

    if (!bounded && !tokens && fallback[sessionId] && typeof fallback[sessionId] === 'object') {
      tokens = fallbackTokens(fallback[sessionId]);
      source = 'dispatcher-fallback';
      if (isAvailable(fallback[sessionId].turns)) {
        turns = fallback[sessionId].turns;
      }
      if (typeof fallback[sessionId].model === 'string') {
        model = fallback[sessionId].model;
        models.push(model);
      }
    }

    if (!tokens) {
      sessions.push({
        sessionId,
        source: 'unavailable',
        windowMode: bounded ? 'time-bounded' : 'full-session',
        tokens: createUnavailableTokens(),
        models,
        model: UNAVAILABLE,
        reasoningEffort: UNAVAILABLE,
        turns: UNAVAILABLE,
        steps: UNAVAILABLE,
        estimatedCostCny: UNAVAILABLE,
        error: bounded ? `no usable windowed session usage for ${sessionId}` : `no projcache, session log, or dispatcher fallback for ${sessionId}`,
      });
      continue;
    }

    const estimatedCostCny = estimateCostCny(tokens, model);
    sessions.push({
      sessionId,
      source,
      windowMode: bounded ? 'time-bounded' : 'full-session',
      costKind: 'estimated',
      tokens,
      models,
      model,
      reasoningEffort: effort,
      turns,
      steps,
      estimatedCostCny,
      ...(projcacheFile ? { projcachePath: projcacheFile } : {}),
      ...(logFile ? { sessionLogPath: logFile } : {}),
    });
    resolvedTokens.push(tokens);
    costs.push(estimatedCostCny);
  }

  const totals =
    resolvedTokens.length > 0
      ? sumTokenBuckets(resolvedTokens)
      : createUnavailableTokens();

  let estimatedCostCny = UNAVAILABLE;
  if (resolvedTokens.length > 0 && costs.every((cost) => isAvailable(cost))) {
    estimatedCostCny = Number(
      costs.reduce((sum, cost) => sum + cost, 0).toFixed(6),
    );
  }

  return {
    status: resolvedTokens.length > 0 ? 'ok' : UNAVAILABLE,
    sessions,
    totals,
    estimatedCostCny,
    ...(resolvedTokens.length === 0 && sessions.length > 0
      ? { error: errorMessage('no DSH session usage could be resolved') }
      : {}),
  };
}
