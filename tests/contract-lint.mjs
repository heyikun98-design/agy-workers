#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// These validators are pure: callers supply the document and manifest contents.
export function validateMetadata(document, plugin, directory) {
  const match = document.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error('Missing YAML frontmatter');
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^(name|disable-model-invocation):\s*(.*?)\s*$/);
    if (field) {
      if (Object.hasOwn(fields, field[1])) throw new Error(`Duplicate frontmatter ${field[1]}`);
      fields[field[1]] = field[2];
    }
  }
  if (fields.name !== directory || plugin.name !== directory) throw new Error('Skill name, plugin name and directory must match');
  if (fields['disable-model-invocation'] !== 'true') throw new Error('disable-model-invocation must be true');
}

export function validateArrayCodeBlocks(document) {
  const arrays = new Set();
  const lines = document.split(/\r?\n/);
  let fence = null;
  for (const line of lines) {
    if (!fence) {
      const open = line.match(/^ {0,3}(`{3,}|~{3,})([^`]*)$/);
      if (open) fence = { mark: open[1][0], length: open[1].length, language: open[2].trim().split(/\s+/)[0], body: '' };
    } else {
      const close = line.match(/^ {0,3}(`+|~+)\s*$/);
      if (close && close[1][0] === fence.mark && close[1].length >= fence.length) {
        for (const [, variable] of fence.body.matchAll(/\b(CDX|DSH)=\(/g)) {
          if (fence.language !== 'bash') throw new Error('Array code blocks must be labeled bash');
          arrays.add(variable);
        }
        fence = null;
      } else fence.body += `${line}\n`;
    }
  }
  if (fence && /\b(?:CDX|DSH)=\(/.test(fence.body)) throw new Error('Unclosed array code block');
  return arrays;
}

function validateDispatchReference(doc, reference, variable) {
  assert.match(doc, /\[[^\]\n]+\]\(references\/dispatch\.md\)/, 'Missing link to references/dispatch.md');
  assert.ok(validateArrayCodeBlocks(reference).has(variable), 'Missing Bash example for ' + variable + ' in references/dispatch.md');
}

export function validateRejection(result, expected) {
  if (result.error) throw result.error;
  if (result.status === null || result.status === 0) throw new Error('Command did not exit with an error');
  if (!expected.test(result.stderr + result.stdout)) throw new Error(`Expected rejection ${expected}; got: ${result.stderr}${result.stdout}`);
}

export function runContractLint() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const name of ['codex-worker', 'dsh-worker']) {
    const dir = join(root, 'plugins', name);
    const doc = readFileSync(join(dir, 'skills', name, 'SKILL.md'), 'utf8');
    const plugin = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'));
    validateMetadata(doc, plugin, name);
    validateArrayCodeBlocks(doc);
    const reference = readFileSync(join(dir, 'skills', name, 'references', 'dispatch.md'), 'utf8');
    validateDispatchReference(doc, reference, name === 'codex-worker' ? 'CDX' : 'DSH');
  }
  const hubDir = join(root, 'plugins', 'workers-hub');
  const hubPlugin = JSON.parse(readFileSync(join(hubDir, 'plugin.json'), 'utf8'));
  assert.equal(hubPlugin.name, 'workers-hub');
  assert.equal(hubPlugin.logo, 'assets/logo.svg');
  assert.ok(statSync(join(hubDir, hubPlugin.logo)).isFile(), 'Workers Hub logo must be a file');
  const hubSidecar = JSON.parse(readFileSync(join(hubDir, 'sidecars', 'hub', 'sidecar.json'), 'utf8'));
  assert.equal(hubSidecar.has_web_ui, true);

  const good = '---\nname: sample\ndisable-model-invocation: true\n---\n';
  validateMetadata(good, { name: 'sample' }, 'sample');
  for (const bad of [good.replace('name: sample', 'name: wrong'), good.replace('true', 'false'), good.replace('true', '"true"'), good.replace('name: sample', 'name: sample\nname: wrong'), 'no frontmatter']) {
    assert.throws(() => validateMetadata(bad, { name: 'sample' }, 'sample'));
  }
  assert.throws(() => validateMetadata(good, { name: 'wrong' }, 'sample'));
  assert.throws(() => validateMetadata(good, { name: 'sample' }, 'other'));
  for (const variable of ['CDX', 'DSH']) {
    const link = '[dispatch](references/dispatch.md)';
    const example = '```bash\n' + variable + '=(node test)\n```';
    validateDispatchReference(link, example, variable);
    assert.throws(() => validateDispatchReference('[dispatch](missing.md)', example, variable), /Missing link/);
    assert.throws(() => validateDispatchReference(link, '', variable), /Missing Bash example/);
    assert.throws(() => validateDispatchReference(link, example.replace(variable, variable === 'CDX' ? 'DSH' : 'CDX'), variable), /Missing Bash example/);
    assert.throws(() => validateDispatchReference(link, example.replace('bash', 'sh'), variable), /labeled bash/);
    for (const language of ['sh', 'dash', '', 'text']) assert.throws(() => validateArrayCodeBlocks('```' + language + '\n' + variable + '=(node test)\n```'));
    assert.throws(() => validateArrayCodeBlocks('```bash\n' + variable + '=(node test)'));
  }
  assert.throws(() => validateRejection({ status: 0, stdout: '', stderr: '' }, /bad/));
  assert.throws(() => validateRejection({ status: 1, stdout: '', stderr: 'wrong' }, /bad/));

  const tmp = mkdtempSync(join(tmpdir(), 'worker-contract-'));
  try {
    const marker = join(tmp, 'model-called');
    const fake = join(tmp, 'fake-worker');
    writeFileSync(fake, `#!/bin/sh\ntouch "$CONTRACT_MARKER"\nexit 0\n`);
    chmodSync(fake, 0o755);
    const env = { ...process.env, CODEX_HOME: join(tmp, 'codex'), DSH_HOME: join(tmp, 'dsh'), CODEX_BIN: fake, DSH_BIN: fake, CONTRACT_MARKER: marker };
    for (const engine of ['codex', 'dsh']) {
      const script = join(root, 'plugins', `${engine}-worker`, 'bin', `${engine}-dispatch.mjs`);
      const run = (args) => spawnSync(process.execPath, [script, ...args], { cwd: tmp, env, input: 'test prompt\n', encoding: 'utf8', timeout: 10000 });
      const cases = engine === 'codex'
        ? [[['--profile', 'invalid'], /Unsupported Codex profile/i], [['--reasoning-effort', 'invalid'], /Unsupported reasoning effort/i]]
        : [[['--tier', 'invalid'], /Unsupported tier/i], [['--effort', 'invalid'], /Unsupported effort/i]];
      cases.push([['--unknown-contract-option'], /Unknown option/i]);
      for (const [args, expected] of cases) validateRejection(run(['single', ...args, '-']), expected);
      const help = run(['swarm', 'verify', '--help']);
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /--approve-manual/);
      for (const option of ['--contract', '--check', '--worker', '--supersedes', '--verifier', '--decision']) validateRejection(run(['swarm', 'verify', option]), /value/i);
      const init = run(['swarm', 'init', '--cwd', tmp, '--title', 'contract test']);
      assert.equal(init.status, 0, init.stderr || String(init.error));
      const id = init.stdout.match(/(?:Initialized (?:Codex|DSH) swarm):\s*(\S+)/i)?.[1];
      assert.ok(id, init.stdout);
      const unknown = run(['swarm', 'verify', '--swarm', id, '--check', 'missing']);
      assert.equal(unknown.status, 2); assert.match(unknown.stderr, /ERR_UNKNOWN_CHECK/);
      validateRejection(run(['swarm', 'land', '--swarm', id, '--name', 'worker', '--kill']), /--kill requires --apply/);
    }
    assert.equal(existsSync(marker), false, 'External worker must not be invoked');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log('[PASS] worker skill and CLI contracts (including negative cases), Workers Hub manifest and assets');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runContractLint();
