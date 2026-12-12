import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync, readdirSync, lstatSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDirLock } from './dir-lock.mjs';
import { evaluateGoal, validateContract } from './verification.mjs';
import { redactCredentials } from '../bin/receipt-gate.mjs';

const error = (code, message, exitCode) => Object.assign(new Error(`${code}: ${message}`), { exitCode });
const unknown = message => error('ERR_UNKNOWN_CHECK', message, 2);
const denied = message => error('ERR_PERMISSION_DENIED', message, 4);
const bounds = message => error('ERR_PATH_OUT_OF_BOUNDS', message, 3);
const isInside = (root, path) => { const rel = relative(root, path); return rel === '' || rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); };
function io(fn) { try { return fn(); } catch (e) { if (e.code === 'EACCES' || e.code === 'EPERM') throw denied('file access denied'); throw e; } }
function contained(root, path) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw bounds('path must remain inside workspace');
  const base = io(() => realpathSync(root));
  const target = resolve(base, path);
  if (!isInside(base, target)) throw bounds('path escapes workspace');
  const real = io(() => realpathSync(target));
  if (!isInside(base, real)) throw bounds('symlink escapes workspace');
  return real;
}
function inputPaths(contract) {
  const values = [...(contract.inputs || []), ...contract.checks.filter(c => c.required !== false).flatMap(c => c.inputs || [])];
  return [...new Set(values.map(x => typeof x === 'string' ? x : x.path))].sort();
}
export function validatePaths(root, contract) {
  const base = io(() => realpathSync(root));
  const paths = [...inputPaths(contract), ...contract.checks.flatMap(c => c.runner ? [c.runner.entry] : [])];
  for (const path of paths) {
    if (typeof path !== 'string' || !path || isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw bounds('path must remain inside workspace');
    let current = base;
    for (const part of path.split(/[\\/]/).filter(Boolean)) {
      current = resolve(current, part);
      if (!isInside(base, current)) throw bounds('path escapes workspace');
      try { io(() => lstatSync(current)); }
      catch (e) { if (e.code === 'ENOENT') break; throw e; }
      let real;
      try { real = io(() => realpathSync(current)); }
      catch (e) { if (e.code === 'ENOENT') throw bounds('broken symlink in declared path'); throw e; }
      if (!isInside(base, real)) throw bounds('symlink escapes workspace');
      current = real;
    }
  }
}
function fingerprint(root, contract, metadata = false) {
  io(() => realpathSync(root));
  const h = createHash('sha256');
  const visit = (path, name, stack = new Set()) => {
    const real = contained(root, path); const stat = io(() => statSync(real, { bigint: true }));
    if (metadata) h.update(JSON.stringify([String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]));
    h.update(JSON.stringify([name, stat.isDirectory() ? 'dir' : 'file']));
    if (stat.isDirectory()) {
      if (stack.has(real)) throw bounds('cyclic symlink');
      const next = new Set(stack); next.add(real);
      for (const child of io(() => readdirSync(real)).sort()) visit(`${path}/${child}`, `${name}/${child}`, next);
    } else if (stat.isFile()) { const bytes = io(() => readFileSync(real)); h.update(String(bytes.length)).update(':').update(bytes); }
    else throw bounds('unsupported input type');
  };
  for (const path of [...new Set([...inputPaths(contract), ...contract.checks.filter(c => c.required && c.kind === 'local' && c.runner?.entry).map(c => c.runner.entry)])].sort()) visit(path, path);
  return `sha256:${h.digest('hex')}`;
}
function subject(data, worker) {
  let root = data.cwd, mode = 'inherit';
  if (worker) {
    const w = data.workers?.[worker];
    if (!w || w.workspace !== 'share' || !w.worktreePath) throw unknown('share worker not found');
    root = w.worktreePath; mode = 'share';
  }
  try {
    const contents = fingerprint(root, data.verification.contract);
    let git = '';
    const args = mode === 'share' ? ['diff', '--binary', data.workers[worker].baseSha, '--'] : ['diff', '--binary', 'HEAD', '--'];
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
    if (head.status === 0) {
      const diff = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
      const state = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
      if (diff.status !== 0 || state.status !== 0) throw new Error('git state unavailable');
      git = `${head.stdout}\0${diff.stdout}\0${state.stdout}`;
      const entries = state.stdout.split('\0');
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.startsWith('?? ')) {
          const path = entry.slice(3);
          git += createHash('sha256').update(readFileSync(contained(root, path))).digest('hex');
        } else if (entry.length >= 3 && /[RC]/.test(entry.slice(0, 2))) i++;
      }
    }
    const digest = `sha256:${createHash('sha256').update(JSON.stringify([mode, worker || null, mode === 'share' ? data.workers[worker].baseSha : null, contents, git])).digest('hex')}`;
    return { mode, digest, root, confirmed: true };
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EACCES' || e.code === 'EPERM' || e.message?.startsWith('ERR_PERMISSION_DENIED')) return { mode, digest: null, root, confirmed: false };
    throw e;
  }
}
export function readContract(path) {
  const contract = JSON.parse(io(() => readFileSync(path, 'utf8')));
  const v = validateContract(contract);
  if (!v.valid) throw new Error(`Invalid contract: ${v.errors.join('; ')}`);
  return { contract, revision: 0, evidence: [], summary: { state: 'PARTIAL', verifiedCount: 0, requiredTotal: v.requiredChecks.length } };
}
export function sanitizePublic(value) {
  if (typeof value === 'string') return redactCredentials(value).replace(/file:\/\/\/[^\s<>"']+|[A-Za-z]:\\[^\s<>"']+|(?<![\w/])\/(?!\/)[^\s<>"'()]+/g, '[path]');
  if (Array.isArray(value)) return value.map(sanitizePublic);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [sanitizePublic(k), sanitizePublic(v)]));
  return value;
}
export function assessment(data, worker) {
  const v = data.verification;
  if (!v) return null;
  if (!validateContract(v.contract).valid) return evaluateGoal({ contract: v.contract ?? {} });
  const sub = subject(data, worker);
  const digest = validateContract(v.contract).contractDigest;
  const workers = worker ? [data.workers?.[worker]] : Object.values(data.workers || {}).filter(w => w?.workspace !== 'share');
  const reports = workers.filter(w => w && ['waiting', 'done', 'completed'].includes(w.state)).flatMap(w => (Array.isArray(w.receipt?.checksPassed) ? w.receipt.checksPassed : []).map(checkId => ({ checkId, goalId: v.contract.goalId, contractDigest: digest, subjectDigest: sub.digest, subjectMode: sub.mode, source: 'worker_receipt', status: 'pass', timestamp: w.updatedAt || w.finishedAt || null })));
  const trustedCheckers = v.contract.checks.filter(c => c.kind === 'local').map(c => {
    let available = true;
    if (c.required === false) { try { for (const input of c.inputs || []) contained(sub.root, typeof input === 'string' ? input : input.path); } catch { available = false; } }
    if (c.runner) { try { available = available && /^[a-f0-9]{64}$/i.test(c.runner.entrySha256 || '') && createHash('sha256').update(readFileSync(contained(sub.root, c.runner.entry))).digest('hex') === c.runner.entrySha256.toLowerCase(); } catch { available = false; } }
    return { checkId: c.id, checkerId: c.checkerId, checkerVersion: c.checkerVersion, available };
  });
  const evidence = (v.evidence || []).map(e => sub.mode === 'inherit' && Number(e.revision ?? 0) < Number(v.minInheritRevision || 0) ? { ...e, subjectDigest: null } : e);
  return evaluateGoal({ contract: v.contract, evidence: [...evidence, ...reports], subject: sub, trustedCheckers, conflicts: v.conflicts });
}
export function summary(data) {
  if (!data.verification) return;
  try { const a = assessment(data); data.verification.summary = { state: a.state, verifiedCount: a.verifiedCount, requiredTotal: a.requiredTotal }; }
  catch { data.verification.summary = { state: 'BLOCKED', verifiedCount: 0, requiredTotal: 0 }; }
}
export function bump(data) { if (data.verification) { data.verification.revision = Number(data.verification.revision || 0) + 1; summary(data); } }
export function publicVerification(data, worker) {
  if (!data.verification) return { state: 'UNASSESSED', verifiedCount: 0, requiredTotal: 0, headline: '旧数据 · 未设验收合同', gaps: [], warnings: [], items: [], nextActions: ['主控设置验收合同'] };
  let a;
  try { a = assessment(data, worker); } catch { a = { state: 'BLOCKED', verifiedCount: 0, requiredTotal: 0, gaps: [{ checkId: null, reason: 'subject_unavailable', owner: 'coordinator' }], warnings: [], nextActions: ['主控处理验收对象'] }; }
  const fraction = `${a.verifiedCount}/${a.requiredTotal}`;
  const missing = a.gaps.map(g => g.checkId).filter(Boolean).join(', ');
  const owners = [...new Set(a.gaps.map(g => g.owner).filter(Boolean))].join(', ') || 'human';
  const reasons = a.gaps.map(g => g.reason).join(', ');
  const suffix = missing ? ` · 缺 ${missing}` : '';
  const headline = a.state === 'VERIFIED' ? `已验证 ${fraction}` : a.state === 'FAILED' ? `检查失败 ${fraction}${suffix} · Worker 修复后复验` : a.state === 'BLOCKED' ? `验收受阻 ${fraction} · ${reasons} · 主控处理` : a.state === 'AWAITING_HUMAN' ? `待人工确认 ${fraction}${suffix} · ${owners} 确认` : `已验证 ${fraction}${suffix} · 主控补验`;
  const items = (Array.isArray(data.verification.contract?.checks) ? data.verification.contract.checks : []).map(check => {
    const issue = [...a.gaps, ...a.warnings].find(g => g.checkId === check.id);
    const records = (data.verification.evidence || []).filter(e => e.checkId === check.id);
    const record = (a.activeEvidence?.[check.id] || []).at(-1) || records.find(e => e.goalId === data.verification.contract.goalId && ['checker', 'human'].includes(e.source) && (e.contractDigest !== a.contractDigest || e.subjectDigest !== a.subjectDigest));
    const workers = worker ? [data.workers?.[worker]] : Object.values(data.workers || {}).filter(w => w?.workspace !== 'share');
    const report = workers.find(w => ['waiting', 'done', 'completed'].includes(w?.state) && w.receipt?.checksPassed?.includes(check.id));
    const chosen = record || (report ? { source: 'worker_receipt', status: 'pass', timestamp: report.updatedAt || report.finishedAt || null } : null);
    const stale = record && (record.goalId !== data.verification.contract.goalId || record.contractDigest !== a.contractDigest || record.subjectDigest !== a.subjectDigest);
    const reason = issue?.reason || (stale ? 'stale_evidence' : !chosen ? (check.kind === 'manual' ? 'awaiting_human' : 'missing_evidence') : chosen.source === 'worker_receipt' ? 'self_reported_only' : null);
    return { checkId: check.id, evidenceId: chosen?.id || null, required: check.required, kind: check.kind, status: reason ? (reason === 'check_failed' ? 'fail' : 'unverified') : chosen?.status || 'unverified', source: chosen?.source || 'none', timestamp: chosen?.timestamp || null, reason, owner: issue?.owner || check.verifier || (reason ? 'coordinator' : null) };
  });
  return sanitizePublic({ state: a.state, verifiedCount: a.verifiedCount, requiredTotal: a.requiredTotal, headline, gaps: a.gaps, warnings: a.warnings, items, nextActions: a.nextActions });
}
export function render(data, worker) {
  if (!data.verification) return '';
  const a = publicVerification(data, worker);
  return ['### Verification', `State: ${a.state} (${a.verifiedCount}/${a.requiredTotal})`, a.headline, ...a.gaps.map(g => `Gap: ${g.checkId || '-'} (${g.reason})`), ...a.warnings.map(g => `Warning: ${g.checkId || '-'} (${g.reason})`), ...a.nextActions.map(x => `Next: ${x}`)].join('\n');
}
function runChecker(check, contract, subjectInfo) {
  const runner = check.runner;
  if (!runner || runner.type !== 'node_script' || !/^[a-f0-9]{64}$/i.test(runner.entrySha256 || '')) throw denied('runner is not trusted');
  const entry = contained(subjectInfo.root, runner.entry);
  const actual = createHash('sha256').update(io(() => readFileSync(entry))).digest('hex');
  if (actual !== runner.entrySha256.toLowerCase()) throw denied('runner hash mismatch');
  const declared = [...(check.inputs || []), ...(contract.inputs || [])];
  const args = (runner.args || []).map(arg => {
    const literal = arg.replace(/\{\{input:[^}]+\}\}/g, '');
    if (literal.includes('/') || literal.includes('\\') || literal.split(/[^a-zA-Z0-9._-]/).includes('..')) throw bounds('runner argument contains an undeclared path');
    return arg.replace(/\{\{input:([^}]+)\}\}/g, (_, key) => {
      const item = declared.find(x => typeof x === 'string' ? x === key : x.role === key || x.path === key);
      const path = typeof item === 'string' ? item : item?.path;
      if (!path) throw denied('undeclared input');
      return contained(subjectInfo.root, path);
    });
  });
  if (args.some(a => /\{\{input:/.test(a))) throw denied('invalid input placeholder');
  const result = spawnSync(process.execPath, [entry, ...args], { cwd: subjectInfo.root, env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' }, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error) { if (result.error.code === 'EACCES' || result.error.code === 'EPERM') throw denied('runner access denied'); throw result.error; }
  let matched = true;
  if (runner.expectStderrMatch !== undefined) { try { matched = new RegExp(runner.expectStderrMatch).test(result.stderr || ''); } catch { throw denied('invalid stderr pattern'); } }
  if (result.status === null) return 'unavailable';
  return result.status === (runner.expectExitCode ?? 0) && matched ? 'pass' : 'fail';
}
export function verify(ctx, opts, writeSwarm) {
  let initial;
  withDirLock(`${ctx.file}.lock`, () => {
    const data = JSON.parse(readFileSync(ctx.file, 'utf8')); const v = data.verification;
    if (!v?.contract || !validateContract(v.contract).valid) throw unknown('no valid contract');
    const check = v.contract.checks.find(c => c.id === opts.check);
    if (!check) throw unknown('check not found');
    if (!opts.approveManual && (opts.verifier || opts.decision)) throw denied('manual options require approval');
    if (opts.approveManual) {
      if (check.kind !== 'manual' || !check.verifier || (typeof opts.verifier !== 'string' || !opts.verifier.trim()) || check.verifier && check.verifier !== opts.verifier || !['pass', 'fail'].includes(opts.decision || 'pass')) throw denied('manual authorization required');
    } else if (check.kind !== 'local') throw denied('manual approval required');
    const sub = subject(data, opts.worker);
    if (!sub.confirmed) throw denied('verification subject unavailable');
    initial = { contract: v.contract, check, revision: v.revision || 0, digest: validateContract(v.contract).contractDigest, subject: sub, metadata: fingerprint(sub.root, { ...v.contract, checks: v.contract.checks.map(c => c.id === check.id ? { ...c, required: true } : c) }, true), evidence: JSON.stringify((v.evidence || []).filter(e => e.checkId === check.id)) };
  });
  const status = opts.approveManual ? opts.decision || 'pass' : runChecker(initial.check, initial.contract, initial.subject);
  withDirLock(`${ctx.file}.lock`, () => {
    const data = JSON.parse(readFileSync(ctx.file, 'utf8')); const v = data.verification;
    if (!v || (v.revision || 0) !== initial.revision || validateContract(v.contract).contractDigest !== initial.digest || subject(data, opts.worker).digest !== initial.subject.digest || fingerprint(initial.subject.root, { ...v.contract, checks: v.contract.checks.map(c => c.id === initial.check.id ? { ...c, required: true } : c) }, true) !== initial.metadata || JSON.stringify((v.evidence || []).filter(e => e.checkId === initial.check.id)) !== initial.evidence) throw error('ERR_STALE_REVISION', 'verification result is stale', 1);
    const record = { revision: initial.revision, timestamp: new Date().toISOString(), id: randomUUID(), goalId: initial.contract.goalId, checkId: initial.check.id, contractDigest: initial.digest, subjectDigest: initial.subject.digest, subjectMode: initial.subject.mode, source: opts.approveManual ? 'human' : 'checker', status, ...(opts.approveManual ? { verifier: opts.verifier } : { checkerId: initial.check.checkerId, checkerVersion: initial.check.checkerVersion }), ...(opts.supersedes ? { supersedes: opts.supersedes } : {}) };
    v.evidence ||= [];
    const sameFields = ['goalId', 'checkId', 'contractDigest', 'subjectDigest', 'subjectMode', 'source', 'status', 'verifier', 'supersedes'];
    const superseded = new Set(v.evidence.filter(e => e.checkId === record.checkId).flatMap(e => Array.isArray(e.supersedes) ? e.supersedes : e.supersedes ? [e.supersedes] : []));
    if (!v.evidence.some(e => !superseded.has(e.id) && sameFields.every(k => e[k] === record[k]))) v.evidence.push(record);
    summary(data); writeSwarm(ctx.file, data);
  });
  if (status === 'fail') throw error('ERR_CHECK_FAILED', 'check failed', 1);
  return status;
}
