import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Bind both explicitly declared inputs, including their roles and byte lengths.
export function subjectDigest({ sample, baseline }) {
  const hash = createHash('sha256');
  for (const [role, path] of [['sample', sample], ['baseline', baseline]]) {
    const bytes = readFileSync(path);
    hash.update(`${role}:${bytes.length}:`).update(bytes);
  }
  return hash.digest('hex');
}

export function runCheck({ check, sample, baseline, counters }) {
  if (counters) counters[check] = (counters[check] || 0) + 1;
  try {
    if (!['schema', 'continuity', 'replay'].includes(check)) throw new Error(`Unknown check: ${check}`);
    const expected = JSON.parse(readFileSync(baseline, 'utf8'));
    const raw = readFileSync(sample, 'utf8');
    const lines = raw.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    const frames = lines.map((line, i) => {
      try { return JSON.parse(line); } catch { throw new Error(`Invalid JSON at line ${i + 1}`); }
    });
    if (check === 'schema') {
      if (!frames.length) throw new Error('No frames');
      for (const [i, frame] of frames.entries()) {
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error(`Invalid object at line ${i + 1}`);
        for (const [key, type] of Object.entries(expected.fields)) {
          const valid = type === 'integer' ? Number.isSafeInteger(frame[key]) : typeof frame[key] === type;
          if (!valid) throw new Error(`Invalid ${key} at line ${i + 1}`);
        }
        if (frame.encoding !== expected.encoding) throw new Error(`Invalid encoding at line ${i + 1}`);
      }
    } else if (check === 'continuity') {
      if (frames.length !== expected.frameCount) throw new Error(`Frame count ${frames.length}, expected ${expected.frameCount}`);
      for (const [i, frame] of frames.entries()) {
        if (frame?.frameIndex !== expected.firstFrameIndex + i || frame?.timestampMs !== expected.firstTimestampMs + i * expected.timestampStepMs || expected.timestampStepMs <= 0) throw new Error(`Discontinuity at frame ${i}`);
      }
    } else {
      if (frames.length !== expected.frameCount || expected.decodedFrames.length !== expected.frameCount) throw new Error(`Frame count ${frames.length}, expected ${expected.frameCount}`);
      for (const [i, frame] of frames.entries()) {
        const payload = frame?.payloadBase64;
        if (typeof payload !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload) || !Buffer.from(payload, 'base64').equals(Buffer.from(expected.decodedFrames[i], 'utf8'))) {
          return { check, status: 'fail', frameIndex: frame?.frameIndex ?? i, message: `Decoded content mismatch at frame ${frame?.frameIndex ?? i}` };
        }
      }
    }
    return { check, status: 'pass', message: `${check} passed` };
  } catch (error) {
    return { check, status: 'fail', message: error.message };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--check', '--sample', '--baseline'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--') || opts[args[i].slice(2)]) {
      console.log(JSON.stringify({ status: 'fail', message: 'Usage: --check <id> --sample <path> --baseline <path>' }));
      process.exit(1);
    }
    opts[args[i].slice(2)] = args[i + 1];
  }
  const result = runCheck(opts);
  console.log(JSON.stringify(result));
  if (result.status !== 'pass') process.exitCode = 1;
}
