import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SDKControlGetContextUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import {
  buildContextUsageFingerprint,
  loadStartupAudit,
} from '../container/agent-runner/src/context-usage-cache.js';
import type { ClaudeContextAudit } from '../container/agent-runner/src/stream-event.types.js';

const tempDirs: string[] = [];
function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function sampleBaseAudit(dir: string): ClaudeContextAudit {
  return {
    executionMode: 'host',
    cwd: dir,
    claudeMd: { status: 'mounted', runtimePath: path.join(dir, 'CLAUDE.md') },
    rules: {
      status: 'mounted',
      fileCount: 1,
      runtimePath: path.join(dir, 'rules'),
    },
    skills: {
      sources: [],
      manifestHash: 'skills-v1',
      selectedSkillIds: ['s1', 's2'],
    },
    mcp: { manifestHash: 'mcp-v1', serverIds: ['email'] },
    happyclawPrompt: { totalBytes: 100, files: [] },
    warnings: [],
  };
}

function sampleUsage(maxTokens = 1_000_000): SDKControlGetContextUsageResponse {
  return {
    categories: [],
    totalTokens: 120_000,
    maxTokens,
    rawMaxTokens: maxTokens,
    percentage: 12,
    gridRows: [],
    model: 'claude-opus-5-6[1m]',
    memoryFiles: [],
    mcpTools: [],
    agents: [],
    isAutoCompactEnabled: true,
    apiUsage: null,
  } as unknown as SDKControlGetContextUsageResponse;
}

describe('context-usage-cache', () => {
  it('reuses the startup budget when fingerprint matches and misses on change', async () => {
    const dir = makeDir('ctx-cache-');
    const transcriptDir = path.join(dir, 'transcripts');
    const rulesDir = path.join(dir, 'rules');
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(path.join(dir, 'CLAUDE.md'), '# hello\n');
    writeFileSync(path.join(rulesDir, 'a.md'), 'rule a\n');

    const base = sampleBaseAudit(dir);
    const init = {
      model: 'claude-opus-5-6[1m]',
      claude_code_version: '2.1.354',
      tools: ['Bash', 'Read'],
      skills: ['sample-skill'],
      mcp_servers: [{ name: 'email', status: 'connected' }],
      plugins: [{ name: 'statusline', path: '/p/statusline' }],
    };
    const fp1 = buildContextUsageFingerprint({
      workspace: 'a',
      model: 'claude-opus-5-6[1m]',
      initMessage: init,
      contextAuditBase: base,
      promptAudit: {
        totalBytes: 100,
        files: [{ id: 'base', bytes: 100, hash: 'h1' }],
      },
      attachmentPassDisabled: false,
    });

    const usage = sampleUsage();
    const probe = async () => usage;
    expect((await loadStartupAudit(transcriptDir, fp1, probe)).live).toBe(
      usage,
    );
    expect((await loadStartupAudit(transcriptDir, fp1, probe)).cached).toEqual({
      startupTokens: 0,
      maxTokens: usage.maxTokens,
    });
    // Order-insensitive arrays keep the same fingerprint
    const fpReordered = buildContextUsageFingerprint({
      workspace: 'a',
      model: 'claude-opus-5-6[1m]',
      initMessage: { ...init, tools: ['Read', 'Bash'] },
      contextAuditBase: {
        ...base,
        skills: { ...base.skills, selectedSkillIds: ['s2', 's1'] },
      },
      promptAudit: {
        totalBytes: 100,
        files: [{ id: 'base', bytes: 100, hash: 'h1' }],
      },
      attachmentPassDisabled: false,
    });
    expect(fpReordered).toBe(fp1);

    // Editing CLAUDE.md invalidates the fingerprint
    writeFileSync(path.join(dir, 'CLAUDE.md'), '# hello world\n');
    const fpChangedMd = buildContextUsageFingerprint({
      workspace: 'a',
      model: 'claude-opus-5-6[1m]',
      initMessage: init,
      contextAuditBase: base,
      promptAudit: {
        totalBytes: 100,
        files: [{ id: 'base', bytes: 100, hash: 'h1' }],
      },
      attachmentPassDisabled: false,
    });
    expect(fpChangedMd).not.toBe(fp1);
    expect(
      (await loadStartupAudit(transcriptDir, fpChangedMd, probe)).live,
    ).toBe(usage);
  });
  it('shares only a static budget across simultaneous starts, never between directories', async () => {
    const dir = makeDir('audit-'),
      fp = 'a'.repeat(64);
    let calls = 0;
    const probe = async () => {
      calls++;
      return sampleUsage();
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => loadStartupAudit(dir, fp, probe)),
    );
    expect(calls).toBe(1);
    expect(results.filter((x) => x.cached)).toHaveLength(4);
    const file = path.join(dir, `.happyclaw-context-${fp}.json`);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    expect(Object.keys(stored).sort()).toEqual([
      'cachedAt',
      'fingerprint',
      'maxTokens',
      'schemaVersion',
      'startupTokens',
    ]);
    await loadStartupAudit(makeDir('other-'), fp, probe);
    expect(calls).toBe(2);
    await loadStartupAudit(dir, fp, probe, true);
    expect(calls).toBe(3);
    writeFileSync(file, JSON.stringify({ ...stored, cachedAt: 0 }));
    await loadStartupAudit(dir, fp, probe);
    expect(calls).toBe(4);
    writeFileSync(file, '{');
    await loadStartupAudit(dir, fp, probe);
    expect(calls).toBe(5);
  });
  it('does not seed from resumed sessions, failed or invalid probes', async () => {
    const dir = makeDir('audit-'),
      fp = 'b'.repeat(64);
    await loadStartupAudit(dir, fp, async () => sampleUsage(), false, false);
    await expect(
      loadStartupAudit(dir, fp, async () => {
        throw Error('offline');
      }),
    ).rejects.toThrow('offline');
    await loadStartupAudit(dir, fp, async () => sampleUsage(0));
    expect(
      (await loadStartupAudit(dir, fp, async () => sampleUsage())).live,
    ).toBeDefined();
  });
});
