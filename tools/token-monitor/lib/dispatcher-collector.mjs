/**
 * Dispatcher event collector.
 *
 * Correlates single worker dispatches (codex/dsh *-worker-state.json) with
 * swarm workers (swarms/<id>/swarm.json) for a conversation or cwd window.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { UNAVAILABLE, isAvailable } from './schema.mjs';

const FAILED_STATES = new Set(['fail', 'failed', 'error']);
const BLOCKED_STATES = new Set(['blocked']);

function defaultCodexRoot() {
  return process.env.CODEX_HOME && process.env.CODEX_HOME.trim() !== ''
    ? process.env.CODEX_HOME
    : path.join(os.homedir(), '.codex');
}

function defaultDshRoot() {
  return process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readTasks(file) {
  const document = readJson(file);
  if (!document) return null;
  if (Array.isArray(document.tasks)) return document.tasks;
  if (document.tasks && typeof document.tasks === 'object') {
    return Object.values(document.tasks);
  }
  return [];
}

function readSwarms(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  const swarms = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, entry.name, 'swarm.json');
    if (!fs.existsSync(file)) continue;
    const swarm = readJson(file);
    if (swarm && typeof swarm === 'object') {
      swarms.push({ swarm, file });
    }
  }
  return swarms;
}

function toTimestampMs(value) {
  if (isAvailable(value)) {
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

export function parseElapsedSec(value) {
  if (isAvailable(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return UNAVAILABLE;
}

function normalizeCwd(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    return path.resolve(value);
  } catch {
    return value;
  }
}

function matchesTarget(item, conversationId, cwd) {
  if (!item || typeof item !== 'object') return false;
  if (conversationId) {
    return (
      item.conversationId === conversationId ||
      item.rootConversationId === conversationId
    );
  }
  if (cwd) {
    const target = normalizeCwd(cwd);
    const candidate = normalizeCwd(item.taskCwd ?? item.cwd);
    return target !== null && candidate === target;
  }
  return true;
}

function overlapsWindow(startValue, endValue, sinceMs, untilMs) {
  const start = toTimestampMs(startValue);
  const end = toTimestampMs(endValue) ?? start;
  if (start === null && end === null) {
    return sinceMs === null && untilMs === null;
  }
  if (sinceMs !== null && end !== null && end < sinceMs) return false;
  if (untilMs !== null && start !== null && start > untilMs) return false;
  return true;
}

function taskStart(task) {
  return task.startedAt ?? task.createdAt ?? task.updatedAt;
}

function taskEnd(task) {
  return (
    task.finishedAt ??
    task.updatedAt ??
    task.startedAt ??
    task.createdAt
  );
}

function addUnique(list, seen, value) {
  if (typeof value !== 'string' || value.trim() === '') return;
  if (seen.has(value)) return;
  seen.add(value);
  list.push(value);
}

function isLandApplied(worker) {
  const receipt = worker?.landReceipt;
  if (!receipt || typeof receipt !== 'object') return false;
  return (
    receipt.state === 'applied' ||
    isAvailable(receipt.appliedAt) ||
    typeof receipt.appliedAt === 'string'
  );
}

function isFailedTask(task) {
  return FAILED_STATES.has(String(task?.status ?? '').toLowerCase());
}

function isBlockedTask(task) {
  return BLOCKED_STATES.has(String(task?.status ?? '').toLowerCase());
}

function isFailedWorker(worker) {
  const state = String(worker?.state ?? '').toLowerCase();
  return FAILED_STATES.has(state) || BLOCKED_STATES.has(state);
}

function fallbackFromCodexTask(task) {
  const usage = task?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const entry = {
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    elapsedSec: parseElapsedSec(task.elapsedSec),
    profile: task.profile,
    status: task.status,
  };
  const hasNumbers = [
    entry.inputTokens,
    entry.cachedInputTokens,
    entry.outputTokens,
    entry.totalTokens,
  ].some((value) => isAvailable(value));
  return hasNumbers ? entry : null;
}

function fallbackFromDshTask(task) {
  const usage = task?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const entry = {
    inputTokens: usage.inputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: isAvailable(usage.cacheWriteTokens)
      ? usage.cacheWriteTokens
      : UNAVAILABLE,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    steps: usage.steps,
    elapsedSec: parseElapsedSec(task.elapsedSec),
    tier: task.tier,
    effort: task.effort,
    status: task.status,
  };
  const hasNumbers = [
    entry.inputTokens,
    entry.cacheReadTokens,
    entry.outputTokens,
    entry.totalTokens,
  ].some((value) => isAvailable(value));
  return hasNumbers ? entry : null;
}

function fallbackFromCodexWorker(worker) {
  const usage = worker?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const entry = {
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    elapsedSec: parseElapsedSec(worker.elapsedSec),
    profile: worker.profile,
    state: worker.state,
  };
  const hasNumbers = [
    entry.inputTokens,
    entry.cachedInputTokens,
    entry.outputTokens,
    entry.totalTokens,
  ].some((value) => isAvailable(value));
  return hasNumbers ? entry : null;
}

function fallbackFromDshWorker(worker) {
  const usage = worker?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const entry = {
    inputTokens: usage.inputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: isAvailable(usage.cacheWriteTokens)
      ? usage.cacheWriteTokens
      : UNAVAILABLE,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    steps: usage.steps,
    elapsedSec: parseElapsedSec(worker.elapsedSec),
    tier: worker.tier,
    effort: worker.effort,
    state: worker.state,
  };
  const hasNumbers = [
    entry.inputTokens,
    entry.cacheReadTokens,
    entry.outputTokens,
    entry.totalTokens,
  ].some((value) => isAvailable(value));
  return hasNumbers ? entry : null;
}

function mergeFallback(target, sessionId, entry, order) {
  if (!entry || typeof sessionId !== 'string' || sessionId.trim() === '') {
    return;
  }
  const previous = target[sessionId];
  if (previous && previous.order > order) return;
  target[sessionId] = { ...entry, order };
}

/**
 * Collect dispatcher events and fallback usage for a conversation/window.
 */
export function collectDispatcherEvents({
  conversationId,
  cwd,
  since,
  until,
  codexRoot,
  dshRoot,
} = {}) {
  if (!conversationId && !(since && until)) throw new Error("conversationId or since and until are required");
  const codex =
    typeof codexRoot === 'string' && codexRoot.trim() !== ''
      ? codexRoot
      : defaultCodexRoot();
  const dsh =
    typeof dshRoot === 'string' && dshRoot.trim() !== ''
      ? dshRoot
      : defaultDshRoot();

  const sinceMs = toTimestampMs(since);
  const untilMs = toTimestampMs(until);

  const codexStatePath = path.join(codex, 'codex-worker-state.json');
  const dshStatePath = path.join(dsh, 'dsh-worker-state.json');
  const codexTasks = readTasks(codexStatePath);
  const dshTasks = readTasks(dshStatePath);
  const codexSwarms = readSwarms(path.join(codex, 'swarms'));
  const dshSwarms = readSwarms(path.join(dsh, 'swarms'));

  // A missing/unreadable source is not the same as an observed empty source.
  // Only return numeric zero counts when at least one source was actually read.
  const hasAnySource =
    codexTasks !== null ||
    dshTasks !== null ||
    codexSwarms !== null ||
    dshSwarms !== null;
  if (!hasAnySource) {
    return {
      status: UNAVAILABLE,
      codexSessionIds: [],
      dshSessionIds: [],
      fallbackUsage: { codex: {}, dsh: {} },
      counts: {
        dispatchCount: UNAVAILABLE,
        singleCount: UNAVAILABLE,
        swarmCount: UNAVAILABLE,
        workerCount: UNAVAILABLE,
        wakeCount: UNAVAILABLE,
        landAppliedCount: UNAVAILABLE,
        failedOrBlockedCount: UNAVAILABLE,
      },
    };
  }

  const allSwarms = [];
  const swarmKeys = new Set();
  for (const [swarms, engine] of [
    [codexSwarms, 'codex'],
    [dshSwarms, 'dsh'],
  ]) {
    for (const item of swarms ?? []) {
      const key = item.swarm.swarmId ?? item.file;
      if (swarmKeys.has(key)) continue;
      swarmKeys.add(key);
      allSwarms.push({ ...item, engine });
    }
  }

  const matchedCodexTasks = (codexTasks ?? []).filter(
    (task) =>
      matchesTarget(task, conversationId, cwd) &&
      overlapsWindow(taskStart(task), taskEnd(task), sinceMs, untilMs),
  );
  const matchedDshTasks = (dshTasks ?? []).filter(
    (task) =>
      matchesTarget(task, conversationId, cwd) &&
      overlapsWindow(taskStart(task), taskEnd(task), sinceMs, untilMs),
  );

  const matchedSwarms = allSwarms.filter(
    (item) =>
      matchesTarget(item.swarm, conversationId, cwd) &&
      overlapsWindow(
        item.swarm.createdAt,
        item.swarm.updatedAt ?? item.swarm.createdAt,
        sinceMs,
        untilMs,
      ),
  );

  const codexSessionIds = [];
  const dshSessionIds = [];
  const codexSeen = new Set();
  const dshSeen = new Set();
  const fallbackCodex = {};
  const fallbackDsh = {};

  for (const task of matchedCodexTasks) {
    addUnique(codexSessionIds, codexSeen, task.sessionId);
    const order = Number(task.updatedAt ?? task.finishedAt ?? task.startedAt ?? 0);
    const fallback = fallbackFromCodexTask(task);
    if (fallback) {
      mergeFallback(fallbackCodex, task.sessionId, fallback, order);
    }
  }

  for (const task of matchedDshTasks) {
    addUnique(dshSessionIds, dshSeen, task.sessionId);
    const order = Number(task.updatedAt ?? task.finishedAt ?? task.startedAt ?? 0);
    const fallback = fallbackFromDshTask(task);
    if (fallback) {
      mergeFallback(fallbackDsh, task.sessionId, fallback, order);
    }
  }

  let workerCount = 0;
  let wakeCount = 0;
  let wakeCountAvailable = 0;
  let landAppliedCount = 0;
  let failedWorkers = 0;

  for (const { swarm, engine } of matchedSwarms) {
    const effectiveEngine =
      swarm.engine === 'codex' || swarm.engine === 'dsh'
        ? swarm.engine
        : engine;
    const workers =
      swarm.workers && typeof swarm.workers === 'object'
        ? Object.values(swarm.workers)
        : [];

    for (const worker of workers) {
      if (!worker || typeof worker !== 'object' || !overlapsWindow(taskStart(worker), taskEnd(worker), sinceMs, untilMs)) continue;
      workerCount += 1;
      if (isAvailable(worker.wakeCount)) {
        wakeCount += worker.wakeCount;
        wakeCountAvailable += 1;
      }
      if (isLandApplied(worker)) landAppliedCount += 1;
      if (isFailedWorker(worker)) failedWorkers += 1;

      const order = Number(
        worker.finishedAt ?? worker.updatedAt ?? worker.startedAt ?? 0,
      );

      if (effectiveEngine === 'codex') {
        addUnique(codexSessionIds, codexSeen, worker.sessionId);
        const fallback = fallbackFromCodexWorker(worker);
        if (fallback) {
          mergeFallback(fallbackCodex, worker.sessionId, fallback, order);
        }
      } else {
        addUnique(dshSessionIds, dshSeen, worker.sessionId);
        const fallback = fallbackFromDshWorker(worker);
        if (fallback) {
          mergeFallback(fallbackDsh, worker.sessionId, fallback, order);
        }
      }
    }
  }

  const failedTasks = [...matchedCodexTasks, ...matchedDshTasks].filter(
    (task) => isFailedTask(task) || isBlockedTask(task),
  ).length;

  const singleCount = [...matchedCodexTasks, ...matchedDshTasks].filter(
    (task) => task?.id === 'single' || task?.id === undefined,
  ).length;

  // Only report a numeric wake count when every observed worker exposed one.
  // Missing wakeCount must not be coerced to 0.
  const resolvedWakeCount =
    workerCount === 0
      ? 0
      : wakeCountAvailable === workerCount
        ? wakeCount
        : UNAVAILABLE;

  // Strip the internal ordering marker before exposing fallback usage.
  const publicFallback = (target) => {
    const output = {};
    for (const [sessionId, entry] of Object.entries(target)) {
      const { order, ...rest } = entry;
      output[sessionId] = rest;
    }
    return output;
  };

  return {
    status: 'ok',
    dispatchRecords: [...matchedCodexTasks.map(task => ({ ...task, engine: 'codex' })), ...matchedDshTasks.map(task => ({ ...task, engine: 'dsh' })), ...matchedSwarms.flatMap(({swarm, engine}) => Object.values(swarm.workers ?? {}).map(worker => ({ ...worker, engine, swarmId: swarm.swarmId, startedAt: worker.startedAt ?? swarm.createdAt })))],
    codexSessionIds,
    dshSessionIds,
    fallbackUsage: {
      codex: publicFallback(fallbackCodex),
      dsh: publicFallback(fallbackDsh),
    },
    counts: {
      dispatchCount:
        matchedCodexTasks.length + matchedDshTasks.length + workerCount,
      singleCount,
      swarmCount: matchedSwarms.length,
      workerCount,
      wakeCount: resolvedWakeCount,
      landAppliedCount,
      failedOrBlockedCount: failedTasks + failedWorkers,
    },
  };
}

// Classification uses explicit evidence only; ambiguous subsequent dispatches stay unclassified.
export function classifyDispatches({ dispatcher, codexSessions = [], dshSessions = [], agyToolEvents } = {}) {
  const records = Array.isArray(dispatcher?.dispatchRecords) ? dispatcher.dispatchRecords : [];
  const calls = Array.isArray(agyToolEvents) ? agyToolEvents.filter(e => e.isDispatchCall) : [];
  if (dispatcher?.status !== 'ok' && !Array.isArray(agyToolEvents)) return { status: UNAVAILABLE, initial: UNAVAILABLE, coldRetry: UNAVAILABLE, rework: UNAVAILABLE, verificationReview: UNAVAILABLE, parallelOrStaged: UNAVAILABLE, unclassified: UNAVAILABLE, events: [] };
  const sessions = [...(Array.isArray(codexSessions) ? codexSessions : []), ...(Array.isArray(dshSessions) ? dshSessions : [])];
  // Prefer dispatcher records; stream calls are additional context, not duplicate dispatches.
  const source = records.length ? records : calls;
  const ordered = source.map((r, i) => ({ r, i, time: toTimestampMs(r.startedAt ?? r.createdAt ?? r.created_at ?? r.timestamp) })).sort((a,b) => (a.time ?? Infinity) - (b.time ?? Infinity) || a.i - b.i);
  const counts = { initial: 0, coldRetry: 0, rework: 0, verificationReview: 0, parallelOrStaged: 0, unclassified: 0 };
  let previous;
  const events = ordered.map(({r, time}, i) => {
    const session = sessions.find(s => s.sessionId && s.sessionId === r.sessionId);
    const context = JSON.stringify(r);
    let classification;
    if (i === 0) classification = 'initial';
    else if (/review|verif|审查|验收|复核/i.test(context)) classification = 'verificationReview';
    else if (/rework|修复|返工|follow.?up/i.test(context)) classification = 'rework';
    else if (/retry|重试/i.test(context) || ['sandbox_blocked','blocked'].includes(previous?.outcomeHint)) classification = 'coldRetry';
    else if (r.swarmId || /parallel|staged|并行/i.test(context)) classification = 'parallelOrStaged';
    else classification = 'unclassified';
    counts[classification]++;
    previous = session;
    return { classification, sessionId: r.sessionId ?? UNAVAILABLE, timestamp: time === null ? UNAVAILABLE : new Date(time).toISOString(), outcomeHint: session?.outcomeHint ?? 'unknown' };
  });
  return { status: 'ok', ...counts, events };
}
