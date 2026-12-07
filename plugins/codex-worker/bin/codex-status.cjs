const { homedir } = require('node:os');
const { join } = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { Logs, quotaLabel } = require('../lib/logs.cjs');

const clean = text => stripVTControlCharacters(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, '');

async function status() {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  const { quota, agents, unreadable } = await new Logs(home).scan();
  const now = Date.now();
  return [
    'CODEX QUOTA（已用）',
    ...(['5h', 'Week'].some(key => Object.hasOwn(quota, key))
      ? ['5h', 'Week'].filter(key => Object.hasOwn(quota, key)).map(key => '  ' + key.padEnd(5) + ' ' + quotaLabel(quota[key], now))
      : ['  暂无额度数据']),
    'SUBAGENTS (' + agents.length + ')',
    ...agents.flatMap(agent => [
      '  🐝 ' + clean(agent.profile) + ' · ' + clean(agent.title) + ' · 上下文 '
        + (agent.context === undefined ? '—' : agent.context + '%'),
      '     ' + clean(agent.activity)
    ]),
    ...(unreadable ? ['部分本地日志无法读取。'] : [])
  ].join('\n');
}

async function main() {
  if (!process.argv.includes('--hook')) {
    console.log(await status());
    return;
  }
  let input;
  try {
    process.stdin.setEncoding('utf8');
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    input = JSON.parse(raw).lastUserInput;
  } catch { /* unrelated input */ }
  if (typeof input !== 'string' || input.trim() !== '/codex-status') {
    console.log('{}');
    return;
  }
  const summary = await status().catch(() => '无法读取 Codex 本地日志。');
  // agy 1.5.20 panics on systemMessage.metadata in hook output.
  // errorMessage keeps the summary out of subsequent model context.
  console.log(JSON.stringify({
    terminationBehavior: 'terminate',
    injectSteps: [{ errorMessage: { userMessage: summary } }]
  }));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
