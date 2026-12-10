import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { normalizeTokens, sumTokenBuckets, buildTaskRecord } from '../tools/token-monitor/lib/schema.mjs';
import { collectAgyTranscript, computeAgyQuotaDelta, parseAgyStreamJson, detectAgyQuotaContamination } from '../tools/token-monitor/lib/agy-collector.mjs';
import { collectCodexSessions } from '../tools/token-monitor/lib/codex-collector.mjs';
import { collectDshSessions } from '../tools/token-monitor/lib/dsh-collector.mjs';
import { collectDispatcherEvents, classifyDispatches } from '../tools/token-monitor/lib/dispatcher-collector.mjs';
import { startBenchmarkRun, finishBenchmarkRun, planBenchmarkSuite } from '../tools/token-monitor/lib/benchmark.mjs';
import { loadRecords, aggregateRecords, renderMarkdownReport, renderJsonReport } from '../tools/token-monitor/lib/report.mjs';
const cliPath = fileURLToPath(new URL('../tools/token-monitor/bin/token-monitor.mjs', import.meta.url));
const pilotSuitePath = fileURLToPath(new URL('../benchmarks/pilot-bugfix-suite.json', import.meta.url));
const benchmarkModuleUrl = new URL('../tools/token-monitor/lib/benchmark.mjs', import.meta.url).href;
const planInChild = (cwd, arg = '{}') => spawnSync(process.execPath, ['--input-type=module', '-e',
  `import { planBenchmarkSuite } from ${JSON.stringify(benchmarkModuleUrl)}; process.stdout.write(JSON.stringify(await planBenchmarkSuite(${arg})));`
], { cwd, encoding: 'utf8' });
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'token-monitor-test-'));
const write = async (file, value) => { await fs.mkdir(path.dirname(file), { recursive:true }); await fs.writeFile(file, value); };
const jsonl = rows => rows.map(x => JSON.stringify(x)).join('\n')+'\n';
try {
  const before={ status:'ok', buckets:{ q:{ id:'q', remainingFraction:0.8, resetTime:'a' } } }, after={ status:'ok', buckets:{ q:{ id:'q', remainingFraction:0.7, resetTime:'a' } } };
  assert.equal(computeAgyQuotaDelta(before,after).buckets.q.deltaFraction,0.1);
  assert.equal(computeAgyQuotaDelta(before,{status:'ok',buckets:{q:{...after.buckets.q,resetTime:'b'}}}).buckets.q.deltaFraction,'unavailable');
  assert.equal(normalizeTokens({uncachedInputTokens:'unavailable',cacheReadTokens:0,outputTokens:0}).totalInputTokens,'unavailable');
  assert.equal(sumTokenBuckets([{uncachedInputTokens:5},{uncachedInputTokens:'unavailable'}]).uncachedInputTokens,'unavailable');
  const agyRoot=path.join(tmp,'agy'), codexRoot=path.join(tmp,'codex'), dshRoot=path.join(tmp,'dsh');
  await write(path.join(agyRoot,'brain','conv','.system_generated','logs','transcript.jsonl'),jsonl([
    {type:'PLANNER_RESPONSE',created_at:'2026-01-01T00:00:00Z',input_tokens:100,cache_read_tokens:20,output_tokens:10,thinking_tokens:2},
    {type:'CHECKPOINT',created_at:'2026-01-01T00:00:01Z',tokens:3},
    {type:'PLANNER_RESPONSE',created_at:'2026-01-02T00:00:00Z',input_tokens:999,cache_read_tokens:0,output_tokens:1}
  ]));
  const agy=await collectAgyTranscript({conversationId:'conv',agyRoot,since:'2025-12-31T00:00:00Z',until:'2026-01-01T23:59:59Z'});
  assert.equal(agy.tokens.uncachedInputTokens,100); assert.equal(agy.tokens.cacheReadTokens,20); assert.equal(agy.checkpointCount,1);
  await write(path.join(codexRoot,'sessions','rollout-c1.jsonl'),jsonl([
    {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:100,cached_input_tokens:40,output_tokens:10}}}},
    {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:200,cached_input_tokens:80,output_tokens:20}}}}
  ]));
  const codex=await collectCodexSessions({sessionIds:['c1'],codexRoot});
  assert.equal(codex.totals.uncachedInputTokens,120); assert.equal(codex.totals.cacheReadTokens,80); assert.equal(codex.totals.outputTokens,20);
  await write(path.join(codexRoot,'sessions','rollout-blocked.jsonl'),jsonl([{type:'response_item',payload:{type:'function_call_output',output:'sandbox_apply: Operation not permitted'}},{type:'response_item',payload:{type:'message',role:'assistant',content:[{text:'Could not proceed'}]}}]));
  assert.equal(collectCodexSessions({sessionIds:['blocked'],codexRoot}).sessions[0].outcomeHint,'sandbox_blocked');
  const fallback=await collectCodexSessions({sessionIds:['missing'],codexRoot,fallbackUsageBySession:{missing:{input_tokens:30,cached_input_tokens:10,output_tokens:5}}});
  assert.equal(fallback.sessions[0].source,'dispatcher-fallback');
  await write(path.join(dshRoot,'sessions','d1','session.v4.jsonl'),jsonl([{type:'assistant/message',data:{usage:{inputTokens:50,cacheReadTokens:10,cacheWriteTokens:2,outputTokens:8}}}]));
  await write(path.join(dshRoot,'storages','session_projcache','sessions','d1.json'),JSON.stringify({rows:{tokenUsage:{totals:{inputTokens:50,cacheReadTokens:10,cacheWriteTokens:2,outputTokens:8}},sessionStats:{}}}));
  const dsh=await collectDshSessions({sessionIds:['d1'],dshRoot}); assert.equal(dsh.totals.reasoningTokens,'unavailable');
  await write(path.join(dshRoot,'sessions','d2','session.v4.jsonl'),jsonl([{type:'assistant/message',data:{usage:{inputTokens:70,cacheReadTokens:12,cacheWriteTokens:3,outputTokens:9}}}]));
  const logOnly=await collectDshSessions({sessionIds:['d2'],dshRoot});
  assert.equal(logOnly.totals.uncachedInputTokens,70); assert.equal(logOnly.totals.cacheReadTokens,12); assert.equal(logOnly.totals.cacheWriteTokens,3); assert.equal(logOnly.totals.outputTokens,9); assert.equal(logOnly.totals.reasoningTokens,'unavailable');
  await write(path.join(dshRoot,'dsh-worker-state.json'),JSON.stringify({tasks:[{id:'single',conversationId:'conv',sessionId:'d1',elapsedSec:'1.5',cwd:tmp,startedAt:Date.parse('2026-01-01T00:00:00Z')}]}));
  assert.equal(normalizeTokens({uncachedInputTokens:1,cacheReadTokens:1,outputTokens:1}).totalInputTokens,'unavailable');
  const dispatcher=await collectDispatcherEvents({conversationId:'conv',cwd:tmp,codexRoot,dshRoot}); assert.ok(dispatcher.dshSessionIds.includes('d1'));
  const store=path.join(tmp,'store');
  const execAgyUsage=()=>JSON.stringify({data:{groups:[]}});
  const pending=await startBenchmarkRun({store,runId:'test',cwd:tmp,meta:{group:'C',scenario:'bugfix',conversationId:'conv'},agyRoot,codexRoot,dshRoot,execAgyUsage});
  assert.equal(pending.runId,'test');
  const record=await finishBenchmarkRun({store,runId:'test',agyRoot,codexRoot,dshRoot,execAgyUsage}); assert.equal(record.schemaVersion,1);
  const records=await loadRecords(store); assert.equal(records.length,1); const summary=aggregateRecords(records); assert.equal(summary.groups.C.runs,1);
  assert.match(renderMarkdownReport(summary),/unavailable/); assert.equal(JSON.parse(renderJsonReport(summary)).recordCount,1);
  // Built-in suite paths resolve against this module, so they work from a foreign cwd.
  const builtinPlan = await planBenchmarkSuite({});
  assert.equal(builtinPlan.suite,'agy-workers benchmark'); assert.equal(builtinPlan.runs.length,36);
  // Absolute suitePath is cwd-independent.
  assert.equal((await planBenchmarkSuite({suitePath:pilotSuitePath})).runs.length,3);
  const foreignCwd = path.join(tmp,'foreign-cwd'); await fs.mkdir(foreignCwd,{recursive:true});
  const foreignDefault = planInChild(foreignCwd);
  assert.equal(foreignDefault.status,0,foreignDefault.stderr); assert.equal(JSON.parse(foreignDefault.stdout).runs.length,36);
  // Explicit relative suitePath still resolves against the caller cwd.
  const callerCwd = path.join(tmp,'caller-cwd');
  await write(path.join(callerCwd,'benchmarks','pilot-bugfix-suite.json'),await fs.readFile(pilotSuitePath,'utf8'));
  const relativePlan = planInChild(callerCwd,JSON.stringify({suitePath:'benchmarks/pilot-bugfix-suite.json'}));
  assert.equal(relativePlan.status,0,relativePlan.stderr); assert.equal(JSON.parse(relativePlan.stdout).runs.length,3);
  const missingRelative = planInChild(foreignCwd,JSON.stringify({suitePath:'benchmarks/pilot-bugfix-suite.json'}));
  assert.notEqual(missingRelative.status,0);
  const cli = (...args) => spawnSync(process.execPath,[cliPath,...args],{encoding:'utf8'});
  const foreignCli = spawnSync(process.execPath,[cliPath,'bench','run'],{cwd:foreignCwd,encoding:'utf8'});
  assert.equal(foreignCli.status,0,foreignCli.stderr); assert.equal(JSON.parse(foreignCli.stdout).runs.length,36);
  assert.notEqual(cli('collect','--unknown','x').status,0);
  assert.notEqual(cli('collect').status,0);
  const cliResult=cli('collect','--conversation','conv','--agy-root',agyRoot,'--codex-root',codexRoot,'--dsh-root',dshRoot);
  assert.equal(cliResult.status,0,cliResult.stderr); assert.equal(JSON.parse(cliResult.stdout).meta.conversationId,'conv');
  await write(path.join(agyRoot,'brain','dupe','.system_generated','logs','transcript.jsonl'),jsonl([
    {step_index:1,type:'PLANNER_RESPONSE',created_at:'2026-01-01T00:00:01Z',input_tokens:2,cache_read_tokens:0,output_tokens:1},
    {step_index:1,type:'PLANNER_RESPONSE',created_at:'2026-01-01T00:00:01Z',input_tokens:7,cache_read_tokens:0,output_tokens:1},
    {step_index:2,type:'PLANNER_RESPONSE',created_at:'2026-01-01T00:00:04Z',input_tokens:99,cache_read_tokens:0,output_tokens:1}]));
  assert.equal(collectAgyTranscript({conversationId:'dupe',agyRoot,since:'2026-01-01T00:00:00Z',until:'2026-01-01T00:00:02Z'}).tokens.uncachedInputTokens,7);
  const t = n => `2026-01-01T00:00:0${n}Z`;
  const total = n => ({type:'event_msg',timestamp:t(n),payload:{type:'token_count',info:{total_token_usage:{input_tokens:n*100,cached_input_tokens:n*20,output_tokens:n*10}}}});
  await write(path.join(codexRoot,'sessions','rollout-window.jsonl'),jsonl([total(1),total(2),total(3),total(4)]));
  const sliced=collectCodexSessions({sessionIds:['window'],codexRoot,since:t(2),until:t(3)}); assert.equal(sliced.sessions[0].windowMode,'time-bounded'); assert.equal(sliced.totals.uncachedInputTokens,160);
  const usage=(n,i)=>({type:'token_usage_record',timestamp:t(n),payload:{turn_id:'same',usage:{input_tokens:i,cached_input_tokens:1,output_tokens:1}}});
  await write(path.join(codexRoot,'sessions','rollout-deltas.jsonl'),jsonl([usage(2,10),usage(3,20),usage(4,100)]));
  assert.equal(collectCodexSessions({sessionIds:['deltas'],codexRoot,since:t(2),until:t(3)}).totals.uncachedInputTokens,28);
  const dshRows=[1,2,3].map(n=>({type:'assistant/message',time:t(n),data:{usage:{inputTokens:n*10,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:1}}}));
  const zfile=path.join(dshRoot,'sessions','compressed','session.v4.jsonl.zstd');
  await write(zfile,zlib.zstdCompressSync(Buffer.from(jsonl(dshRows))));
  const dz=collectDshSessions({sessionIds:['compressed'],dshRoot,since:t(2),until:t(2)}); assert.equal(dz.sessions[0].windowMode,'time-bounded'); assert.equal(dz.totals.uncachedInputTokens,20);
  // Even a completely in-window log must override stale projcache totals.
  await write(path.join(dshRoot,'storages','session_projcache','sessions','compressed.json'),JSON.stringify({rows:{tokenUsage:{totals:{inputTokens:999,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:1}},sessionStats:{}}}));
  const wide=collectDshSessions({sessionIds:['compressed'],dshRoot,since:t(1),until:t(3)});
  assert.equal(wide.sessions[0].windowMode,'time-bounded'); assert.equal(wide.sessions[0].source,'session-log'); assert.equal(wide.totals.uncachedInputTokens,60);
  await write(path.join(dshRoot,'storages','session_projcache','sessions','missing-log.json'),JSON.stringify({rows:{tokenUsage:{totals:{inputTokens:999,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:1}},sessionStats:{}}}));
  const missingLog=collectDshSessions({sessionIds:['missing-log'],dshRoot,since:t(1),until:t(3),fallbackUsageBySession:{'missing-log':{inputTokens:999}}});
  assert.equal(missingLog.sessions[0].windowMode,'time-bounded'); assert.equal(missingLog.sessions[0].source,'unavailable'); assert.equal(missingLog.totals.uncachedInputTokens,'unavailable');
  await write(path.join(codexRoot,'swarms','history','swarm.json'),JSON.stringify({swarmId:'history',conversationId:'other',cwd:tmp,createdAt:t(1),updatedAt:t(4),workers:{w:{sessionId:'historical',startedAt:t(1),finishedAt:t(2)}}}));
  assert.ok(!collectDispatcherEvents({conversationId:'conv',cwd:tmp,codexRoot,dshRoot}).codexSessionIds.includes('historical'));
  assert.throws(()=>collectDispatcherEvents({cwd:tmp,codexRoot,dshRoot}));
  const observed = normalizeTokens({uncachedInputTokens: 10, cacheReadTokens: 5, outputTokens: 3});
  assert.equal(observed.totalInputTokens, 'unavailable'); assert.equal(observed.totalTokens, 'unavailable');
  assert.equal(observed.observedInputTokens, 15); assert.equal(observed.observedTotalTokens, 18); assert.equal(observed.observedInputIncludesCacheWrite, false); assert.equal(observed.observedCacheHitRate, 0.333333);
  const mixed = sumTokenBuckets([observed, normalizeTokens({uncachedInputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 2, outputTokens: 1})]);
  assert.equal(mixed.observedInputTokens, 19); assert.equal(mixed.totalInputTokens, 'unavailable');
  const mixedRecord = buildTaskRecord({agy:{tokens:mixed},workers:{codex:{totals:mixed},dsh:{totals:mixed}}});
  for (const bucket of [mixedRecord.tokens.agy, mixedRecord.tokens.codex, mixedRecord.tokens.dsh]) {
    assert.equal(bucket.observedInputTokens, 19); assert.equal(bucket.observedTotalTokens, 23);
    assert.equal(bucket.observedInputIncludesCacheWrite, false); assert.equal(bucket.observedCacheHitRate, 0.315789);
    assert.equal(bucket.totalInputTokens, 'unavailable');
  }
  assert.equal(mixedRecord.tokens.systemTotal.observedInputTokens, 57);
  assert.equal(mixedRecord.tokens.systemTotal.observedTotalTokens, 69);
  assert.equal(mixedRecord.tokens.systemTotal.observedCacheHitRate, 0.315789);
  await write(path.join(agyRoot,'brain','checkpoint','.system_generated','logs','transcript.jsonl'),jsonl([
    {type:'CHECKPOINT',created_at:'2026-01-01T00:00:00Z',input_tokens:10,cache_read_tokens:5,output_tokens:3,total_tokens:25}
  ]));
  const checkpoint = collectAgyTranscript({conversationId:'checkpoint',agyRoot});
  assert.equal(checkpoint.checkpointTokens,25); assert.equal(checkpoint.tokens.totalTokens,25); assert.equal(checkpoint.tokens.totalInputTokens,'unavailable');
  const resultUsage={input_tokens:10,cache_read_tokens:5,output_tokens:3};
  for (const badUsage of [{}, {input_tokens:10,cache_read_tokens:5}]) {
    const fallbackStream = parseAgyStreamJson(jsonl([{type:'step_update',step_index:1,step_type:'agent_response',state:'DONE',usage:badUsage},{type:'result',usage:resultUsage}]));
    assert.equal(fallbackStream.tokens.observedTotalTokens,18); assert.equal(fallbackStream.streamUsageMatchesResult,'unavailable');
  }
  const outputOnly = parseAgyStreamJson(jsonl([
    {type:'step_update',step_index:1,step_type:'tool',state:'DONE',toolName:'read_file',arguments:{Path:'/tmp/ordinary.txt'},output:'codex-worker dispatch read SKILL.md'},
    {type:'step_update',step_index:2,step_type:'tool',state:'DONE',toolName:'shell',arguments:{CommandLine:'cat SKILL.md'}},
    {type:'step_update',step_index:3,step_type:'tool',state:'DONE',toolName:'shell',arguments:{CommandLine:'codex-worker dispatch'}},
    {type:'result'}
  ]));
  assert.equal(outputOnly.toolEvents[0].isDispatchCall,false); assert.equal(outputOnly.toolEvents[2].isDispatchCall,true);
  assert.deepEqual(outputOnly.loadedSkillEvidence.map(e => e.step_index),[2]);
  const onlyOutput = parseAgyStreamJson(jsonl([{type:'step_update',step_index:1,step_type:'tool',state:'DONE',toolName:'read_file',output:'codex-worker SKILL.md dispatch'},{type:'result'}]));
  assert.equal(onlyOutput.loadedSkillEvidence,'unavailable'); assert.equal(onlyOutput.toolEvents[0].isDispatchCall,false);
  const userEvidence = parseAgyStreamJson(jsonl([{type:'user_input',text:'先读项目约定'},{type:'result'}])); assert.equal(userEvidence.loadedSkillEvidence,'unavailable');
  const realStream = parseAgyStreamJson(jsonl([
    {event:'init',conversation_id:'real-conv',init:{model:'gemini-4-neon-high',expanded_commands:[{name:'codex-worker',type:'skill'}]}},
    {event:'step_update',step_update:{step_index:1,state:'DONE',step_type:'agent_response',usage:{input_tokens:20,cache_read_tokens:30,output_tokens:5,thinking_tokens:2}}},
    {event:'step_update',step_update:{step_index:2,state:'DONE',step_type:'tool',tool_name:'read_file',tool_info:{name:'read_file',parameters:{Path:'/tmp/plugins/dsh-worker/sidecars/dsh/main.mjs'}}}},
    {event:'step_update',step_update:{step_index:3,state:'DONE',step_type:'tool',tool_name:'run_command',tool_info:{name:'run_command',parameters:{CommandLine:'node /tmp/codex-dispatch.mjs single --cwd /tmp'}}}},
    {event:'result',result:{conversation_id:'real-conv',status:'SUCCESS',num_turns:1,usage:{input_tokens:20,cache_read_tokens:30,output_tokens:5,thinking_tokens:2}}}
  ]));
  assert.equal(realStream.conversationId,'real-conv'); assert.deepEqual(realStream.models,['gemini-4-neon-high']); assert.equal(realStream.turns,1); assert.equal(realStream.toolCalls,2); assert.equal(realStream.streamUsageMatchesResult,true);
  assert.equal(realStream.toolEvents[0].isDispatchCall,false); assert.equal(realStream.toolEvents[1].isDispatchCall,true);
  assert.deepEqual(realStream.loadedSkillEvidence,[{source:'init.expanded_commands',name:'codex-worker',type:'skill'}]);
  const streamText = 'warning before json\n' + jsonl([
    {type:'init',model:'model-a',conversation_id:'initial'},
    {type:'step_update',step_index:1,step_type:'agent_response',state:'ACTIVE'},
    {type:'step_update',step_index:1,step_type:'agent_response',state:'DONE',usage:{input_tokens:10,cache_read_tokens:5,output_tokens:3}},
    {type:'step_update',step_index:1,step_type:'agent_response',state:'ACTIVE'},
    {type:'step_update',step_index:2,step_type:'tool',state:'DONE',name:'codex-worker',input:'read SKILL.md'},
    {type:'result',conversation_id:'final',num_turns:99,usage:{input_tokens:10,cache_read_tokens:5,output_tokens:3}}
  ]);
  const stream = parseAgyStreamJson(streamText);
  assert.equal(stream.conversationId, 'final'); assert.equal(stream.turns, 1); assert.equal(stream.toolCalls, 1); assert.equal(stream.streamUsageMatchesResult, true); assert.equal(stream.tokens.observedInputTokens, 15); assert.equal(stream.toolEvents[0].isDispatchCall, true); assert.equal(stream.loadedSkillEvidence.length, 1);
  assert.equal(collectAgyTranscript({conversationId:'missing',agyRoot,streamJsonText:streamText}).agySource, 'stream-json');
  assert.equal(collectAgyTranscript({conversationId:'conv',agyRoot,streamJsonText:streamText}).agySource, 'transcript');
  const marker = path.join(agyRoot,'conversations','other.pb'); await write(marker,'x');
  const now = Date.now(); await fs.utimes(marker, now/1000, now/1000);
  const contaminated = detectAgyQuotaContamination({agyRoot,conversationId:'conv',since:now-1000,until:now+1000});
  assert.equal(contaminated.status, 'known_contaminated'); assert.ok(contaminated.concurrentConversationIds.includes('other')); assert.equal(contaminated.cleanGuaranteed, false);
  assert.equal(detectAgyQuotaContamination({agyRoot}).contaminated, 'unavailable');
  const noConcurrency = detectAgyQuotaContamination({agyRoot,conversationId:'conv',since:'2001-01-01',until:'2001-01-02'});
  assert.equal(noConcurrency.status, 'no_local_concurrency_detected'); assert.equal(noConcurrency.cleanGuaranteed, false);
  const breakdown = classifyDispatches({dispatcher:{status:'ok',dispatchRecords:[{sessionId:'one',startedAt:t(1)},{sessionId:'two',startedAt:t(2)},{sessionId:'three',startedAt:t(3),task:'review'}]},codexSessions:[{sessionId:'one',outcomeHint:'sandbox_blocked'}]});
  assert.equal(breakdown.initial, 1); assert.equal(breakdown.coldRetry, 1); assert.equal(breakdown.verificationReview, 1);
  assert.equal(classifyDispatches({}).status,'unavailable');
  const reportSummary=aggregateRecords([{meta:{group:'A'},workerDetails:{dshEstimatedCostCny:1},tokens:{agy:{uncachedInputTokens:1}}}]);
  const report=renderMarkdownReport(reportSummary); assert.match(report,/\[实测\]/); assert.match(report,/\[估算\]/); assert.match(report,/unavailable/); assert.match(report,/Known contaminated runs/); assert.match(report,/does not guarantee clean quota/); assert.match(report,/Observed input excludes cache write/); assert.match(report,/Cold retries/);
  const completedRun = (group, input, pass) => ({meta:{group,scenario:'bugfix'},quality:{runStatus:'completed',acceptance:pass?'PASS':'FAIL',firstPass:pass},tokens:{agy:{uncachedInputTokens:input,totalInputTokens:input}}});
  const schemaQuota = buildTaskRecord({acceptance:{acceptance:'ABORTED_QUOTA'}});
  assert.equal(schemaQuota.quality.runStatus,'aborted_quota'); assert.equal(schemaQuota.quality.abortReason,'unavailable');
  assert.equal(buildTaskRecord({acceptance:{acceptance:'FAIL'}}).quality.runStatus,'completed');
  const baseRuns = [completedRun('A',100,true),completedRun('B',200,false),completedRun('C',150,true)];
  const quotaAbort = {meta:{group:'A',scenario:'bugfix'},quality:{runStatus:'aborted_quota',abortReason:'HTTP 429 RESOURCE_EXHAUSTED (quota reached)',acceptance:'ABORTED_QUOTA',firstPass:'unavailable'},tokens:{agy:{uncachedInputTokens:0,totalInputTokens:0}}};
  const baseSummary = aggregateRecords(baseRuns), mixedSummary = aggregateRecords([...baseRuns,quotaAbort]);
  assert.equal(mixedSummary.completedRecordCount,3); assert.equal(mixedSummary.abortedQuotaCount,1); assert.equal(mixedSummary.abortedErrorCount,0); assert.equal(mixedSummary.abortedRecords[0],quotaAbort);
  assert.equal(mixedSummary.groups.A.runs,1); assert.equal(mixedSummary.groups.A.totalRuns,2); assert.equal(mixedSummary.groups.A.completedRuns,1); assert.equal(mixedSummary.groups.A.abortedQuotaRuns,1);
  assert.equal(mixedSummary.groups.A.metrics.agyUncachedInput.mean,100); assert.equal(mixedSummary.groups.A.passRate,1); assert.equal(mixedSummary.groups.A.firstPassRate,1);
  assert.deepEqual(mixedSummary.comparisons,baseSummary.comparisons);
  const mixedReport = renderMarkdownReport(mixedSummary);
  assert.match(mixedReport,/Completed runs/); assert.match(mixedReport,/Aborted \(429 quota\) runs/); assert.match(mixedReport,/Aborted \(error\) runs/); assert.match(mixedReport,/Metrics, means, rates, and comparisons use completed runs only/);
  assert.match(mixedReport,/\| bugfix \| A \| 1 \| 1 \| 0 \| 2 \| \[实测\] 100/);
  console.log('Token Monitor verification passed');
} finally { await fs.rm(tmp,{recursive:true,force:true}); }
