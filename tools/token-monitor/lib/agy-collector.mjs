/**
 * AGY telemetry collectors.
 *
 * Reads quota via the local `agy usage --json` command (never an LLM call)
 * and token activity from the Antigravity transcript JSONL.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  UNAVAILABLE,
  createUnavailableTokens,
  isAvailable,
  normalizeTokens,
  sumTokenBuckets,
} from './schema.mjs';

const QUOTA_TIMEOUT_MS = 15_000;

function nowIso() {
  return new Date().toISOString();
}

function errorMessage(error) {
  if (error && typeof error === 'object' && 'message' in error) {
    return String(error.message);
  }
  return String(error);
}

function valueOrUnavailable(value) {
  return value === undefined || value === null ? UNAVAILABLE : value;
}

function parseLooseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Commands occasionally print a log line before the JSON document.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function agyCandidates() {
  const home = os.homedir();
  return [
    path.join(home, '.local', 'bin', 'agy'),
    path.join(home, '.gemini', 'bin', 'agy'),
  ];
}

function runAgyUsage(onPath) {
  const candidates = agyCandidates();
  let lastError = 'agy binary not found';

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const result = spawnSync(candidate, ['usage', '--json'], {
      timeout: QUOTA_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error) {
      lastError = `${candidate}: ${result.error.message}`;
      continue;
    }
    if (result.status !== 0) {
      lastError = `${candidate}: exit ${result.status} ${
        (result.stderr || '').trim()
      }`.trim();
      continue;
    }
    const parsed = parseLooseJson(result.stdout);
    if (parsed) return parsed;
    lastError = `${candidate}: output is not valid JSON`;
  }

  const pathResult = spawnSync(onPath, ['usage', '--json'], {
    timeout: QUOTA_TIMEOUT_MS,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!pathResult.error && pathResult.status === 0) {
    const parsed = parseLooseJson(pathResult.stdout);
    if (parsed) return parsed;
    lastError = 'agy on PATH: output is not valid JSON';
  } else if (pathResult.error) {
    lastError = `agy on PATH: ${pathResult.error.message}`;
  } else {
    lastError = `agy on PATH: exit ${pathResult.status}`;
  }

  throw new Error(lastError);
}

function extractGroups(payload) {
  if (!payload || typeof payload !== 'object') return null;
  let command = payload.command;
  if (typeof command === 'string') command = parseLooseJson(command);
  const data =
    (command && typeof command === 'object' ? command.data : undefined) ??
    payload.data;
  if (!data || typeof data !== 'object') return null;
  if (!Array.isArray(data.groups)) return null;
  return data.groups;
}

/**
 * Capture a quota snapshot.
 *
 * `options.execAgyUsage` may be a function (sync or async) returning either
 * the parsed JSON object or the raw command stdout. It can also be a plain
 * object/string for fixture-driven tests.
 */
export async function captureAgyQuotaSnapshot(options = {}) {
  const capturedAt = nowIso();
  const injected = options.execAgyUsage;

  try {
    let payload;
    if (injected !== undefined) {
      if (typeof injected === 'function') {
        payload = await injected();
      } else {
        payload = injected;
      }
      if (typeof payload === 'string') payload = parseLooseJson(payload);
    } else {
      const onPath = process.platform === 'win32' ? 'agy.cmd' : 'agy';
      payload = runAgyUsage(onPath);
    }

    if (!payload || typeof payload !== 'object') {
      throw new Error('agy usage output is not a JSON object');
    }

    const groups = extractGroups(payload);
    if (!groups) {
      throw new Error('agy usage output is missing command.data.groups[]');
    }

    const buckets = {};
    for (const group of groups) {
      if (!group || typeof group !== 'object') continue;
      const groupName = valueOrUnavailable(group.name);
      const groupBuckets = Array.isArray(group.buckets) ? group.buckets : [];
      for (const bucket of groupBuckets) {
        if (!bucket || typeof bucket !== 'object') continue;
        const id = bucket.id;
        if (id === undefined || id === null) continue;
        buckets[String(id)] = {
          id: String(id),
          name: valueOrUnavailable(bucket.name),
          group: groupName,
          window: valueOrUnavailable(bucket.window),
          remainingFraction: valueOrUnavailable(bucket.remaining_fraction),
          resetTime: valueOrUnavailable(bucket.reset_time),
        };
      }
    }

    return { capturedAt, status: 'ok', buckets };
  } catch (error) {
    return {
      capturedAt,
      status: UNAVAILABLE,
      error: errorMessage(error),
      buckets: {},
    };
  }
}

/**
 * Compute remaining-fraction consumption between two quota snapshots.
 */
export function computeAgyQuotaDelta(beforeSnap, afterSnap) {
  if (
    !beforeSnap ||
    !afterSnap ||
    beforeSnap.status !== 'ok' ||
    afterSnap.status !== 'ok'
  ) {
    return { status: UNAVAILABLE, buckets: {} };
  }

  const beforeBuckets =
    beforeSnap.buckets && typeof beforeSnap.buckets === 'object'
      ? beforeSnap.buckets
      : {};
  const afterBuckets =
    afterSnap.buckets && typeof afterSnap.buckets === 'object'
      ? afterSnap.buckets
      : {};

  const buckets = {};
  for (const id of Object.keys(beforeBuckets)) {
    if (!Object.prototype.hasOwnProperty.call(afterBuckets, id)) continue;
    const before = beforeBuckets[id] ?? {};
    const after = afterBuckets[id] ?? {};
    const resetCrossed = before.resetTime !== after.resetTime;

    let deltaFraction = UNAVAILABLE;
    if (
      !resetCrossed &&
      isAvailable(before.remainingFraction) &&
      isAvailable(after.remainingFraction)
    ) {
      deltaFraction = Number(
        (before.remainingFraction - after.remainingFraction).toFixed(9),
      );
    }

    buckets[id] = {
      id: String(id),
      name: valueOrUnavailable(after.name ?? before.name),
      group: valueOrUnavailable(after.group ?? before.group),
      window: valueOrUnavailable(after.window ?? before.window),
      resetCrossed,
      deltaFraction,
    };
  }

  return { status: 'ok', buckets };
}

function normalizeBound(value) {
  if (isAvailable(value)) {
    // Numeric bounds are milliseconds; tolerate 10-digit second epochs.
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return numeric < 1e11 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parseCreatedAt(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function addNumber(target, key, value) {
  target[key].total += 1;
  if (isAvailable(value)) {
    target[key].sum += value;
    target[key].available += 1;
  }
}

function resolvedNumber(target, key) {
  const entry = target[key];
  if (entry.total === 0 || entry.available !== entry.total) return UNAVAILABLE;
  return entry.sum;
}

function checkpointComponentBucket(event) {
  const inputTokens = event.input_tokens;
  const cacheReadTokens = event.cache_read_tokens;
  const outputTokens = event.output_tokens;
  if (
    !isAvailable(inputTokens) ||
    !isAvailable(cacheReadTokens) ||
    !isAvailable(outputTokens)
  ) {
    return null;
  }
  return normalizeTokens({
    uncachedInputTokens: inputTokens,
    cacheReadTokens,
    outputTokens,
  });
}

function checkpointTokensFor(event, componentBucket) {
  // Only a complete component triple or an explicit total is trustworthy.
  // Summing a subset would fabricate a total that looks complete.
  if (isAvailable(event.total_tokens)) return event.total_tokens;
  return componentBucket?.totalTokens ?? UNAVAILABLE;
}

function normalizeTotals(totals) {
  return normalizeTokens({
    uncachedInputTokens: resolvedNumber(totals, 'uncachedInputTokens'),
    cacheReadTokens: resolvedNumber(totals, 'cacheReadTokens'),
    cacheWriteTokens: resolvedNumber(totals, 'cacheWriteTokens'),
    outputTokens: resolvedNumber(totals, 'outputTokens'),
    reasoningTokens: resolvedNumber(totals, 'reasoningTokens'),
    thinkingTokens: resolvedNumber(totals, 'thinkingTokens'),
  });
}

// Stream events may use `event` or `type`, and wrap payloads in `init`/`step_update`/`step`/`result`.
export function parseAgyStreamJson(ndjsonText) {
  if (typeof ndjsonText !== 'string') return null;
  const events = [];
  for (const line of ndjsonText.split(/\r?\n/)) { try { const e = JSON.parse(line); if (e && typeof e === 'object') events.push(e); } catch {} }
  const eventKind = e => e.event ?? e.type;
  if (!events.some(e => ['init', 'step_update', 'result'].includes(eventKind(e)))) return null;
  const rawInit = events.find(e => eventKind(e) === 'init') ?? {};
  const init = rawInit.init && typeof rawInit.init === 'object' ? { ...rawInit, ...rawInit.init } : rawInit;
  const rawResult = events.filter(e => eventKind(e) === 'result').at(-1) ?? {};
  const result = rawResult.result && typeof rawResult.result === 'object' ? { ...rawResult, ...rawResult.result } : rawResult;
  const steps = new Map();
  for (const e of events.filter(e => eventKind(e) === 'step_update')) {
    const inner = e.step_update ?? e.step;
    const step = { ...e, ...(inner && typeof inner === 'object' ? inner : {}) };
    const key = step.step_index;
    if (key == null) continue;
    const previous = steps.get(key);
    if (!previous || previous.state !== 'DONE' || step.state === 'DONE') steps.set(key, step);
  }
  const all = [...steps.values()];
  const responses = all.filter(e => e.step_type === 'agent_response' && e.state === 'DONE');
  const tools = all.filter(e => e.step_type === 'tool' && e.state === 'DONE');
  const usageToTokens = u => normalizeTokens({ uncachedInputTokens: u?.input_tokens ?? u?.uncached_input_tokens, cacheReadTokens: u?.cache_read_tokens ?? u?.cached_input_tokens, outputTokens: u?.output_tokens, thinkingTokens: u?.thinking_tokens, cacheWriteTokens: UNAVAILABLE, reasoningTokens: UNAVAILABLE });
  const usages = responses.map(e => e.usage ?? e.agent_response?.usage);
  const completeStepUsage = usages.length > 0 && usages.every(u => isAvailable(u?.input_tokens ?? u?.uncached_input_tokens) && isAvailable(u?.cache_read_tokens ?? u?.cached_input_tokens) && isAvailable(u?.output_tokens));
  const stepTokens = completeStepUsage ? sumTokenBuckets(usages.map(usageToTokens)) : null;
  const resultTokens = result.usage ? usageToTokens(result.usage) : null;
  const fields = ['uncachedInputTokens', 'cacheReadTokens', 'outputTokens', 'thinkingTokens'];
  const comparableFields = fields.filter(k => isAvailable(stepTokens?.[k]) || isAvailable(resultTokens?.[k]));
  const comparable = stepTokens && resultTokens && comparableFields.length > 0 && comparableFields.every(k => isAvailable(stepTokens[k]) && isAvailable(resultTokens[k]));
  const streamUsageMatchesResult = comparable ? comparableFields.every(k => stepTokens[k] === resultTokens[k]) : UNAVAILABLE;
  // Inspect invocation data only: output and other result metadata are not evidence of a call.
  const invocationText = e => {
    const candidates = [e, e.tool, e.tool_call, e.toolCall, e.tool_info].filter(v => v && typeof v === 'object');
    const values = [];
    const keys = /^(?:toolName|tool_name|name|arguments|args|parameters|input|CommandLine|TargetFile|Path|AbsolutePath|Pattern|command|command_line)$/i;
    for (const candidate of candidates) for (const [key, value] of Object.entries(candidate)) {
      if (keys.test(key) && value != null) values.push(value);
    }
    return JSON.stringify(values);
  };
  const toolNameOf = e => String(e.tool_name ?? e.toolName ?? e.tool_info?.name ?? e.name ?? '').toLowerCase();
  const commandTextOf = e => {
    const p = e.tool_info?.parameters ?? e.parameters ?? e.arguments ?? e.args ?? {};
    return typeof p === 'string' ? p : String(p.CommandLine ?? p.command ?? p.command_line ?? e.input ?? '');
  };
  const isShellTool = name => name === 'run_command' || name === 'shell';
  const dispatchCmdPattern = /(?:codex|dsh)-dispatch\.mjs|(?:codex|dsh)[-_ ]worker\s+dispatch/i;
  const expandedEvidence = Array.isArray(init.expanded_commands)
    ? init.expanded_commands.map(c => ({ source: 'init.expanded_commands', name: c?.name ?? UNAVAILABLE, type: c?.type ?? UNAVAILABLE }))
    : [];
  const toolSkillEvidence = all.filter(e => e.step_type === 'tool' && /SKILL\.md/i.test(invocationText(e)));
  const evidence = [...expandedEvidence, ...toolSkillEvidence];
  const toolEvents = tools.map(e => {
    const name = toolNameOf(e);
    const isDispatchCall = isShellTool(name)
      ? dispatchCmdPattern.test(commandTextOf(e))
      : /^(?:codex|dsh)[-_ ]worker$/i.test(name);
    return { ...e, isDispatchCall };
  });
  return { status: 'ok', agySource: 'stream-json', conversationId: result.conversation_id ?? init.conversation_id ?? UNAVAILABLE, models: typeof init.model === 'string' && init.model ? [init.model] : UNAVAILABLE, turns: responses.length, toolCalls: tools.length, tokens: stepTokens ?? resultTokens ?? createUnavailableTokens(), streamUsageMatchesResult, loadedSkillEvidence: evidence.length ? evidence : UNAVAILABLE, toolEvents, cliReportedUsage: result.usage ?? UNAVAILABLE, result, checkpointCount: UNAVAILABLE, checkpointTokens: UNAVAILABLE };
}

export function detectAgyQuotaContamination({ agyRoot, conversationId, since, until } = {}) {
  const lo = normalizeBound(since), hi = normalizeBound(until);
  if (lo === null || hi === null || hi < lo) return { status: UNAVAILABLE, contaminated: UNAVAILABLE, cleanGuaranteed: false };
  const root = agyRoot ?? path.join(os.homedir(), '.gemini', 'antigravity');
  const ids = new Set(); let readable = false;
  const visit = (file, id) => {
    try { const st = fs.statSync(file); if (st.isDirectory()) { for (const name of fs.readdirSync(file)) visit(path.join(file, name), id); } else if (st.isFile() && st.mtimeMs >= lo && st.mtimeMs <= hi) ids.add(id); } catch {}
  };
  try { for (const id of fs.readdirSync(path.join(root, 'brain'))) if (id !== conversationId) visit(path.join(root, 'brain', id, '.system_generated'), id); readable = true; } catch {}
  try { for (const name of fs.readdirSync(path.join(root, 'conversations'))) if (name.endsWith('.pb') && name !== `${conversationId}.pb`) visit(path.join(root, 'conversations', name), name.slice(0, -3)); readable = true; } catch {}
  if (!readable) return { status: UNAVAILABLE, contaminated: UNAVAILABLE, cleanGuaranteed: false, note: 'Local conversation sources are unavailable.' };
  const concurrentConversationIds = [...ids].sort(), concurrentCount = ids.size;
  return { status: concurrentCount ? 'known_contaminated' : 'no_local_concurrency_detected', contaminated: concurrentCount > 0, cleanGuaranteed: false, concurrentConversationIds, concurrentCount, note: 'Local concurrency detection cannot guarantee clean quota; remote devices or background account activity may consume quota.' };
}

function unavailableTranscript(error) {
  return {
    status: UNAVAILABLE,
    agySource: UNAVAILABLE,
    error,
    tokens: createUnavailableTokens(),
    turns: UNAVAILABLE,
    toolCalls: UNAVAILABLE,
    models: UNAVAILABLE,
    checkpointCount: UNAVAILABLE,
    checkpointTokens: UNAVAILABLE,
    firstTimestamp: UNAVAILABLE,
    lastTimestamp: UNAVAILABLE,
    durationSec: UNAVAILABLE,
  };
}

/**
 * Collect AGY transcript activity for a conversation.
 */
export function collectAgyTranscript({
  conversationId,
  since,
  until,
  agyRoot,
  cliReportedUsage,
  streamJsonText,
} = {}) {
  const stream = parseAgyStreamJson(streamJsonText);
  if (typeof conversationId !== 'string' || conversationId.trim() === '') {
    return stream ?? unavailableTranscript('conversationId is required');
  }

  const root =
    agyRoot && typeof agyRoot === 'string'
      ? agyRoot
      : path.join(os.homedir(), '.gemini', 'antigravity');
  const transcriptPath = path.join(
    root,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );

  let text;
  try {
    text = fs.readFileSync(transcriptPath, 'utf8');
  } catch (error) {
    return stream ?? unavailableTranscript(errorMessage(error));
  }

  const sinceMs = normalizeBound(since);
  const untilMs = normalizeBound(until);

  const totals = {
    uncachedInputTokens: { sum: 0, available: 0, total: 0 },
    cacheReadTokens: { sum: 0, available: 0, total: 0 },
    cacheWriteTokens: { sum: 0, available: 0, total: 0 },
    outputTokens: { sum: 0, available: 0, total: 0 },
    reasoningTokens: { sum: 0, available: 0, total: 0 },
    thinkingTokens: { sum: 0, available: 0, total: 0 },
  };

  let turns = 0;
  let toolCalls = 0;
  let sawPlanner = false;
  let checkpointCount = 0;
  let checkpointTotal = 0;
  let checkpointAvailable = 0;
  let checkpointSeen = 0;
  const checkpointBuckets = [];
  const models = [];
  const modelSet = new Set();
  let firstMs = null;
  let lastMs = null;

  const events = [];
  const steps = new Map();
  for (const line of text.split('\n')) {
    let event; try { event = JSON.parse(line); } catch { continue; }
    if (!event || typeof event !== 'object') continue;
    if (event.step_index == null) events.push(event);
    else if ((event.type && event.created_at) || !steps.has(event.step_index)) steps.set(event.step_index, event);
  }
  for (const event of [...events, ...steps.values()]) {

    const timestampMs = parseCreatedAt(event.created_at);
    if (timestampMs !== null) {
      if (sinceMs !== null && timestampMs < sinceMs) continue;
      if (untilMs !== null && timestampMs > untilMs) continue;
      if (firstMs === null || timestampMs < firstMs) firstMs = timestampMs;
      if (lastMs === null || timestampMs > lastMs) lastMs = timestampMs;
    } else if (sinceMs !== null || untilMs !== null) {
      // Cannot place this event inside the requested window.
      continue;
    }

    if (event.type === 'PLANNER_RESPONSE') {
      sawPlanner = true;
      turns += 1;
      if (Array.isArray(event.tool_calls)) toolCalls += event.tool_calls.length;

      if (typeof event.model === 'string' && event.model.trim() !== '') {
        if (!modelSet.has(event.model)) {
          modelSet.add(event.model);
          models.push(event.model);
        }
      }

      addNumber(totals, 'uncachedInputTokens', event.input_tokens);
      addNumber(totals, 'cacheReadTokens', event.cache_read_tokens);
      addNumber(totals, 'outputTokens', event.output_tokens);
      addNumber(totals, 'reasoningTokens', event.reasoning_tokens);
      addNumber(totals, 'thinkingTokens', event.thinking_tokens);
    } else if (event.type === 'CHECKPOINT') {
      checkpointCount += 1;
      checkpointSeen += 1;
      const componentBucket = checkpointComponentBucket(event);
      if (componentBucket) checkpointBuckets.push(componentBucket);
      const value = checkpointTokensFor(event, componentBucket);
      if (isAvailable(value)) {
        checkpointTotal += value;
        checkpointAvailable += 1;
      }
    }
  }

  const checkpointTokens =
    checkpointSeen > 0 && checkpointAvailable === checkpointSeen
      ? checkpointTotal
      : checkpointSeen > 0
        ? UNAVAILABLE
        : 0;

  // Fold CHECKPOINT input/cache_read/output into the AGY aggregate buckets
  // only when every checkpoint exposed the complete triple. This keeps
  // totalInputTokens/totalTokens consistent and lets sumTokenBuckets() retain
  // the checkpoint contribution. Partial checkpoints stay UNAVAILABLE above
  // and are never silently summed.
  const checkpointComponentsComplete =
    checkpointSeen > 0 && checkpointBuckets.length === checkpointSeen;
  if (checkpointComponentsComplete) {
    const checkpointSum = sumTokenBuckets(checkpointBuckets);
    for (const field of [
      'uncachedInputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'outputTokens',
      'reasoningTokens',
      'thinkingTokens',
    ]) {
      if (isAvailable(checkpointSum[field])) {
        totals[field].sum += checkpointSum[field];
        totals[field].available += 1;
        totals[field].total += 1;
      }
    }
  }

  let tokens;
  if (!sawPlanner && !checkpointComponentsComplete) {
    tokens = createUnavailableTokens();
    if (checkpointSeen > 0 && isAvailable(checkpointTokens)) {
      tokens.totalTokens = checkpointTokens;
    }
  } else {
    tokens = normalizeTotals(totals);
    if (!sawPlanner && checkpointSeen > 0 && isAvailable(checkpointTokens)) {
      tokens.totalTokens = checkpointTokens;
    }
    if (
      !checkpointComponentsComplete &&
      checkpointSeen > 0 &&
      isAvailable(checkpointTokens)
    ) {
      // Components are missing, so the checkpoint total cannot be allocated
      // to the buckets above. Preserve the explicit total; schema keeps it
      // even though normalization cannot derive it.
      tokens.totalTokens = isAvailable(tokens.totalTokens)
        ? tokens.totalTokens + checkpointTokens
        : checkpointTokens;
    }
  }

  return {
    ...(cliReportedUsage !== undefined ? { cliReportedUsage } : {}),
    status: 'ok',
    agySource: 'transcript',
    transcriptPath,
    tokens,
    turns,
    toolCalls,
    models,
    checkpointCount,
    checkpointTokens,
    firstTimestamp:
      firstMs === null ? UNAVAILABLE : new Date(firstMs).toISOString(),
    lastTimestamp:
      lastMs === null ? UNAVAILABLE : new Date(lastMs).toISOString(),
    durationSec:
      firstMs !== null && lastMs !== null && lastMs >= firstMs
        ? firstMs === lastMs
          ? UNAVAILABLE
          : Number(((lastMs - firstMs) / 1000).toFixed(3))
        : UNAVAILABLE,
  };
}
