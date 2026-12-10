import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Crash locks require manual recovery after confirming no active holder remains.
export function withDirLock(lockPath, fn, { timeoutMs = 15000, pollMs = 50 } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const ownerToken = randomUUID();
  const started = Date.now();
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      mkdirSync(lockPath);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) throw new Error(`Timed out waiting for lock: ${lockPath}`);
      Atomics.wait(sleeper, 0, 0, Math.min(pollMs, remaining));
    }
  }

  const ownerPath = join(lockPath, 'owner.json');
  const created = lstatSync(lockPath);
  try {
    writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, token: ownerToken, createdAt: Date.now() }), { flag: 'wx' });
  } catch (err) {
    // Only clean up our newly created directory, never a replacement holder.
    try {
      const current = lstatSync(lockPath);
      let token;
      try { token = JSON.parse(readFileSync(ownerPath, 'utf8')).token; }
      catch (readError) { if (readError.code !== 'ENOENT') throw readError; }
      if (current.dev === created.dev && current.ino === created.ino && (token === undefined || token === ownerToken)) {
        rmSync(lockPath, { recursive: true, force: true });
      }
    } catch { /* Uncertain ownership: preserve the lock and the initialization error. */ }
    throw err;
  }

  try { return fn(); }
  finally {
    let owner;
    try { owner = JSON.parse(readFileSync(ownerPath, 'utf8')); }
    catch { /* Missing or unreadable ownership must fail closed. */ }
    if (owner?.token === ownerToken) rmSync(lockPath, { recursive: true, force: true });
  }
}
