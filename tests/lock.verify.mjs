#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const modules = ['codex', 'dsh'].map(engine => new URL(`../plugins/${engine}-worker/lib/dir-lock.mjs`, import.meta.url).href);
const prelude = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
const [moduleUrl, root] = process.argv.slice(1);
const { withDirLock } = await import(moduleUrl);
const lock = join(root, 'nested', 'resource.lock');
const ownerPath = join(lock, 'owner.json');
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitFor = path => {
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(path)) {
    assert.ok(Date.now() < deadline, 'barrier timed out: ' + path);
    sleep(5);
  }
};
`;

function runChild(moduleUrl, root, source) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', prelude + source, moduleUrl, root], {
    encoding: 'utf8', timeout: 15000
  });
  assert.equal(result.status, 0, `${result.error || ''}\n${result.stdout}\n${result.stderr}`);
}

const children = new Set();
function startChild(moduleUrl, root, source) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', prelude + source, moduleUrl, root], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  children.add(child);
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  const done = new Promise(resolve => {
    child.on('error', error => { output += error.message; });
    child.on('close', code => {
      clearTimeout(timer);
      children.delete(child);
      resolve({ code, output });
    });
  });
  return { child, done };
}

async function waitFor(path) {
  const deadline = Date.now() + 10000;
  while (!existsSync(path)) {
    assert.ok(Date.now() < deadline, `barrier timed out: ${path}`);
    await delay(5);
  }
}

async function checkChildren(tasks) {
  const results = await Promise.all(tasks.map(task => task.done));
  for (const result of results) assert.equal(result.code, 0, result.output);
}

async function testConcurrency(root) {
  // Both independently installed modules contend on the same resource.
  const tasks = Array.from({ length: 6 }, (_, id) => startChild(modules[id % 2], root, `
    fs.writeFileSync(join(root, 'ready-${id}'), 'ready');
    waitFor(join(root, 'go'));
    for (let i = 0; i < 8; i++) {
      withDirLock(lock, () => {
        // Exclusive sentinel creation detects overlap independently of the lock.
        const sentinel = join(root, 'critical');
        const fd = fs.openSync(sentinel, 'wx');
        fs.appendFileSync(join(root, 'events'), 'enter ${id}\\n');
        sleep(8);
        fs.appendFileSync(join(root, 'events'), 'exit ${id}\\n');
        fs.closeSync(fd);
        fs.unlinkSync(sentinel);
      }, { timeoutMs: 10000, pollMs: 2 });
    }
  `));
  await Promise.all(tasks.map((_, id) => waitFor(join(root, `ready-${id}`))));
  writeFileSync(join(root, 'go'), 'go');
  await checkChildren(tasks);
  const events = readFileSync(join(root, 'events'), 'utf8').trim().split('\n');
  assert.equal(events.length, 96);
  for (let i = 0; i < events.length; i += 2) {
    assert.match(events[i], /^enter /);
    assert.equal(events[i + 1], events[i].replace('enter', 'exit'));
  }
  assert.equal(existsSync(join(root, 'nested', 'resource.lock')), false);
  console.log('[PASS] concurrent Codex/DSH children: 48 critical sections, zero overlaps');
}

async function testLongHolder(moduleUrl, root) {
  const holder = startChild(moduleUrl, root, `
    withDirLock(lock, () => {
      const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
      assert.equal(owner.pid, process.pid);
      assert.match(owner.token, /^[0-9a-f-]{36}$/);
      assert.ok(Math.abs(Date.now() - owner.createdAt) < 5000);
      // Simulate age beyond the old 60s threshold without a minute-long test.
      owner.at = owner.createdAt = Date.now() - 120000;
      fs.writeFileSync(ownerPath, JSON.stringify(owner));
      const old = new Date(Date.now() - 120000);
      fs.utimesSync(lock, old, old);
      fs.writeFileSync(join(root, 'held'), owner.token);
      waitFor(join(root, 'release'));
      assert.equal(JSON.parse(fs.readFileSync(ownerPath)).token, owner.token);
    });
  `);
  await waitFor(join(root, 'held'));
  const before = readFileSync(join(root, 'nested', 'resource.lock', 'owner.json'), 'utf8');
  runChild(moduleUrl, root, `
    const started = Date.now();
    assert.throws(() => withDirLock(lock, () => assert.fail('stolen lock'), {
      timeoutMs: 350, pollMs: 10
    }), err => /timed out/i.test(err.message) && err.message.includes(lock));
    assert.ok(Date.now() - started >= 350);
  `);
  assert.equal(readFileSync(join(root, 'nested', 'resource.lock', 'owner.json'), 'utf8'), before);
  writeFileSync(join(root, 'release'), 'release');
  await checkChildren([holder]);
  runChild(moduleUrl, root, `assert.equal(withDirLock(lock, () => 42), 42); assert.ok(!fs.existsSync(lock));`);
  console.log('[PASS] aged live holder survives 35 poll intervals; acquisition succeeds after release');
}

function testFailures(moduleUrl, root) {
  runChild(moduleUrl, root, `
    const failure = new Error('callback failure');
    assert.throws(() => withDirLock(lock, () => { throw failure; }), err => err === failure);
    assert.ok(!fs.existsSync(lock));
    const tokens = [];
    for (let i = 0; i < 2; i++) withDirLock(lock, () => tokens.push(JSON.parse(fs.readFileSync(ownerPath)).token));
    assert.notEqual(tokens[0], tokens[1]);
    for (const mode of ['mismatch', 'missing', 'malformed', 'unreadable']) {
      withDirLock(lock, () => {
        if (mode === 'mismatch') fs.writeFileSync(ownerPath, JSON.stringify({ token: 'new-owner' }));
        if (mode === 'missing') fs.unlinkSync(ownerPath);
        if (mode === 'malformed') fs.writeFileSync(ownerPath, '{');
        if (mode === 'unreadable') { fs.unlinkSync(ownerPath); fs.mkdirSync(ownerPath); }
      });
      assert.ok(fs.existsSync(lock), mode + ' ownership must preserve lock');
      if (mode === 'mismatch') assert.equal(JSON.parse(fs.readFileSync(ownerPath)).token, 'new-owner');
      fs.rmSync(lock, { recursive: true });
    }
    for (const orphan of [false, true]) {
      fs.mkdirSync(lock);
      if (!orphan) fs.writeFileSync(ownerPath, JSON.stringify({ pid: 99999999, token: 'old', createdAt: 0, at: 0 }));
      const before = orphan ? null : fs.readFileSync(ownerPath, 'utf8');
      const started = Date.now();
      assert.throws(() => withDirLock(lock, () => assert.fail('entered orphan lock'), { timeoutMs: 100, pollMs: 5 }),
        err => /timed out/i.test(err.message) && err.message.includes(lock));
      assert.ok(Date.now() - started >= 100);
      assert.ok(fs.existsSync(lock));
      if (!orphan) assert.equal(fs.readFileSync(ownerPath, 'utf8'), before);
      fs.rmSync(lock, { recursive: true });
    }
    // Deterministic fault injection stays inside this child, with real filesystem operations.
    const write = fs.writeFileSync;
    for (const mode of ['plain', 'foreign-owner', 'replacement']) {
      const failure = Object.assign(new Error('owner initialization failed'), { code: 'EEXIST' });
      fs.writeFileSync = (path, ...args) => {
        if (path !== ownerPath) return write(path, ...args);
        if (mode === 'replacement') {
          fs.renameSync(lock, lock + '.original');
          fs.mkdirSync(lock);
        }
        if (mode !== 'plain') write(ownerPath, JSON.stringify({ token: 'another-holder' }));
        throw failure;
      };
      syncBuiltinESMExports();
      try {
        assert.throws(() => withDirLock(lock, () => assert.fail('callback after init failure')),
          err => err === failure);
      } finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
      assert.equal(fs.existsSync(lock), mode !== 'plain');
      if (mode !== 'plain') assert.equal(JSON.parse(fs.readFileSync(ownerPath)).token, 'another-holder');
      fs.rmSync(lock, { recursive: true, force: true });
      fs.rmSync(lock + '.original', { recursive: true, force: true });
    }
    // A failed mkdir must not enter initialization or clean up the existing holder.
    fs.mkdirSync(lock);
    write(ownerPath, JSON.stringify({ token: 'existing-holder' }));
    fs.writeFileSync = () => assert.fail('must not initialize existing lock');
    syncBuiltinESMExports();
    try {
      assert.throws(() => withDirLock(lock, () => assert.fail('entered existing lock'), { timeoutMs: 0 }), /timed out/i);
      assert.equal(JSON.parse(fs.readFileSync(ownerPath)).token, 'existing-holder');
    } finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
    fs.rmSync(lock, { recursive: true });
  `);
  console.log('[PASS] exception release, unique tokens, ownership guards, orphan timeouts and initialization failures');
}

const root = mkdtempSync(join(tmpdir(), 'dir-lock-verify-'));
try {
  const concurrent = join(root, 'concurrent');
  mkdirSync(concurrent);
  await testConcurrency(concurrent);
  for (const [index, moduleUrl] of modules.entries()) {
    console.log(`Testing ${index === 0 ? 'Codex' : 'DSH'} plugin-local lock`);
    const dir = join(root, String(index));
    mkdirSync(dir);
    await testLongHolder(moduleUrl, dir);
    testFailures(moduleUrl, dir);
  }
  console.log('All directory lock checks passed.');
} finally {
  const remaining = [...children];
  await Promise.all(remaining.map(child => new Promise(resolve => {
    child.once('close', resolve);
    child.kill('SIGKILL');
  })));
  rmSync(root, { recursive: true, force: true });
}
