#!/usr/bin/env node
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { captureAgyQuotaSnapshot, parseAgyStreamJson } from '../lib/agy-collector.mjs';
import { captureCodexRateLimits } from '../lib/codex-collector.mjs';
import { collectTaskTelemetry, startBenchmarkRun, finishBenchmarkRun, planBenchmarkSuite } from '../lib/benchmark.mjs';
import { loadRecords, aggregateRecords, renderMarkdownReport, renderJsonReport } from '../lib/report.mjs';
const usage = `Token Monitor (Node.js ESM)\n\n  probe | snapshot\n  collect --conversation-id ID [--since ISO --until ISO --cwd PATH]\n  bench start --run-id ID [--group A --scenario bugfix --store PATH]\n  bench finish --run-id ID [--store PATH --acceptance pass --first-pass true]\n  bench run [--suite PATH --group A --repeats N --execute --worktree-root PATH]\n  report --input PATH [--format json|markdown --output PATH]\n\nbench run defaults to dry-run; --execute creates worktrees and calls agy -p.\n`;
function parse(argv) { const positional = [], flags = {}; for (let i=0;i<argv.length;i++) { const a=argv[i]; if (!a.startsWith('--')) { positional.push(a); continue; } const [raw, inline] = a.slice(2).split(/=(.*)/s); if (!['help','execute','dry-run','conversation','conversation-id','since','until','cwd','run-id','group','scenario','store','acceptance','first-pass','suite','repeats','worktree-root','agy','input','format','output','out','model','effort','reasoning-effort','task-id','skill-version','notes','cleanup','agy-root','codex-root','dsh-root'].includes(raw)) throw new Error(`Unknown flag --${raw}`); const key=raw.replace(/-([a-z])/g,(_,c)=>c.toUpperCase()); if (['help','execute','dryRun','cleanup'].includes(key)) flags[key]=true; else { const v=inline ?? argv[++i]; if (!v || v.startsWith('--')) throw new Error(`Missing value for --${raw}`); flags[key]=v; } } return { positional, flags }; }
function options(f) { f.conversationId = f.conversationId ?? f.conversation; f.output = f.output ?? f.out; f.reasoningEffort = f.reasoningEffort ?? f.effort; const meta = {}; for (const key of ['group','scenario','taskId','skillVersion','model','reasoningEffort','conversationId','notes']) if (f[key] !== undefined) meta[key]=f[key]; const result = { ...f, meta }; if (f.acceptance !== undefined || f.firstPass !== undefined) result.acceptance = { acceptance: f.acceptance, firstPass: f.firstPass === undefined ? undefined : f.firstPass === 'true' }; return result; }
const print = x => process.stdout.write(JSON.stringify(x, null, 2)+'\n');
async function main() {
  const { positional:p, flags:f }=parse(process.argv.slice(2));
  if (f.help || !p.length || p[0] === 'help') { process.stdout.write(usage); return; }
  const opts=options(f);
  if (p[0] === 'probe' || p[0] === 'snapshot') { print({ agyQuota: await captureAgyQuotaSnapshot(opts), codexRateLimits: await captureCodexRateLimits(opts) }); return; }
  if (p[0] === 'collect') { if (!opts.conversationId && !(opts.since && opts.until)) throw new Error('collect requires --conversation-id or both --since and --until'); print(await collectTaskTelemetry(opts)); return; }
  if (p[0] === 'bench' && p[1] === 'start') { print(await startBenchmarkRun(opts)); return; }
  if (p[0] === 'bench' && p[1] === 'finish') { print(await finishBenchmarkRun(opts)); return; }
  if (p[0] === 'bench' && p[1] === 'run') {
    if (f.execute && f.dryRun) throw new Error('Choose --execute or --dry-run');
    const plan=await planBenchmarkSuite({ suitePath:f.suite, group:f.group, repeats:f.repeats, scenario:f.scenario });
    if (!f.execute) { print(plan); return; }
    if (!f.model || !(f.effort ?? f.reasoningEffort)) throw new Error('bench run --execute requires --model and --effort');
    const root=path.resolve(f.worktreeRoot ?? path.join(os.tmpdir(), `token-monitor-${Date.now()}`)); await fs.mkdir(root,{recursive:true});
    const results=[];
    for (const run of plan.runs) {
      const cwd=path.join(root,run.worktreeName);
      const add=spawnSync('git',['worktree','add','--detach',cwd,run.ref],{stdio:'inherit'}); if (add.status !== 0) throw new Error(`Cannot create worktree ${cwd}`);
      if (run.group !== 'A') {
        for (const skill of ['codex-worker','dsh-worker']) {
          const show=spawnSync('git',['show',`${run.skillRef}:plugins/${skill}/skills/${skill}/SKILL.md`],{encoding:'utf8'});
          if (show.status !== 0) throw new Error(`Cannot load ${skill} at ${run.skillRef}`);
          const dest=path.join(cwd,'.agents','skills',skill,'SKILL.md'); await fs.mkdir(path.dirname(dest),{recursive:true}); await fs.writeFile(dest,show.stdout);
        }
        const exclude=spawnSync('git',['rev-parse','--git-path','info/exclude'],{cwd,encoding:'utf8'});
        if (exclude.status !== 0) throw new Error('Cannot locate git exclude');
        await fs.appendFile(path.resolve(cwd,exclude.stdout.trim()),'\n.agents/\n');
      }
      const pending=await startBenchmarkRun({ ...opts, runId: `${run.worktreeName}-${Date.now()}`, cwd, meta: { ...opts.meta, group:run.group, scenario:run.scenario, skillVersion:run.skillVersion } });
      const child=spawnSync(f.agy ?? 'agy',[...run.args,'--model',f.model,'--effort',f.effort ?? f.reasoningEffort,'--dangerously-skip-permissions','-p',run.prompt,'--output-format','stream-json'],{cwd,encoding:'utf8',stdio:['inherit','pipe','pipe'],maxBuffer:50*1024*1024});
      const childStderr = child.stderr ?? '';
      if (childStderr) process.stderr.write(childStderr);
      const streamJsonText = child.stdout ?? '';
      const streamDir = path.join(path.resolve(f.store ?? path.join(os.homedir(), '.token-monitor')), 'streams');
      await fs.mkdir(streamDir, { recursive: true });
      await fs.writeFile(path.join(streamDir, `${pending.runId}.ndjson`), streamJsonText);
      const parsedStream = parseAgyStreamJson(streamJsonText);
      let conversationId = opts.meta.conversationId;
      const agyCliReported = parsedStream ? { usage: parsedStream.result.usage, num_turns: parsedStream.result.num_turns, duration_seconds: parsedStream.result.duration_seconds } : undefined;
      if (parsedStream?.conversationId !== 'unavailable') conversationId = parsedStream?.conversationId ?? conversationId;
      const finishedAt = new Date().toISOString();
      const checks = run.acceptanceChecks.map(command => ({ command, result: spawnSync('sh',['-c',command],{cwd,encoding:'utf8',maxBuffer:20*1024*1024}) }));
      const passed = checks.filter(c => c.result.status === 0).length;
      const changed = spawnSync('git',['diff','--name-only','HEAD'],{cwd,encoding:'utf8'});
      const untracked = spawnSync('git',['ls-files','--others','--exclude-standard'],{cwd,encoding:'utf8'});
      const changedFiles = changed.status === 0 && untracked.status === 0 ? [...new Set((changed.stdout + '\n' + untracked.stdout).split('\n').filter(Boolean))] : 'unavailable';
      let loadedSkillEvidence = parsedStream?.loadedSkillEvidence ?? 'unavailable';
      if (conversationId && loadedSkillEvidence === 'unavailable') { try { const transcript = await fs.readFile(path.join(f.agyRoot ?? path.join(os.homedir(),'.gemini','antigravity'),'brain',conversationId,'.system_generated','logs','transcript_full.jsonl'),'utf8'); loadedSkillEvidence = transcript.split('\n').filter(line => /(?:codex-worker|dsh-worker)/i.test(line) && /(?:skill|load)/i.test(line)).map(line => { try { return JSON.parse(line); } catch { return line; } }); } catch {} }
      await new Promise(resolve => setTimeout(resolve,2000));
      const quotaAborted = /(?:RESOURCE_EXHAUSTED|code\s*429|HTTP\s*429|Individual quota reached)/i.test(childStderr);
      const aborted = child.error || child.status !== 0;
      const acceptance = quotaAborted
        ? { runStatus: 'aborted_quota', abortReason: 'HTTP 429 RESOURCE_EXHAUSTED (quota reached)', acceptance: 'ABORTED_QUOTA', firstPass: 'unavailable', checksExecuted: checks.length, checksPassed: passed, checksFailed: checks.length - passed }
        : aborted
          ? { runStatus: 'aborted_error', acceptance: 'ABORTED_ERROR', firstPass: 'unavailable', checksExecuted: checks.length, checksPassed: passed, checksFailed: checks.length - passed }
          : { runStatus: 'completed', acceptance: checks.length && passed === checks.length ? 'PASS' : 'FAIL', firstPass: checks.length > 0 && passed === checks.length, checksExecuted: checks.length, checksPassed: passed, checksFailed: checks.length - passed };
      const record=await finishBenchmarkRun({ ...opts, finishedAt, agyCliReported, loadedSkillEvidence, streamJsonText, toolEvents: parsedStream?.toolEvents, changedFiles, runId:pending.runId, meta: { ...opts.meta, group:run.group, scenario:run.scenario, skillVersion:run.skillVersion, conversationId }, acceptance });
      results.push({ runId:pending.runId, cwd, exitCode:child.status, error:child.error?.message, record });
      if (f.cleanup) { const remove=spawnSync('git',['worktree','remove','--force',cwd],{stdio:'inherit'}); if (remove.status !== 0) throw new Error(`Cannot clean worktree ${cwd}`); }
      if (child.error || child.status !== 0) throw new Error(`agy failed in ${cwd}: ${child.error?.message ?? child.status}`);
    }
    print({ dryRun:false, worktreeRoot:root, results }); return;
  }
  if (p[0] === 'report') { const summary=aggregateRecords(await loadRecords(f.input ?? f.store ?? '.')); if (f.format && !['json','markdown'].includes(f.format)) throw new Error('format must be json or markdown'); const output=f.format === 'json' ? renderJsonReport(summary) : renderMarkdownReport(summary); if (f.output) await fs.writeFile(f.output,output); else process.stdout.write(output); return; }
  throw new Error(`Unknown command: ${p.join(' ')}`);
}
main().catch(e => { console.error(e.message); process.exitCode=1; });
