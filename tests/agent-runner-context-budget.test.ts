import type { SDKControlGetContextUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, test, vi } from 'vitest';

import {
  assessContextBudget,
  calculateStaticStartupTokens,
  readStartupContextUsage,
} from '../container/agent-runner/src/context-budget.js';

function usage(
  startupTokens: number,
  maxTokens = 200_000,
  totalTokens = startupTokens,
): SDKControlGetContextUsageResponse {
  return {
    categories: [],
    totalTokens,
    maxTokens,
    rawMaxTokens: maxTokens,
    percentage: (totalTokens / maxTokens) * 100,
    gridRows: [],
    model: 'test-model',
    memoryFiles: [],
    mcpTools: [],
    systemPromptSections: [{ name: 'HappyClaw', tokens: startupTokens }],
    agents: [],
    isAutoCompactEnabled: true,
    apiUsage: null,
  };
}

describe('startup context budget', () => {
  test('counts static sources but excludes conversation history', () => {
    const value = usage(20_000, 200_000, 170_000);
    value.memoryFiles.push({ path: 'CLAUDE.md', type: 'project', tokens: 500 });
    value.skills = {
      totalSkills: 1,
      includedSkills: 1,
      tokens: 1_000,
      skillFrontmatter: [],
    };

    expect(calculateStaticStartupTokens(value)).toBe(21_500);
    expect(assessContextBudget(value).status).toBe('ok');
  });

  test('uses min(50k, 25%) warning and min(100k, 40%) hard limits', () => {
    const soft = assessContextBudget(usage(50_000));
    expect(soft).toMatchObject({
      status: 'warning',
      warningThreshold: 50_000,
      hardThreshold: 80_000,
    });

    const hard = assessContextBudget(usage(80_000));
    expect(hard).toMatchObject({
      status: 'hard_exceeded',
      warningThreshold: 50_000,
      hardThreshold: 80_000,
    });
  });

  test('scales thresholds for small windows and degrades safely without usage', () => {
    expect(assessContextBudget(usage(10_000, 32_000))).toMatchObject({
      status: 'warning',
      warningThreshold: 8_000,
      hardThreshold: 12_800,
    });
    expect(assessContextBudget(undefined)).toMatchObject({
      status: 'unavailable',
      warning: expect.any(String),
    });
  });
});

describe('reading the startup context usage', () => {
  /** `summary` answers with the estimate, `full` with the count. */
  function reader(estimate: number, counted: number | Error) {
    return vi.fn(async (detail: 'summary' | 'full') => {
      if (detail === 'summary') return usage(estimate);
      if (counted instanceof Error) throw counted;
      return usage(counted);
    });
  }

  test('an estimate well below the limits is not counted upstream', async () => {
    const read = reader(34_999, 90_000);
    const result = await readStartupContextUsage(read);

    expect(read.mock.calls).toEqual([['summary']]);
    expect(result.estimated).toBe(true);
    expect(assessContextBudget(result.usage, result.estimated).status).toBe(
      'ok',
    );
  });

  test('an estimate near the warning limit is counted once and the count decides', async () => {
    // Under the warning limit by the estimate, over the hard limit in fact.
    const low = reader(35_000, 85_000);
    const lowResult = await readStartupContextUsage(low);
    expect(low.mock.calls).toEqual([['summary'], ['full']]);
    expect(
      assessContextBudget(lowResult.usage, lowResult.estimated),
    ).toMatchObject({ status: 'hard_exceeded', startupTokens: 85_000 });

    // Over the hard limit by the estimate, fine in fact.
    const high = await readStartupContextUsage(reader(90_000, 45_000));
    expect(assessContextBudget(high.usage, high.estimated)).toMatchObject({
      status: 'ok',
      startupTokens: 45_000,
    });
  });

  test('an estimate that could not be counted warns but never stops the turn', async () => {
    const error = new Error('timed out');
    const result = await readStartupContextUsage(reader(90_000, error));

    expect(result).toMatchObject({ estimated: true, recheckError: error });
    expect(assessContextBudget(result.usage, result.estimated)).toMatchObject({
      status: 'warning',
      startupTokens: 90_000,
      warning: expect.stringContaining('exceeds warning limit'),
    });
  });

  test('a failed estimate is reported to the caller', async () => {
    await expect(
      readStartupContextUsage(() => Promise.reject(new Error('closed'))),
    ).rejects.toThrow('closed');
  });
});
