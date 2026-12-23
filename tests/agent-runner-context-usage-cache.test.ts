import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SDKControlGetContextUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import {
  buildContextUsageFingerprint,
  contextUsageCachePath,
  readContextUsageCache,
  writeContextUsageCache,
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
    rules: { status: 'mounted', fileCount: 1, runtimePath: path.join(dir, 'rules') },
    skills: { sources: [], manifestHash: 'skills-v1', selectedSkillIds: ['s1', 's2'] },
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
  it('reuses cached contextUsage when fingerprint matches and misses on change', () => {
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
      model: 'claude-opus-5-6[1m]',
      initMessage: init,
      contextAuditBase: base,
      promptAudit: { totalBytes: 100, files: [{ id: 'base', bytes: 100, hash: 'h1' }] },
      attachmentPassDisabled: false,
    });

    const usage = sampleUsage();
    expect(readContextUsageCache(transcriptDir, 'sess_1', fp1)).toBeNull();

    writeContextUsageCache(transcriptDir, 'sess_1', fp1, usage);
    expect(readContextUsageCache(transcriptDir, 'sess_1', fp1)).toEqual(usage);

    // Order-insensitive arrays keep the same fingerprint
    const fpReordered = buildContextUsageFingerprint({
      model: 'claude-opus-5-6[1m]',
      initMessage: { ...init, tools: ['Read', 'Bash'] },
      contextAuditBase: { ...base, skills: { ...base.skills, selectedSkillIds: ['s2', 's1'] } },
      promptAudit: { totalBytes: 100, files: [{ id: 'base', bytes: 100, hash: 'h1' }] },
      attachmentPassDisabled: false,
    });
    expect(fpReordered).toBe(fp1);

    // Editing CLAUDE.md invalidates the fingerprint
    writeFileSync(path.join(dir, 'CLAUDE.md'), '# hello world\n');
    const fpChangedMd = buildContextUsageFingerprint({
      model: 'claude-opus-5-6[1m]',
      initMessage: init,
      contextAuditBase: base,
      promptAudit: { totalBytes: 100, files: [{ id: 'base', bytes: 100, hash: 'h1' }] },
      attachmentPassDisabled: false,
    });
    expect(fpChangedMd).not.toBe(fp1);
    expect(readContextUsageCache(transcriptDir, 'sess_1', fpChangedMd)).toBeNull();
  });

  it('rejects unsafe session ids and invalid/corrupt cache files', () => {
    const dir = makeDir('ctx-cache-bad-');
    expect(contextUsageCachePath(dir, '../escape')).toBeUndefined();
    expect(readContextUsageCache(dir, '../escape', 'fp')).toBeNull();

    // Invalid maxTokens is not persisted
    writeContextUsageCache(dir, 'sess_bad', 'fp', sampleUsage(0));
    expect(readContextUsageCache(dir, 'sess_bad', 'fp')).toBeNull();

    // Corrupt JSON returns null
    const file = contextUsageCachePath(dir, 'sess_corrupt')!;
    writeFileSync(file, '{not json');
    expect(readContextUsageCache(dir, 'sess_corrupt', 'fp')).toBeNull();

    // Verify written mode is valid JSON with schemaVersion 1
    writeContextUsageCache(dir, 'sess_ok', 'fp', sampleUsage());
    const stored = JSON.parse(readFileSync(contextUsageCachePath(dir, 'sess_ok')!, 'utf8'));
    expect(stored.schemaVersion).toBe(1);
    expect(stored.sessionId).toBe('sess_ok');
  });
});
