import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
// Dependency-free receipt and snapshot contract shared by both dispatchers.
const receiptFields = [
  'status: PASS | PARTIAL | BLOCKED',
  'changed_files: []',
  'scope_compliance: PASS | FAIL | N/A',
  'checks_passed: []',
  'checks_failed: []',
  'checks_not_run: []',
  'blockers: []'
];

const receiptRules = [
  'When reporting a receipt, PASS requires evidence for all required criteria. Use PARTIAL for incomplete or unverified requirements and BLOCKED for a missing prerequisite. Explain blockers.',
  'In checks_not_run, prefix required omissions with "required:" and optional ones with "optional:".',
  'Review findings alone do not fail execution. Optionally report review_verdict: SHIP | SHIP_WITH_NOTES | HOLD and remaining_risks: [] while recording actual check failures in checks_failed.'
];

export const SWARM_RECEIPT_PROMPT_LINES = [
  ...receiptRules,
  'For routine implementation, keep evidence in the receipt. For analysis, review or research, give the requested findings and source pointers first.',
  'End with one fenced YAML receipt (up to 15 lines).',
  ...receiptFields
];
export const SINGLE_RECEIPT_PROMPT_LINES = [
  'Follow the requested output format. For ordinary questions, answer directly without a receipt.',
  'Only if a structured receipt is requested without another schema, apply the following rules and use the fenced YAML format below.',
  ...receiptRules,
  ...receiptFields
];

const reviewVerdicts = ['HOLD', 'SHIP_WITH_NOTES', 'SHIP'];
const requiredCheckSkipped = receipt => receipt?.checksNotRun?.some(item => /^required\s*:/i.test(String(item).trim()));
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
      if (!Object.hasOwn(fields, key) && key !== 'status' && key !== 'scope_compliance' && key !== 'review_verdict') continue;
      if (seen.has(key)) result.errors.push(`duplicate_key:${key}`);
      seen.add(key);
      const value = scalar(m[2]);
      if (key === 'status') {
        const normalized = value.toUpperCase();
        if (!['PASS', 'PARTIAL', 'BLOCKED'].includes(normalized)) result.errors.push('invalid_status');
        if (normalized === 'BLOCKED') result.reportedBlocked = true;
        result.status = normalized;
      } else if (key === 'review_verdict') {
        const normalized = value.toUpperCase();
        if (reviewVerdicts.includes(normalized)) result.reviewVerdict = normalized;
        else result.errors.push('invalid_review_verdict');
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
  // Keep untagged historical receipts compatible. Explicit omissions cannot pass.
  if (result.status === 'PASS' && requiredCheckSkipped(result)) {
    result.reportedStatus = result.status;
    result.status = 'PARTIAL';
  }
  return result;
}
export function classifyWorkerOutput(stdout) {
  const receipt = parseWorkerReceipt(redactCredentials(stdout));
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
  if (requiredCheckSkipped(receipt)) reasons.push('required_check_not_run');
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


// Best-effort credential redaction. Never consume structural punctuation or whitespace.
export function redactCredentials(value, extraSecrets = []) {
  let text = String(value ?? '');
  const secrets = [...extraSecrets.map(value => String(value ?? '').trim()).filter(value => value.length >= 4).map(value => ({ value, minTokenLength: 4 })),
    ...Object.entries(process.env)
      .filter(([key]) => /(?:API_?KEY|TOKEN|SECRET|PASSWORD|AUTHORIZATION)$/i.test(key))
      .map(([, value]) => value.trim()).filter(value => value.length >= 8).map(value => ({ value, minTokenLength: 6 }))];
  const redactBody = text => {
    for (const { value: secret, minTokenLength } of secrets.sort((a, b) => b.value.length - a.value.length)) {
      // Unusual secrets containing syntax are redacted token-by-token to preserve YAML.
      for (const token of String(secret).match(/[A-Za-z0-9_./+=@%-]+/g) || []) {
        if (token.length < minTokenLength || /^(?:PASS|PARTIAL|BLOCKED|FAIL|N\/A|true|false|null)$/i.test(token)) continue;
        const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        text = text.replace(new RegExp(escaped + '(?![ \t]*:)', 'g'), 'REDACTED');
      }
    }
    return text.replace(/\b(?:oc_sk_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9-]+)(?![A-Za-z0-9_-])/g, 'REDACTED')
      .replace(/\b(Bearer[ \t]+)[A-Za-z0-9._~+\/-]+=*/gi, '$1REDACTED');
  };
  return text.split(/(\r?\n)/).map(line => {
    const key = line.match(/^(\s*[a-z_][\w-]*\s*:)(.*)$/i);
    return key ? key[1] + redactBody(key[2]) : redactBody(line);
  }).join('');
}
const cleanLine = value => redactCredentials(String(value ?? '').replace(/[\p{Cc}\u2028\u2029]+/gu, ' '));
const compactLine = (value, limit = 240) => cleanLine(value).slice(0, limit);
export function outputReference(result) {
  return result.outputPath ? `Output: ${result.outputPath}` : `Output-Error: ${compactLine(result.outputError || 'output unavailable')}`;
}
export function persistWorkerOutput(dir, worker, result) {
  worker.executionId ||= randomUUID().replaceAll('-', '').slice(0, 12);
  result.stdout = redactCredentials(result.stdout);
  result.stderrTail = redactCredentials(result.stderrTail);
  result.outputPath = '';
  delete result.outputError;
  try {
    const outputs = resolve(dir, 'outputs');
    mkdirSync(outputs, { recursive: true });
    const path = resolve(outputs, `${worker.name}-${worker.executionId}-a${worker.runAttempt}.md`);
    writeFileSync(path, result.stdout, { encoding: 'utf8', flag: 'wx' });
    result.outputPath = path;
  } catch (error) { result.outputError = compactLine(error.message); }
  worker.outputPath = result.outputPath;
  worker.outputError = undefined;
  if (result.outputError) worker.outputError = result.outputError;
  worker.updatedAt = Date.now();
}
function formatReceiptList(label, items) {
  const limit = 200;
  let content = cleanLine(items[0]);
  let shown = 1;
  if (content.length > limit) {
    content = content.slice(0, limit - 1) + '…';
  } else {
    for (; shown < items.length; shown++) {
      const next = '; ' + cleanLine(items[shown]);
      if (content.length + next.length > limit) break;
      content += next;
    }
  }
  const more = shown < items.length ? ` (+${items.length - shown} more)` : '';
  return `${label}: ${items.length} | ${content}${more}`;
}
export function compactReview(receipt) {
  const lines = [];
  if (receipt?.reviewVerdict) lines.push(`verdict: ${compactLine(receipt.reviewVerdict, 32)}`);
  if (receipt?.remainingRisks?.length) lines.push(formatReceiptList('remaining_risks', receipt.remainingRisks));
  return lines;
}
export function compactWorkerResult(worker, result, diffSummary = '') {
  const receipt = result.receipt || worker?.receipt;
  const title = `status: ${result.blocked ? `BLOCKED(${result.exitCode})` : result.exitCode ? `FAIL(${result.exitCode})` : receipt?.status || 'MISSING'} | scope: ${receipt?.scopeCompliance || 'N/A'} | gate: ${formatGateTag(worker)}`;
  const lines = [compactLine(title, 120), outputReference(result)];
  lines.push(`receipt: ${compactLine(result.receiptOutcome || 'missing', 40)} | state: ${compactLine(worker?.state || 'failed', 30)}`);
  lines.push(...compactReview(receipt));
  if (receipt?.blockers?.length) lines.push(`blockers: ${compactLine(receipt.blockers.join('; '), 200)}`);
  if (receipt?.checksFailed?.length) lines.push(`checks_failed: ${compactLine(receipt.checksFailed.join('; '), 200)}`);
  const skipped = receipt?.checksNotRun;
  if (skipped?.length) lines.push(formatReceiptList('checks_not_run', skipped));
  if (diffSummary) lines.push(`diffstat: ${compactLine(diffSummary, 200)}`);
  if (result.exitCode && result.stderrTail) lines.push(`stderr: ${compactLine(result.stderrTail, 200)}`);
  return lines.join('\n');
}
export function renderSwarmBatch(inline, results, ctx, prefix = '', diagnosticChars = 0) {
  const text = redactCredentials(inline);
  // Reserve console.log's final newline as part of the hard cap.
  if (text.length < 8000) return text;
  const index = results.map(r => `### @${compactLine(r.name, 100)}\n${compactWorkerResult(ctx.data.workers[r.name], r, r.diffStatSummary ?? String(r.diffStat || '').trim().split('\n').at(-1))}`).join('\n\n');
  // Bound each header line separately so a long Board path cannot hide Cleanup.
  const header = redactCredentials(prefix).split('\n').slice(0, 4).map(line => line.length > 512 ? line.slice(0, 511) + '…' : line).join('\n');
  const withHeader = body => (header ? `${header}\n${body}` : body);
  const compact = withHeader(index);
  const receipts = results.map(r => r.receipt || ctx.data.workers[r.name]?.receipt);
  // Dispatchers reattach timeout diagnostics after compaction. Keep late verdicts visible.
  const reserved = receipts.some(r => r?.reviewVerdict || r?.remainingRisks?.length) ? diagnosticChars : 0;
  if (compact.length + reserved < 8000) return compact;
  const waiting = results.filter(r => !r.blocked && r.exitCode === 0).length;
  const blocked = results.filter(r => r.blocked).length;
  const failed = results.length - waiting - blocked;
  const eligible = results.filter(r => formatGateTag(ctx.data.workers[r.name]) === 'eligible').length;
  const skipped = receipts.reduce((count, r) => count + (r?.checksNotRun?.length || 0), 0);
  let summary = `Workers: ${results.length} | waiting: ${waiting} | blocked: ${blocked} | failed: ${failed} | eligible: ${eligible}`;
  if (skipped) summary += ` | checks_not_run: ${skipped}`;
  // Even if the index cannot be written, show HOLD first and preview its risks.
  for (const verdict of reviewVerdicts) {
    const count = receipts.filter(r => r?.reviewVerdict === verdict).length;
    if (count) summary += ` | verdict: ${verdict} (${count})`;
  }
  const risks = receipts.filter(r => r?.remainingRisks?.length)
    .sort((a, b) => Number(b.reviewVerdict === 'HOLD') - Number(a.reviewVerdict === 'HOLD'))
    .flatMap(r => r.remainingRisks);
  if (risks.length) summary += '\n' + formatReceiptList('remaining_risks', risks);
  try {
    const dir = resolve(ctx.dir, 'outputs');
    mkdirSync(dir, { recursive: true });
    const path = resolve(dir, `batch-${randomUUID()}.md`);
    writeFileSync(path, index, { encoding: 'utf8', flag: 'wx' });
    return withHeader(`${summary}\nBatch-Index: ${path}`).slice(0, 7999);
  } catch (error) { return withHeader(`${summary}\nBatch-Index-Error: ${compactLine(error.message)}`).slice(0, 7999); }
}
