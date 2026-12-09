// Dependency-free receipt and snapshot contract shared by both dispatchers.
export const SWARM_RECEIPT_PROMPT_LINES = ['完成后请附结构化回执（YAML 键值，控制在 15 行内，不要执行 git commit）：', 'status: PASS | PARTIAL | BLOCKED', 'changed_files: []', 'scope_compliance: PASS | FAIL | N/A', 'checks_passed: []', 'checks_failed: []', 'checks_not_run: []', 'blockers: []'];
const fields = { changed_files: 'changedFiles', checks_executed: 'checksExecuted', checks_passed: 'checksPassed', checks_failed: 'checksFailed', checks_not_run: 'checksNotRun', remaining_risks: 'remainingRisks', blockers: 'blockers' };
const scalar = s => s.trim().replace(/^(['"])(.*)\1$/, '$2');
function list(value) {
  const v = value.trim();
  if (!v || v === '[]') return [];
  if (v.startsWith('[') && v.endsWith(']')) return (v.slice(1, -1).match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^,])+/g) || []).map(scalar).filter(Boolean);
  return [scalar(v)];
}
export function parseWorkerReceipt(stdout) {
  const text = String(stdout || '');
  let block;
  const fence = /^\s*(`{3,}|~{3,})([^\r\n]*)\r?\n([\s\S]*?)^\s*\1\s*$/gm;
  for (const m of text.matchAll(fence)) if (/^(yaml|yml)?$/i.test(m[2].trim()) && /^\s*status\s*:/im.test(m[3])) block = m[3];
  if (block === undefined) {
    const starts = [...text.matchAll(/^\s*status\s*:/gim)];
    if (starts.length) {
      const lines = text.slice(starts.at(-1).index).split(/\r?\n/);
      const end = lines.findIndex(line => /^\s*(#|`{3,}|~{3,})/.test(line));
      block = lines.slice(0, end < 0 ? lines.length : end).join('\n');
    }
  }
  const present = block !== undefined;
  const result = { present, reportedBlocked: false, valid: false, status: 'MISSING', scopeCompliance: null, ...Object.fromEntries(Object.values(fields).map(k => [k, []])), nestedSandbox: !present && /sandbox-exec:\s*sandbox_apply:\s*Operation not permitted/i.test(text), errors: [] };
  if (!present) return result;
  const seen = new Set();
  let active = null;
  for (const line of block.split(/\r?\n/)) {
    const m = line.match(/^\s*([a-z_]+)\s*:\s*(.*?)\s*$/i);
    if (m) {
      const key = m[1].toLowerCase(); active = null;
      if (!Object.hasOwn(fields, key) && key !== 'status' && key !== 'scope_compliance') continue;
      if (seen.has(key)) result.errors.push(`duplicate_key:${key}`);
      seen.add(key);
      const value = scalar(m[2]);
      if (key === 'status') {
        const normalized = value.toUpperCase();
        if (!['PASS', 'PARTIAL', 'BLOCKED'].includes(normalized)) result.errors.push('invalid_status');
        if (normalized === 'BLOCKED') result.reportedBlocked = true;
        result.status = normalized;
      } else if (key === 'scope_compliance') {
        const normalized = value.toUpperCase();
        if (!['PASS', 'FAIL', 'N/A'].includes(normalized)) result.errors.push('invalid_scope_compliance');
        result.scopeCompliance = ['PASS', 'FAIL', 'N/A'].includes(normalized) ? normalized : null;
      } else { active = fields[key]; result[active] = list(m[2]); }
    } else if (active && /^\s*-\s+/.test(line)) {
      const value = scalar(line.replace(/^\s*-\s+/, ''));
      if (value) result[active].push(value);
    } else if (line.trim()) active = null;
  }
  if (result.errors.includes('invalid_status')) result.reportedBlocked = false;
  result.valid = result.errors.length === 0 && seen.has('status');
  if (!result.valid) result.status = 'INVALID';
  return result;
}
export function classifyWorkerOutput(stdout) {
  const receipt = parseWorkerReceipt(stdout);
  const blockedReason = (receipt.status === 'BLOCKED' || receipt.reportedBlocked) ? 'worker_reported_blocked' : receipt.nestedSandbox ? 'nested_sandbox' : undefined;
  const outcome = blockedReason ? 'blocked' : !receipt.present ? 'missing' : !receipt.valid ? 'invalid' : receipt.status === 'PARTIAL' ? 'partial' : receipt.scopeCompliance === 'FAIL' ? 'scope_fail' : receipt.checksFailed.length ? 'checks_failed' : receipt.blockers.length ? 'blockers_present' : 'pass';
  return { receipt, blocked: Boolean(blockedReason), blockedReason, outcome };
}
export function captureSnapshotMeta(snapshot, attempt = 0) {
  return { attempt: Number(attempt || 0), baseSha: snapshot.baseSha, sourceHead: snapshot.sourceHead, patchSha256: snapshot.patchSha256, isEmpty: Boolean(snapshot.isEmpty), commitsAhead: Number(snapshot.commitsAhead || 0), touchedPaths: Array.isArray(snapshot.touchedPaths) ? [...snapshot.touchedPaths] : [], at: Date.now() };
}
export function snapshotsMatch(a, b) { return Boolean(a && b && a.baseSha === b.baseSha && a.sourceHead === b.sourceHead && a.patchSha256 === b.patchSha256); }
export function evaluateWorkerCompletion({ state, workspace, receipt, completionSnapshot, runAttempt }) {
  const reasons = [];
  if (state !== 'waiting') reasons.push(state === 'working' ? 'worker_running' : 'worker_not_waiting');
  if (!receipt?.present) reasons.push('receipt_missing');
  else if (!receipt.valid) reasons.push('receipt_invalid');
  else if (receipt.status !== 'PASS') reasons.push('receipt_not_pass');
  if (workspace === 'share' && receipt?.scopeCompliance == null) reasons.push('scope_compliance_missing');
  if (workspace === 'share' && receipt?.scopeCompliance === 'FAIL') reasons.push('scope_compliance_failed');
  if (receipt?.checksFailed?.length) reasons.push('checks_failed');
  if (receipt?.blockers?.length) reasons.push('blockers_present');
  if (workspace === 'share') {
    if (Number(runAttempt || 0) > 0 && !completionSnapshot) reasons.push('completion_snapshot_missing');
    else if (completionSnapshot && completionSnapshot.attempt !== Number(runAttempt || 0)) reasons.push('completion_attempt_mismatch');
  }
  return { eligible: reasons.length === 0, reasons };
}
export function evaluateLandingGate(worker, liveSnapshot, { expectedPatchSha256 = '', allowUnverified = false } = {}) {
  const hardReasons = [];
  if (!worker || worker.state === 'killed') hardReasons.push('worker_not_active');
  if (worker?.state === 'working') hardReasons.push('worker_running');
  if (expectedPatchSha256 && liveSnapshot?.patchSha256 !== expectedPatchSha256) hardReasons.push('expected_patch_sha256_mismatch');
  const hardBlocked = hardReasons.length > 0;
  const softReasons = [];
  if (worker) {
    softReasons.push(...evaluateWorkerCompletion(worker).reasons);
    if (Number(worker.runAttempt || 0) > 0 && !worker.completionSnapshot) softReasons.push('completion_snapshot_missing');
    if (worker.completionSnapshot && !snapshotsMatch(worker.completionSnapshot, liveSnapshot)) softReasons.push('worktree_drifted_since_completion');
    if (worker.previewSnapshot && (worker.previewSnapshot.attempt === Number(worker.runAttempt || 0) || !Number(worker.runAttempt || 0)) && !snapshotsMatch(worker.previewSnapshot, liveSnapshot)) softReasons.push('worktree_drifted_since_preview');
  }
  const uniqueSoft = [...new Set(softReasons)];
  const unique = [...new Set([...hardReasons, ...(allowUnverified ? [] : uniqueSoft)])];
  return { ok: !unique.length, hardBlocked, reasons: unique, unverifiedOverride: Boolean(allowUnverified && !hardBlocked && uniqueSoft.length > 0), message: unique.length ? `Gate: BLOCKED (${unique.join(', ')})` : 'Gate: ELIGIBLE' };
}
export function formatGateTag(worker, liveSnapshot = null) {
  if (liveSnapshot || worker?.state === 'killed' || worker?.state === 'working') {
    const gate = evaluateLandingGate(worker, liveSnapshot);
    return gate.ok ? 'eligible' : `blocked(${gate.reasons.join(', ')})`;
  }
  if (typeof worker?.landEligible === 'boolean') {
    const stored = [...new Set(worker.landBlockReasons || [])];
    return worker.landEligible && !stored.length ? 'eligible' : `blocked(${stored.join(', ') || 'ineligible'})`;
  }
  const gate = evaluateWorkerCompletion(worker || {});
  const reasons = [...new Set([...gate.reasons, ...(worker?.landBlockReasons || [])])];
  return gate.eligible && !reasons.length ? 'eligible' : `blocked(${reasons.join(', ')})`;
}
