import { createHash } from 'node:crypto';

const text = value => typeof value === 'string' && value.trim().length > 0;
const canonical = value => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
};
const hash = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const fields = ['id', 'required', 'kind', 'checkerId', 'checkerVersion', 'passCriteria', 'verifier', 'inputs', 'runner'];
export function computeContractDigest(contract) {
  const checks = Array.isArray(contract?.checks) ? contract.checks.map(check => Object.fromEntries(fields.map(field => [field, check?.[field] ?? null]))) : [];
  checks.sort((a, b) => (canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0));
  return hash({ version: contract?.version ?? null, goalId: contract?.goalId ?? null, inputs: contract?.inputs ?? null, checks });
}
export function validateContract(contract) {
  const errors = [];
  if (contract?.version !== 1) errors.push('version must be 1');
  if (!text(contract?.goalId)) errors.push('goalId must be a nonempty string');
  const validInputs = inputs => Array.isArray(inputs) && inputs.every(input => text(input) || input && typeof input === 'object' && !Array.isArray(input) && text(input.role) && text(input.path));
  if (contract?.inputs !== undefined && !validInputs(contract.inputs)) errors.push('inputs must be an array of paths or role/path objects');
  const checks = Array.isArray(contract?.checks) ? contract.checks : [];
  if (!checks.length) errors.push('checks must be a nonempty array');
  const seen = new Set();
  for (const check of checks) {
    if (!text(check?.id)) errors.push('check id must be a nonempty string');
    else if (seen.has(check.id)) errors.push(`duplicate check id: ${check.id}`);
    else seen.add(check.id);
    if (check?.inputs !== undefined && !validInputs(check.inputs)) errors.push(`invalid inputs: ${check?.id ?? ''}`);
    if (check?.runner !== undefined) {
      const r = check.runner;
      if (!r || typeof r !== 'object' || Array.isArray(r) || r.type !== 'node_script' || !text(r.entry) || r.entrySha256 !== undefined && typeof r.entrySha256 !== 'string' || r.args !== undefined && (!Array.isArray(r.args) || !r.args.every(a => typeof a === 'string')) || r.expectExitCode !== undefined && !Number.isInteger(r.expectExitCode) || r.expectStderrMatch !== undefined && typeof r.expectStderrMatch !== 'string') errors.push(`invalid runner: ${check?.id ?? ''}`);
    }
    if (typeof check?.runner?.expectStderrMatch === 'string') { try { new RegExp(check.runner.expectStderrMatch); } catch { errors.push(`invalid stderr pattern: ${check?.id ?? ''}`); } }
    if (typeof check?.required !== 'boolean') errors.push(`required must be boolean: ${check?.id ?? ''}`);
    if (!['local', 'manual'].includes(check?.kind)) errors.push(`invalid kind: ${check?.id ?? ''}`);
  }
  const requiredChecks = checks.filter(c => c?.required === true);
  const optionalChecks = checks.filter(c => c?.required === false);
  if (!requiredChecks.length) errors.push('at least one required check is needed');
  return { valid: errors.length === 0, errors, requiredChecks, optionalChecks, contractDigest: computeContractDigest(contract) };
}
const sorted = list => [...list].sort((a, b) => (canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0));
const gap = (check, reason, owner, message) => ({ checkId: check?.id ?? null, kind: check?.kind ?? null, reason, owner, message });
function subjectInfo(subject) {
  const mode = subject?.mode ?? 'inherit';
  const digest = text(subject?.digest) ? subject.digest : mode === 'share' && text(subject?.baseSha) && text(subject?.patchSha256) ? hash({ baseSha: subject.baseSha, patchSha256: subject.patchSha256 }) : null;
  return { mode, digest, confirmed: ['inherit', 'share'].includes(mode) && !!digest && subject?.confirmed !== false && !(mode === 'inherit' && subject?.headOnly === true) };
}
function checkerDisabled(check, registry) {
  if (Array.isArray(registry)) return registry.some(item => item && typeof item === 'object' && item.available === false && (text(item.checkId) ? item.checkId === check.id : text(check.checkerId) && item.checkerId === check.checkerId));
  if (!registry || typeof registry !== 'object') return false;
  return [check.id, check.checkerId].filter(key => Object.hasOwn(registry, key)).map(key => registry[key]).some(item => item && typeof item === 'object' && item.available === false);
}
function checkerAllowed(check, record, registry) {
  if (record.source !== 'checker' || checkerDisabled(check, registry)) return false;
  if (text(check.checkerId) && check.checkerId !== record.checkerId) return false;
  if (text(check.checkerVersion) && check.checkerVersion !== record.checkerVersion) return false;
  if (registry == null) return true;
  if (Array.isArray(registry)) return registry.some(item => typeof item === 'string' ? item === record.checkerId : item && item.available !== false && (!text(item.checkId) || item.checkId === check.id) && item.checkerId === record.checkerId && (item.checkerVersion == null || item.checkerVersion === record.checkerVersion));
  if (typeof registry === 'object') {
    const item = Object.hasOwn(registry, record.checkerId) ? registry[record.checkerId] : undefined;
    return item === true || typeof item === 'string' && item === record.checkerVersion || item && typeof item === 'object' && item.available !== false && (item.checkerVersion == null || item.checkerVersion === record.checkerVersion);
  }
  return false;
}
function humanAllowed(check, record, registry) {
  if (record.source !== 'human' || !text(record.verifier)) return false;
  if (text(check.verifier) && check.verifier !== record.verifier) return false;
  if (registry == null) return text(check.verifier);
  if (Array.isArray(registry)) return registry.includes(record.verifier);
  return typeof registry === 'object' && Object.hasOwn(registry, record.verifier) && registry[record.verifier] === true;
}
function hasSupersedesCycle(records, active) {
  const refs = e => Array.isArray(e.supersedes) ? e.supersedes : text(e.supersedes) ? [e.supersedes] : [];
  const byId = new Map();
  for (const record of records) if (text(record.id)) byId.set(record.id, [...(byId.get(record.id) || []), ...refs(record)]);
  const supersededByActive = new Set();
  const pending = active.flatMap(refs);
  while (pending.length) {
    const id = pending.pop();
    if (supersededByActive.has(id)) continue;
    supersededByActive.add(id);
    pending.push(...(byId.get(id) || []));
  }
  const nodes = records.filter(e => text(e.id) && !supersededByActive.has(e.id));
  const edges = new Map();
  for (const record of nodes) {
    const refs = Array.isArray(record.supersedes) ? record.supersedes : text(record.supersedes) ? [record.supersedes] : [];
    edges.set(record.id, [...(edges.get(record.id) || []), ...refs]);
  }
  const visited = new Set(), visiting = new Set();
  function visit(id) {
    if (visiting.has(id)) return true;
    if (visited.has(id) || !edges.has(id)) return false;
    visiting.add(id);
    if (edges.get(id).some(visit)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  }
  return [...edges.keys()].some(visit);
}
export function evaluateGoal({ contract, evidence = [], subject = null, conflicts = [], trustedCheckers = null, authorizedHumans = null } = {}) {
  const info = subjectInfo(subject);
  const result = { state: 'UNASSESSED', goalId: contract?.goalId ?? null, contractDigest: null, subjectDigest: info.digest, requiredTotal: 0, verifiedCount: 0, gaps: [], warnings: [], nextActions: [] };
  if (contract == null) {
    result.nextActions = ['Preserve legacy output; do not infer that the goal passed.'];
    return result;
  }
  const validation = validateContract(contract);
  result.contractDigest = validation.contractDigest;
  result.requiredTotal = validation.requiredChecks.length;
  if (!validation.valid || Array.isArray(conflicts) && conflicts.length) {
    result.state = 'BLOCKED';
    result.gaps = [gap(null, !validation.valid ? 'invalid_contract' : 'conflict', 'coordinator', !validation.valid ? validation.errors.join('; ') : 'Resolve explicit conflicts.')];
    result.nextActions = ['Coordinator: resolve the contract or conflicts.'];
    return result;
  }
  const allEvidence = Array.isArray(evidence) ? sorted(evidence.filter(e => e && typeof e === 'object')) : [];
  const outcomes = [];
  for (const check of sorted(contract.checks)) {
    const relevant = allEvidence.filter(e => e.checkId === check.id);
    const current = relevant.filter(e => info.confirmed && e.goalId === contract.goalId && e.contractDigest === validation.contractDigest && e.subjectDigest === info.digest && !(e.subjectMode === 'share' && (info.mode === 'inherit' || subject?.integrated === true)));
    const trusted = current.filter(e => ['pass', 'fail', 'unavailable'].includes(e.status) && (check.kind === 'local' ? checkerAllowed(check, e, trustedCheckers) : humanAllowed(check, e, authorizedHumans)));
    const superseded = new Set(trusted.flatMap(e => Array.isArray(e.supersedes) ? e.supersedes : text(e.supersedes) ? [e.supersedes] : []));
    const active = trusted.filter(e => !text(e.id) || !superseded.has(e.id));
    const cycle = hasSupersedesCycle(trusted, active);
    const unavailable = active.some(e => e.status === 'unavailable');
    const pass = active.some(e => e.status === 'pass');
    const fail = active.some(e => e.status === 'fail');
    const conflict = cycle || new Set(active.map(e => e.status)).size > 1;
    let reason = 'missing_evidence';
    const credible = e => e.goalId === contract.goalId && ['pass', 'fail', 'unavailable'].includes(e.status) && (check.kind === 'local'
      ? e.source === 'checker' && (!text(check.checkerId) || e.checkerId === check.checkerId) && checkerAllowed({ ...check, checkerVersion: undefined }, { ...e, checkerVersion: check.checkerVersion ?? e.checkerVersion }, trustedCheckers)
      : humanAllowed(check, e, authorizedHumans));
    const stale = relevant.some(e => credible(e) && (!current.includes(e) || check.kind === 'local' && text(check.checkerVersion) && e.checkerVersion !== check.checkerVersion));
    if (check.kind === 'local' && (unavailable || checkerDisabled(check, trustedCheckers) || trustedCheckers != null && (Array.isArray(trustedCheckers) ? trustedCheckers.length === 0 : typeof trustedCheckers === 'object' && Object.keys(trustedCheckers).length === 0))) reason = 'checker_unavailable';
    else if (!info.confirmed || stale) reason = 'stale_evidence';
    else if (current.some(e => ['worker_receipt', 'board', 'model'].includes(e.source))) reason = 'self_reported_only';
    else if (current.length) reason = 'untrusted_source';
    outcomes.push({ check, pass, fail, reason, active, cycle, conflict });
    if (check.required && pass && !conflict) result.verifiedCount++;
  }
  const required = outcomes.filter(o => o.check.required);
  for (const o of outcomes.filter(o => !o.check.required && (!o.pass || o.conflict))) result.warnings.push(gap(o.check, o.conflict ? 'evidence_conflict' : o.fail ? 'check_failed' : o.reason, 'coordinator', `Optional check ${o.check.id} is not verified.`));
  const conflicting = required.filter(o => o.conflict);
  if (conflicting.length) {
    result.state = 'BLOCKED';
    result.gaps = conflicting.map(o => gap(o.check, 'evidence_conflict', 'coordinator', `Resolve conflicting evidence for ${o.check.id}.`));
    result.nextActions = ['Coordinator: resolve conflicting evidence.'];
  } else if (required.some(o => o.fail)) {
    result.state = 'FAILED';
    result.gaps = required.filter(o => o.fail).map(o => gap(o.check, 'check_failed', 'worker', `Fix and recheck ${o.check.id}.`));
    result.nextActions = ['Worker: fix failed checks and recheck the affected scope.'];
  } else if (required.some(o => !o.pass && (o.check.kind === 'local' || o.reason === 'stale_evidence'))) {
    result.state = 'PARTIAL';
    result.gaps = required.filter(o => !o.pass && (o.check.kind === 'local' || o.reason === 'stale_evidence')).map(o => gap(o.check, o.reason, 'coordinator', `Obtain current trusted evidence for ${o.check.id}.`));
    result.nextActions = ['Coordinator: obtain missing or current verification evidence.'];
  } else if (required.some(o => !o.pass)) {
    result.state = 'AWAITING_HUMAN';
    result.gaps = required.filter(o => !o.pass).map(o => gap(o.check, 'awaiting_human', o.check.verifier || 'human', `Confirm ${o.check.id}.`));
    result.nextActions = result.gaps.map(g => `${g.owner}: confirm ${g.checkId}.`);
  } else {
    result.state = 'VERIFIED';
    const refs = [...new Set(outcomes.flatMap(o => o.active.filter(e => e.status === 'pass' && text(e.artifactRef)).map(e => e.artifactRef)))].sort();
    result.nextActions = ['Verification applies to the stated contract and subject.', ...refs.map(ref => `Evidence: ${ref}`)];
  }
  Object.defineProperty(result, 'activeEvidence', { value: Object.fromEntries(outcomes.map(o => [o.check.id, o.active])), enumerable: false });
  return result;
}
