/**
 * Token Monitor Schema v1.
 *
 * Pure Node.js ESM, no external dependencies.
 *
 * Honesty invariant: data that was not observed must be the string
 * 'unavailable', never a fabricated 0. Zero is only valid when it was
 * actually measured (for example "no sessions were requested").
 */

export const UNAVAILABLE = 'unavailable';
export const SCHEMA_VERSION = 1;

const TOKEN_FIELDS = [
  'uncachedInputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalInputTokens',
  'outputTokens',
  'reasoningTokens',
  'thinkingTokens',
  'totalTokens',
  'cacheHitRate',
  'observedInputTokens', 'observedInputIncludesCacheWrite', 'observedTotalTokens', 'observedCacheHitRate',
];

// Fields that can be meaningfully added across buckets. Derived fields
// (totalInputTokens, totalTokens, cacheHitRate) are recomputed instead.
const ADDITIVE_FIELDS = [
  'uncachedInputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'reasoningTokens',
  'thinkingTokens',
];

export function isAvailable(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function numberOrUnavailable(value) {
  return isAvailable(value) ? value : UNAVAILABLE;
}

function valueOrUnavailable(value) {
  return value === undefined || value === null ? UNAVAILABLE : value;
}

function stringOrUnavailable(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : UNAVAILABLE;
}

export function createEmptyTokens() {
  return {
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: UNAVAILABLE,
    thinkingTokens: UNAVAILABLE,
    totalTokens: 0,
    cacheHitRate: UNAVAILABLE,
    observedInputTokens: 0, observedInputIncludesCacheWrite: true, observedTotalTokens: 0, observedCacheHitRate: UNAVAILABLE,
  };
}

export function createUnavailableTokens() {
  const tokens = {};
  for (const field of TOKEN_FIELDS) tokens[field] = UNAVAILABLE;
  return tokens;
}

/**
 * Normalize a raw token bucket.
 *
 * totalInputTokens = uncachedInput + cacheRead + cacheWrite when all are available
 * totalTokens     = totalInputTokens + outputTokens
 * cacheHitRate    = cacheRead / totalInputTokens (6 dp) when > 0
 */
export function normalizeTokens(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};

  const uncachedInputTokens = numberOrUnavailable(source.uncachedInputTokens);
  const cacheReadTokens = numberOrUnavailable(source.cacheReadTokens);
  const cacheWriteTokens = numberOrUnavailable(source.cacheWriteTokens);
  const outputTokens = numberOrUnavailable(source.outputTokens);
  const reasoningTokens = numberOrUnavailable(source.reasoningTokens);
  const thinkingTokens = numberOrUnavailable(source.thinkingTokens);

  const totalInputTokens =
    isAvailable(uncachedInputTokens) && isAvailable(cacheReadTokens) && isAvailable(cacheWriteTokens)
      ? uncachedInputTokens + cacheReadTokens + cacheWriteTokens
      : UNAVAILABLE;

  const totalTokens =
    isAvailable(totalInputTokens) && isAvailable(outputTokens)
      ? totalInputTokens + outputTokens
      : UNAVAILABLE;

  const cacheHitRate =
    isAvailable(cacheReadTokens) &&
    isAvailable(totalInputTokens) &&
    totalInputTokens > 0
      ? Number((cacheReadTokens / totalInputTokens).toFixed(6))
      : UNAVAILABLE;

  const observedInputTokens = isAvailable(uncachedInputTokens) && isAvailable(cacheReadTokens)
    ? uncachedInputTokens + cacheReadTokens + (isAvailable(cacheWriteTokens) ? cacheWriteTokens : 0) : UNAVAILABLE;
  const observedInputIncludesCacheWrite = isAvailable(observedInputTokens) ? isAvailable(cacheWriteTokens) : UNAVAILABLE;
  const observedTotalTokens = isAvailable(observedInputTokens) && isAvailable(outputTokens) ? observedInputTokens + outputTokens : UNAVAILABLE;
  const observedCacheHitRate = isAvailable(observedInputTokens) && observedInputTokens > 0 ? Number((cacheReadTokens / observedInputTokens).toFixed(6)) : UNAVAILABLE;
  return {
    observedInputTokens, observedInputIncludesCacheWrite, observedTotalTokens, observedCacheHitRate,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalInputTokens,
    outputTokens,
    reasoningTokens,
    thinkingTokens,
    totalTokens,
    cacheHitRate,
  };
}

/**
 * Sum token buckets using strict availability rules.
 *
 * - empty input -> createEmptyTokens()
 * - all values numeric -> sum
 * - all values unavailable -> unavailable
 * - mixed -> unavailable for the strict field, with the numeric-only sum
 *   recorded in `partialTotals`
 *
 * Derived fields are recomputed with normalizeTokens().
 */
export function sumTokenBuckets(buckets = []) {
  if (!Array.isArray(buckets) || buckets.length === 0) return createEmptyTokens();

  const partialTotals = {};
  const summed = {};

  for (const field of ADDITIVE_FIELDS) {
    const values = [];
    let unavailableCount = 0;

    for (const bucket of buckets) {
      const value =
        bucket && typeof bucket === 'object' ? bucket[field] : undefined;
      if (isAvailable(value)) values.push(value);
      else unavailableCount += 1;
    }

    if (unavailableCount === 0) {
      summed[field] = values.reduce((acc, value) => acc + value, 0);
    } else if (values.length === 0) {
      summed[field] = UNAVAILABLE;
    } else {
      summed[field] = UNAVAILABLE;
      partialTotals[field] = values.reduce((acc, value) => acc + value, 0);
    }
  }

  const normalized = normalizeTokens(summed);
  const observed = buckets.map(b => {
    const value = normalizeTokens(b);
    if (isAvailable(b?.observedInputTokens) && typeof b?.observedInputIncludesCacheWrite === 'boolean') {
      value.observedInputTokens = b.observedInputTokens;
      value.observedInputIncludesCacheWrite = b.observedInputIncludesCacheWrite;
      value.observedTotalTokens = numberOrUnavailable(b.observedTotalTokens);
    }
    return value;
  });
  if (observed.every(b => isAvailable(b.observedInputTokens))) {
    normalized.observedInputTokens = observed.reduce((n, b) => n + b.observedInputTokens, 0);
    normalized.observedInputIncludesCacheWrite = observed.every(b => b.observedInputIncludesCacheWrite === true);
    normalized.observedTotalTokens = observed.every(b => isAvailable(b.observedTotalTokens)) ? observed.reduce((n, b) => n + b.observedTotalTokens, 0) : UNAVAILABLE;
    normalized.observedCacheHitRate = isAvailable(summed.cacheReadTokens) && normalized.observedInputTokens > 0 ? Number((summed.cacheReadTokens / normalized.observedInputTokens).toFixed(6)) : UNAVAILABLE;
  }
  if (Object.keys(partialTotals).length > 0) {
    normalized.partialTotals = partialTotals;
  }
  return normalized;
}

function normalizePreservingTotal(raw) {
  const normalized = normalizeTokens(raw);
  // Aggregates can include cache-write values from only some buckets. Their
  // observed fields contain information no longer recoverable from strict fields.
  if (raw && typeof raw === 'object') {
    for (const field of ['observedInputTokens', 'observedTotalTokens', 'observedCacheHitRate']) {
      if (isAvailable(raw[field]) || raw[field] === UNAVAILABLE) normalized[field] = raw[field];
    }
    if (typeof raw.observedInputIncludesCacheWrite === 'boolean' || raw.observedInputIncludesCacheWrite === UNAVAILABLE) {
      normalized.observedInputIncludesCacheWrite = raw.observedInputIncludesCacheWrite;
    }
  }
  // An explicitly observed total must survive re-normalization. AGY, for
  // example, adds CHECKPOINT tokens to totalTokens even when those tokens
  // cannot be attributed to the additive input/output buckets.
  if (raw && typeof raw === 'object' && isAvailable(raw.totalTokens)) {
    normalized.totalTokens = raw.totalTokens;
  }
  return normalized;
}

function tokenSource(value) {
  if (!value || typeof value !== 'object') return createUnavailableTokens();
  if (value.tokens && typeof value.tokens === 'object') {
    return normalizePreservingTotal(value.tokens);
  }
  if (value.usage && typeof value.usage === 'object') {
    return normalizePreservingTotal(value.usage);
  }
  return normalizePreservingTotal(value);
}

function workerTokenSource(worker) {
  if (!worker || typeof worker !== 'object') return createUnavailableTokens();
  if (worker.totals && typeof worker.totals === 'object') {
    return normalizePreservingTotal(worker.totals);
  }
  if (Array.isArray(worker.sessions)) {
    return sumTokenBuckets(
      worker.sessions.map((session) => session?.tokens).filter(Boolean),
    );
  }
  return tokenSource(worker);
}

function pickActivity(agy) {
  if (!agy || typeof agy !== 'object') return {};
  if (agy.activity && typeof agy.activity === 'object') return agy.activity;
  if (agy.agyActivity && typeof agy.agyActivity === 'object') return agy.agyActivity;
  return agy;
}

function durationBetween(startedAt, finishedAt) {
  const start = toTimestampMs(startedAt);
  const finish = toTimestampMs(finishedAt);
  if (start === null || finish === null || finish < start) return UNAVAILABLE;
  return Number(((finish - start) / 1000).toFixed(3));
}

function toTimestampMs(value) {
  if (isAvailable(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Build a Schema v1 task record from collector output.
 *
 * Any missing optional field becomes 'unavailable'. Counts that were
 * actually observed (including 0) are preserved.
 */
export function buildTaskRecord({
  meta = {},
  agy = {},
  workers = {},
  dispatcher = {},
  acceptance = {},
  timing = {},
} = {}) {
  const metaSource = meta && typeof meta === 'object' ? meta : {};
  const agySource = agy && typeof agy === 'object' ? agy : {};
  const workerSource = workers && typeof workers === 'object' ? workers : {};
  const dispatcherSource =
    dispatcher && typeof dispatcher === 'object' ? dispatcher : {};
  const acceptanceSource =
    acceptance && typeof acceptance === 'object' && !Array.isArray(acceptance)
      ? acceptance
      : {};
  const timingSource = timing && typeof timing === 'object' ? timing : {};

  const metaOut = {
    runId: stringOrUnavailable(metaSource.runId),
    taskId: stringOrUnavailable(metaSource.taskId),
    group: stringOrUnavailable(metaSource.group),
    scenario: stringOrUnavailable(metaSource.scenario),
    skillVersion: stringOrUnavailable(metaSource.skillVersion),
    model: stringOrUnavailable(metaSource.model),
    reasoningEffort: stringOrUnavailable(metaSource.reasoningEffort),
    cwd: stringOrUnavailable(metaSource.cwd),
    conversationId: stringOrUnavailable(metaSource.conversationId),
    gitBaseSha: stringOrUnavailable(metaSource.gitBaseSha),
    notes: stringOrUnavailable(metaSource.notes),
  };

  const quotaSource =
    agySource.agyQuota && typeof agySource.agyQuota === 'object'
      ? agySource.agyQuota
      : agySource.quota && typeof agySource.quota === 'object'
        ? agySource.quota
        : {};

  const agyQuota = {
    contamination: valueOrUnavailable(quotaSource.contamination),
    status: valueOrUnavailable(quotaSource.status),
    buckets:
      quotaSource.buckets &&
      typeof quotaSource.buckets === 'object' &&
      !Array.isArray(quotaSource.buckets)
        ? quotaSource.buckets
        : {},
  };

  const agyTokens = tokenSource(agySource);
  const codexTokens = workerTokenSource(workerSource.codex);
  const dshTokens = workerTokenSource(workerSource.dsh);

  const workersTotal = sumTokenBuckets([codexTokens, dshTokens]);
  const systemTotal = sumTokenBuckets([agyTokens, codexTokens, dshTokens]);

  const activity = pickActivity(agySource);
  const agyActivity = {
    source: valueOrUnavailable(activity.agySource ?? activity.source),
    models: Array.isArray(activity.models) ? activity.models : UNAVAILABLE,
    turns: valueOrUnavailable(activity.turns),
    toolCalls: valueOrUnavailable(activity.toolCalls),
    checkpointCount: valueOrUnavailable(activity.checkpointCount),
    checkpointTokens: valueOrUnavailable(activity.checkpointTokens),
  };

  const workerDetails = {
    codexSessions: Array.isArray(workerSource.codex?.sessions)
      ? workerSource.codex.sessions
      : UNAVAILABLE,
    dshSessions: Array.isArray(workerSource.dsh?.sessions)
      ? workerSource.dsh.sessions
      : UNAVAILABLE,
    codexRateLimits: valueOrUnavailable(
      workerSource.codexRateLimits ?? workerSource.codex?.rateLimits,
    ),
    dshEstimatedCostCny: valueOrUnavailable(
      workerSource.dsh?.estimatedCostCny,
    ),
  };

  const countSource =
    dispatcherSource.counts && typeof dispatcherSource.counts === 'object'
      ? dispatcherSource.counts
      : dispatcherSource;

  const dispatcherOut = {
    breakdown: valueOrUnavailable(dispatcherSource.breakdown),
    status: valueOrUnavailable(
      dispatcherSource.status ?? countSource.status,
    ),
    dispatchCount: valueOrUnavailable(countSource.dispatchCount),
    singleCount: valueOrUnavailable(countSource.singleCount),
    swarmCount: valueOrUnavailable(countSource.swarmCount),
    workerCount: valueOrUnavailable(countSource.workerCount),
    wakeCount: valueOrUnavailable(countSource.wakeCount),
    landAppliedCount: valueOrUnavailable(countSource.landAppliedCount),
    failedOrBlockedCount: valueOrUnavailable(
      countSource.failedOrBlockedCount,
    ),
  };

  const acceptanceValue =
    typeof acceptance === 'boolean'
      ? acceptance
      : valueOrUnavailable(
          acceptanceSource.acceptance ?? acceptanceSource.result,
        );
  const acceptanceLabel = typeof acceptanceValue === 'string' ? acceptanceValue.toUpperCase() : acceptanceValue;
  const inferredRunStatus = acceptanceLabel === 'ABORTED_QUOTA'
    ? 'aborted_quota'
    : acceptanceLabel === 'ABORTED_ERROR'
      ? 'aborted_error'
      : acceptanceLabel === 'PASS' || acceptanceLabel === 'FAIL' || typeof acceptanceValue === 'boolean'
        ? 'completed'
        : UNAVAILABLE;
  const quality = {
    acceptance: acceptanceValue,
    runStatus: stringOrUnavailable(acceptanceSource.runStatus) === UNAVAILABLE ? inferredRunStatus : acceptanceSource.runStatus,
    abortReason: stringOrUnavailable(acceptanceSource.abortReason),
    firstPass: valueOrUnavailable(acceptanceSource.firstPass),
    reworkCount: valueOrUnavailable(acceptanceSource.reworkCount),
    checksExecuted: valueOrUnavailable(acceptanceSource.checksExecuted),
    checksPassed: valueOrUnavailable(acceptanceSource.checksPassed),
    checksFailed: valueOrUnavailable(acceptanceSource.checksFailed),
    checksNotRun: valueOrUnavailable(acceptanceSource.checksNotRun),
  };

  const startedAt = valueOrUnavailable(timingSource.startedAt);
  const finishedAt = valueOrUnavailable(timingSource.finishedAt);
  let durationSec = valueOrUnavailable(timingSource.durationSec);
  if (durationSec === UNAVAILABLE) {
    durationSec = durationBetween(startedAt, finishedAt);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    recordedAt: new Date().toISOString(),
    meta: metaOut,
    agyQuota,
    tokens: {
      agy: agyTokens,
      codex: codexTokens,
      dsh: dshTokens,
      workersTotal,
      systemTotal,
    },
    agyActivity,
    workerDetails,
    dispatcher: dispatcherOut,
    quality,
    timing: {
      startedAt,
      finishedAt,
      durationSec,
    },
  };
}
