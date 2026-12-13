import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  agentRunnerBuildInfoPath,
  buildAgentRunner,
  isAgentRunnerDistStale,
} from '../src/agent-runner-build.js';

let root: string;

function writeAt(rel: string, seconds: number, content = ''): string {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.utimesSync(file, seconds, seconds);
  return file;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-build-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('isAgentRunnerDistStale', () => {
  test('never built (no .tsbuildinfo) is stale', () => {
    writeAt('src/index.ts', 1000);
    writeAt('dist/index.js', 2000);
    expect(isAgentRunnerDistStale(root)).toBe(true);
  });

  test('judges by .tsbuildinfo, not dist/index.js', () => {
    // tsc incremental only rewrote the changed module; index.js stayed old.
    writeAt('dist/index.js', 1000);
    writeAt('src/index.ts', 900);
    writeAt('src/other.ts', 1500);
    writeAt('dist/.tsbuildinfo', 1600);
    expect(isAgentRunnerDistStale(root)).toBe(false);
  });

  test('a source newer than the last build is stale, nested dirs included', () => {
    writeAt('dist/.tsbuildinfo', 1600);
    writeAt('src/index.ts', 900);
    writeAt('src/nested/deep.ts', 1700);
    expect(isAgentRunnerDistStale(root)).toBe(true);
  });

  test('non-ts files and package/tsconfig changes', () => {
    writeAt('dist/.tsbuildinfo', 1600);
    writeAt('src/index.ts', 900);
    writeAt('src/notes.md', 1700);
    expect(isAgentRunnerDistStale(root)).toBe(false);
    writeAt('tsconfig.json', 1700, '{}');
    expect(isAgentRunnerDistStale(root)).toBe(true);
  });
});

describe('buildAgentRunner', () => {
  test('success stamps .tsbuildinfo so a touched-but-unchanged source stops being stale', async () => {
    writeAt('src/index.ts', 1700); // touched after the last build
    writeAt('dist/.tsbuildinfo', 1600);
    expect(isAgentRunnerDistStale(root)).toBe(true);
    // tsc finds nothing to emit and writes no file.
    await buildAgentRunner(root, async () => {});
    expect(isAgentRunnerDistStale(root)).toBe(false);
  });

  test('concurrent callers share one build', async () => {
    writeAt('dist/.tsbuildinfo', 1600);
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = async () => {
      runs += 1;
      await gate;
    };
    const a = buildAgentRunner(root, run);
    const b = buildAgentRunner(root, run);
    release();
    await Promise.all([a, b]);
    expect(runs).toBe(1);
    // The next call after completion runs again.
    await buildAgentRunner(root, run);
    expect(runs).toBe(2);
  });

  test('failure rejects and leaves .tsbuildinfo untouched', async () => {
    const info = writeAt('dist/.tsbuildinfo', 1600);
    await expect(
      buildAgentRunner(root, async () => {
        throw new Error('tsc failed');
      }),
    ).rejects.toThrow('tsc failed');
    expect(fs.statSync(info).mtimeMs).toBe(1600_000);
    expect(agentRunnerBuildInfoPath(root)).toBe(info);
  });

  test('does not block the event loop while building', async () => {
    writeAt('dist/.tsbuildinfo', 1600);
    let ticked = false;
    const build = buildAgentRunner(
      root,
      () => new Promise((resolve) => setTimeout(resolve, 50)),
    );
    setTimeout(() => {
      ticked = true;
    }, 10);
    await build;
    expect(ticked).toBe(true);
  });
});
