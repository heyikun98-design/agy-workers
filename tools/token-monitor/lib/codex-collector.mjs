/**
 * Codex telemetry collectors.
 *
 * Codex reports input_tokens as *inclusive* of cached_input_tokens. The
 * schema's uncachedInputTokens is exclusive, so cached tokens are always
 * subtracted before normalization.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  UNAVAILABLE,
  createEmptyTokens,
  createUnavailableTokens,
  isAvailable,
  normalizeTokens,
  sumTokenBuckets,
} from './schema.mjs';

const RATE_LIMIT_TAIL_BYTES = 512 * 1024;

function nowIso() {
  return new Date().toISOString();
}

function errorMessage(error) {
  if (error && typeof error === 'object' && 'message' in error) {
    return String(error.message);
  }
  return String(error);
}

function defaultCodexRoot() {
  return process.env.CODEX_HOME && process.env.CODEX_HOME.trim() !== ''
    ? process.env.CODEX_HOME
    : path.join(os.homedir(), '.codex');
}

function firstNumber(...values) {
  for (const value of values) {
    if (isAvailable(value)) return value;
  }
  return UNAVAILABLE;
}

function walkJsonl(root, predicate, output = []) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return output;
  }

  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      walkJsonl(fullPath, predicate, output);
    } else if (entry.isFile() && predicate(entry.name, fullPath)) {
      output.push(fullPath);
    }
  }
  return output;
}

function readTailLines(file, maxBytes = RATE_LIMIT_TAIL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    if (length <= 0) return [];
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, start);
    let text = buffer.toString('utf8');
    if (start > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return text.split('\n').filter((line) => line.trim() !== '');
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failures
      }
    }
  }
}

function readJsonl(file) {
  const events = [];
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return events;
  }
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

function extractRateLimits(event) {
  if (!event || typeof event !== 'object') return null;
  const payload =
    event.payload && typeof event.payload === 'object' ? event.payload : null;
  if (payload?.rate_limits && typeof payload.rate_limits === 'object') {
    return payload.rate_limits;
  }
  if (event.rate_limits && typeof event.rate_limits === 'object') {
    return event.rate_limits;
  }
  return null;
}

function normalizeRateLimits(raw) {
  if (!raw || typeof raw !== 'object') {
    return { primary: UNAVAILABLE, secondary: UNAVAILABLE };
  }
  return {
    primary:
      raw.primary && typeof raw.primary === 'object'
        ? raw.primary
        : UNAVAILABLE,
    secondary:
      raw.secondary && typeof raw.secondary === 'object'
        ? raw.secondary
        : UNAVAILABLE,
  };
}

/**
 * Capture the newest available Codex rate-limit snapshot from rollout files.
 */
export function captureCodexRateLimits(options = {}) {
  const capturedAt = nowIso();
  const codexRoot =
    typeof options.codexRoot === 'string' && options.codexRoot.trim() !== ''
      ? options.codexRoot
      : defaultCodexRoot();

  try {
    const sessionsRoot = path.join(codexRoot, 'sessions');
    const files = walkJsonl(
      sessionsRoot,
      (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'),
    );
    if (files.length === 0) {
      return {
        capturedAt,
        status: UNAVAILABLE,
        primary: UNAVAILABLE,
        secondary: UNAVAILABLE,
      };
    }

    files.sort((a, b) => {
      try {
        return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
      } catch {
        return 0;
      }
    });

    // Prefer the newest rollout, but tolerate an in-progress file that has
    // not emitted its first token_count event yet.
    for (const file of files.slice(0, 10)) {
      const lines = readTailLines(file);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        let event;
        try {
          event = JSON.parse(lines[index]);
        } catch {
          continue;
        }
        const rateLimits = extractRateLimits(event);
        if (!rateLimits) continue;
        const normalized = normalizeRateLimits(rateLimits);
        if (
          normalized.primary !== UNAVAILABLE ||
          normalized.secondary !== UNAVAILABLE
        ) {
          return {
            capturedAt,
            status: 'ok',
            primary: normalized.primary,
            secondary: normalized.secondary,
          };
        }
      }
    }
  } catch {
    // Fall through to unavailable.
  }

  return {
    capturedAt,
    status: UNAVAILABLE,
    primary: UNAVAILABLE,
    secondary: UNAVAILABLE,
  };
}

function collectModels(event, models, seen) {
  const payload =
    event?.payload && typeof event.payload === 'object' ? event.payload : {};
  const candidates = [
    payload.model,
    payload.model_name,
    payload.thread_settings?.model,
    payload.base_instructions?.provenance?.model,
    payload.collaboration_mode?.model,
    payload.state?.collaboration_mode?.model,
    event?.model,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        models.push(candidate);
      }
    }
  }
}

function usageObjectFromEvent(event) {
  const payload =
    event?.payload && typeof event.payload === 'object' ? event.payload : null;
  if (!payload) return null;
  if (
    event.type === 'token_usage_record' ||
    payload.type === 'token_usage_record'
  ) {
    if (payload.usage && typeof payload.usage === 'object') return payload.usage;
    if (payload.info?.usage && typeof payload.info.usage === 'object') {
      return payload.info.usage;
    }
    if (event.usage && typeof event.usage === 'object') return event.usage;
  }
  return null;
}

function usageTurnKey(event, fallbackIndex) {
  const payload =
    event?.payload && typeof event.payload === 'object' ? event.payload : {};
  return (
    payload.turn_id ??
    payload.turnId ??
    event?.turn_id ??
    event?.turnId ??
    `record-${fallbackIndex}`
  );
}

function sumUsageRecords(records) {
  const summed = {
    input_tokens: { sum: 0, available: 0, total: 0 },
    cached_input_tokens: { sum: 0, available: 0, total: 0 },
    cache_write_input_tokens: { sum: 0, available: 0, total: 0 },
    output_tokens: { sum: 0, available: 0, total: 0 },
    reasoning_output_tokens: { sum: 0, available: 0, total: 0 },
  };

  const add = (key, value) => {
    summed[key].total += 1;
    if (isAvailable(value)) {
      summed[key].sum += value;
      summed[key].available += 1;
    }
  };

  for (const usage of records) {
    add('input_tokens', usage?.input_tokens ?? usage?.inputTokens);
    add(
      'cached_input_tokens',
      usage?.cached_input_tokens ?? usage?.cachedInputTokens,
    );
    add(
      'cache_write_input_tokens',
      usage?.cache_write_input_tokens ?? usage?.cacheWriteInputTokens,
    );
    add('output_tokens', usage?.output_tokens ?? usage?.outputTokens);
    add(
      'reasoning_output_tokens',
      usage?.reasoning_output_tokens ?? usage?.reasoningOutputTokens,
    );
  }

  const resolved = {};
  for (const [key, entry] of Object.entries(summed)) {
    resolved[key] =
      entry.total > 0 && entry.available === entry.total
        ? entry.sum
        : UNAVAILABLE;
  }
  return resolved;
}

function hasUsageNumbers(usage) {
  if (!usage || typeof usage !== 'object') return false;
  return [
    usage.input_tokens,
    usage.inputTokens,
    usage.cached_input_tokens,
    usage.cachedInputTokens,
    usage.output_tokens,
    usage.outputTokens,
    usage.total_tokens,
    usage.totalTokens,
  ].some((value) => isAvailable(value));
}

function codexTokensFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return createUnavailableTokens();

  const input = firstNumber(usage.input_tokens, usage.inputTokens);
  const cached = firstNumber(
    usage.cached_input_tokens,
    usage.cachedInputTokens,
  );
  const explicitUncached = firstNumber(
    usage.uncached_input_tokens,
    usage.uncachedInputTokens,
  );

  let uncachedInputTokens = UNAVAILABLE;
  if (isAvailable(input) && isAvailable(cached)) {
    // Codex input_tokens includes cached_input_tokens. If that invariant is
    // violated, the data is inconsistent; do not clamp to a fabricated 0.
    uncachedInputTokens = input >= cached ? input - cached : UNAVAILABLE;
  } else if (isAvailable(explicitUncached)) {
    uncachedInputTokens = explicitUncached;
  }

  const cacheWriteTokens = firstNumber(
    usage.cache_write_input_tokens,
    usage.cacheWriteInputTokens,
  );
  const outputTokens = firstNumber(usage.output_tokens, usage.outputTokens);
  const reasoningTokens = firstNumber(
    usage.reasoning_output_tokens,
    usage.reasoningOutputTokens,
  );
  const thinkingTokens = firstNumber(
    usage.thinking_tokens,
    usage.thinkingTokens,
  );

  return normalizeTokens({
    uncachedInputTokens,
    cacheReadTokens: cached,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    thinkingTokens,
  });
}

function collectFromRollout(file, since, until) {
  const events = readJsonl(file);
  const bound = v => v == null ? null : (typeof v === 'number' ? v : Date.parse(v));
  const lo = bound(since), hi = bound(until);
  const time = e => bound(e.timestamp);
  const bounded = (lo != null || hi != null) && events.some(e => { const t = time(e); return Number.isFinite(t) && ((lo != null && t < lo) || (hi != null && t > hi)); });
  const inside = e => { const t = time(e); return Number.isFinite(t) && (lo == null || t >= lo) && (hi == null || t <= hi); };
  const totals = events.filter(e => e.payload?.type === 'token_count' && e.payload?.info?.total_token_usage && Number.isFinite(time(e))).sort ( (a,b) => time(a)-time(b));
  const baseline = lo == null ? null : totals.filter(e => time(e) < lo).at(-1)?.payload.info.total_token_usage;
  const end = totals.filter(e => inside(e)).at(-1)?.payload.info.total_token_usage;
  const difference = baseline && end ? Object.fromEntries(Object.keys(end).map(k => [k, typeof end[k] === 'number' && typeof baseline[k] === 'number' && end[k] >= baseline[k] ? end[k] - baseline[k] : UNAVAILABLE])) : null;
  const models = [];
  const modelSet = new Set();
  const turns = new Set();
  let taskStarted = 0;
  let lastTotalUsage = null;
  let lastRateLimits = null;
  const usageByTurn = new Map();
  let recordIndex = 0;

  for (const event of events) {
    if (bounded && !inside(event)) continue;
    if (!event || typeof event !== 'object') continue;
    const payload =
      event.payload && typeof event.payload === 'object' ? event.payload : {};

    collectModels(event, models, modelSet);

    if (payload.turn_id !== undefined && payload.turn_id !== null) {
      turns.add(String(payload.turn_id));
    }
    if (event.type === 'turn_context' && event.payload?.turn_id) {
      turns.add(String(event.payload.turn_id));
    }
    if (event.type === 'event_msg' && payload.type === 'task_started') {
      taskStarted += 1;
    }

    if (event.type === 'event_msg' && payload.type === 'token_count') {
      if (payload.info && typeof payload.info === 'object') {
        if (payload.info.total_token_usage) {
          lastTotalUsage = payload.info.total_token_usage;
        }
      }
      const rateLimits = extractRateLimits(event);
      if (rateLimits) lastRateLimits = rateLimits;
    }

    const usage = usageObjectFromEvent(event) ?? (bounded && payload.type === 'token_count' ? payload.info?.last_token_usage : null);
    if (usage) {
      usageByTurn.set(JSON.stringify(event), usage);
      recordIndex += 1;
    }
  }

  let usage = null;
  if (bounded && difference) {
    usage = difference;
  } else if (!bounded && hasUsageNumbers(lastTotalUsage)) {
    usage = lastTotalUsage;
  } else if (usageByTurn.size > 0) {
    usage = sumUsageRecords([...usageByTurn.values()]);
  }

  const relevant = events.filter(e => (!bounded || inside(e)) && ((e.payload?.type === 'message' && e.payload?.role === 'assistant') || e.payload?.type === 'agent_message' || e.payload?.type === 'function_call_output' || e.payload?.type === 'tool_call_output'));
  const assistant = relevant.filter(e => e.payload?.role === 'assistant' || e.payload?.type === 'agent_message').at(-1);
  const outputs = relevant.filter(e => /(?:function|tool)_call_output/.test(e.payload?.type));
  const evidence = JSON.stringify([assistant, ...outputs]);
  const outcomeHint = /sandbox_apply[\s\S]{0,100}operation not permitted/i.test(evidence) ? 'sandbox_blocked' : /status[\s\S]{0,12}blocked|\bblocked\b/i.test(evidence) ? 'blocked' : /\b(completed|finished|successfully|done)\b|已完成/i.test(JSON.stringify(assistant)) || events.some(e => (!bounded || inside(e)) && e.payload?.type === 'task_complete') ? 'completed' : 'unknown';
  return {
    outcomeHint,
    windowMode: bounded ? 'time-bounded' : 'full-session',
    tokens: hasUsageNumbers(usage)
      ? codexTokensFromUsage(usage)
      : createUnavailableTokens(),
    models,
    turns: turns.size > 0 ? turns.size : taskStarted,
    rateLimits: lastRateLimits
      ? normalizeRateLimits(lastRateLimits)
      : UNAVAILABLE,
    resolved: hasUsageNumbers(usage),
  };
}

function fallbackTokens(usage) {
  if (!usage || typeof usage !== 'object') return createUnavailableTokens();

  const input = firstNumber(
    usage.inputTokens,
    usage.input_tokens,
    usage.uncachedInputTokens,
  );
  const cached = firstNumber(
    usage.cachedInputTokens,
    usage.cached_input_tokens,
    usage.cacheReadTokens,
  );
  const explicitUncached = firstNumber(
    usage.uncachedInputTokens,
    usage.uncached_input_tokens,
  );

  let uncachedInputTokens = UNAVAILABLE;
  if (isAvailable(explicitUncached) && !isAvailable(usage.inputTokens)) {
    uncachedInputTokens = explicitUncached;
  } else if (isAvailable(input) && isAvailable(cached)) {
    uncachedInputTokens = input >= cached ? input - cached : UNAVAILABLE;
  } else if (isAvailable(explicitUncached)) {
    uncachedInputTokens = explicitUncached;
  }

  const outputTokens = firstNumber(
    usage.outputTokens,
    usage.output_tokens,
  );

  return normalizeTokens({
    uncachedInputTokens,
    cacheReadTokens: cached,
    // Contract: dispatcher fallbacks cannot observe these two fields.
    cacheWriteTokens: UNAVAILABLE,
    outputTokens,
    reasoningTokens: UNAVAILABLE,
    thinkingTokens: UNAVAILABLE,
  });
}

function findRolloutFiles(codexRoot, sessionId) {
  const roots = [
    path.join(codexRoot, 'sessions'),
    path.join(codexRoot, 'archived_sessions'),
  ];
  const files = [];
  for (const root of roots) {
    walkJsonl(
      root,
      (name) => name.includes(sessionId) && name.endsWith('.jsonl'),
      files,
    );
  }
  files.sort((a, b) => {
    try {
      return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
    } catch {
      return 0;
    }
  });
  return files;
}

/**
 * Collect Codex session usage.
 */
export function collectCodexSessions({
  sessionIds = [],
  codexRoot,
  since, until,
  fallbackUsageBySession = {},
} = {}) {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
    return {
      status: 'ok',
      sessions: [],
      totals: createEmptyTokens(),
      rateLimits: UNAVAILABLE,
    };
  }

  const root =
    typeof codexRoot === 'string' && codexRoot.trim() !== ''
      ? codexRoot
      : defaultCodexRoot();
  const fallback =
    fallbackUsageBySession && typeof fallbackUsageBySession === 'object'
      ? fallbackUsageBySession
      : {};

  const sessions = [];
  const resolvedTokens = [];
  let aggregateRateLimits = UNAVAILABLE;

  for (const rawSessionId of sessionIds) {
    const sessionId = String(rawSessionId);
    const files = findRolloutFiles(root, sessionId);

    if (files.length > 0) {
      const inspected = collectFromRollout(files[0], since, until);
      if (inspected.resolved) {
        sessions.push({
          sessionId,
          source: 'rollout',
          outcomeHint: inspected.outcomeHint,
          windowMode: inspected.windowMode,
          rolloutPath: files[0],
          tokens: inspected.tokens,
          models: inspected.models,
          turns: inspected.turns,
          rateLimits: inspected.rateLimits,
        });
        resolvedTokens.push(inspected.tokens);
        if (
          aggregateRateLimits === UNAVAILABLE &&
          inspected.rateLimits !== UNAVAILABLE
        ) {
          aggregateRateLimits = inspected.rateLimits;
        }
        continue;
      }
    }

    if (
      !since && !until && fallback[sessionId] &&
      typeof fallback[sessionId] === 'object'
    ) {
      const tokens = fallbackTokens(fallback[sessionId]);
      sessions.push({
        sessionId,
        source: 'dispatcher-fallback',
        outcomeHint: 'unknown',
        tokens,
        models: Array.isArray(fallback[sessionId].models)
          ? fallback[sessionId].models
          : [],
        turns: isAvailable(fallback[sessionId].turns)
          ? fallback[sessionId].turns
          : UNAVAILABLE,
        rateLimits: UNAVAILABLE,
      });
      resolvedTokens.push(tokens);
      continue;
    }

    sessions.push({
      sessionId,
      source: 'unavailable',
      outcomeHint: files.length ? collectFromRollout(files[0], since, until).outcomeHint : 'unknown',
      tokens: createUnavailableTokens(),
      models: [],
      turns: UNAVAILABLE,
      rateLimits: UNAVAILABLE,
      error: `no rollout or dispatcher fallback for ${sessionId}`,
    });
  }

  const totals =
    resolvedTokens.length > 0
      ? sumTokenBuckets(resolvedTokens)
      : createUnavailableTokens();

  return {
    status: resolvedTokens.length > 0 ? 'ok' : UNAVAILABLE,
    sessions,
    totals,
    rateLimits: aggregateRateLimits,
  };
}
