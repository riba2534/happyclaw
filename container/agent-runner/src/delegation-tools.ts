/**
 * Agent tools for multi-task mode (多任务模式).
 *
 * A conversation of a multi-task workspace hands a sizeable task to a worker
 * session (`work_delegate`), lists what it handed over (`work_delegations`),
 * stops one (`work_stop`) or passes the user's answer on (`work_followup`).
 * The worker's reports come back to it as `<work_report>` inputs.
 *
 * Requests go through the work item IPC like the team tools. The host takes
 * the caller from the IPC directory and rechecks every rule; the schemas
 * only catch obvious mistakes before anything is sent.
 */

import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { strict } from './automation-tools.js';
import { workSender, type WorkIpcCall } from './work-tools.js';
import {
  DELEGATE_CONTEXT_CHAR_LIMIT,
  DELEGATE_FILES_LIMIT,
  DELEGATE_FOLLOWUP_CHAR_LIMIT,
  DELEGATE_MODEL_CHAR_LIMIT,
  DELEGATE_TASK_CHAR_LIMIT,
  WORK_TITLE_CHAR_LIMIT,
  type DelegatedWorkSummary,
  type WorkDelegateResult,
  type WorkFollowupResult,
  type WorkStage,
} from './work-items.js';

/** Delegating creates a work item and a worker session. */
const DELEGATE_TIMEOUT_MS = 60_000;

const STAGE_LABELS: Record<WorkStage, string> = {
  answer: '等用户回答',
  blocked: '受阻',
  failed: '失败',
  approval: '等批准',
  working: '进行中',
  idle: '空闲',
  ended: '已结束',
};

/** What becomes of a follow-up, by how it reached the worker. */
const FOLLOWUP_DELIVERY: Record<WorkFollowupResult['delivery'], string> = {
  steered: '会中断它当前这一轮，让它先处理这条',
  started: '它现在就处理',
  queued: '排在它当前这一轮之后',
  waiting: '它在等模型用量上限重置，重置后处理',
};

function describeDelegation(item: DelegatedWorkSummary): string {
  const parts = [
    `#${item.seq} ${item.title}`,
    `id: ${item.workItemId}`,
    STAGE_LABELS[item.stage] ?? item.stage,
    `最近回报: ${item.lastReport ?? '无'}`,
    `派出于 ${item.createdAt}`,
  ];
  if (item.model || item.effort) {
    const spec = [item.model, item.effort ? `effort=${item.effort}` : null]
      .filter(Boolean)
      .join(' / ');
    parts.push(`模型: ${spec}`);
  }
  if (item.lastSummary) parts.push(`摘要: ${item.lastSummary}`);
  return `- ${parts.join(' · ')}`;
}

const itemSchema = z.string().trim().min(1).describe('任务编号（如 #3）或 id');

/**
 * The delegating session's tools. `currentInputTurnId` is read when the
 * request is written, as the automation tools do: the host admits a
 * delegation only from the owner's own turn, judged by the input it names.
 */
export function createDelegationTools(
  call: WorkIpcCall,
  currentInputTurnId: () => string | null | undefined,
): SdkMcpToolDefinition<any>[] {
  const send = workSender(call, (type) =>
    type === 'work_delegations'
      ? '等待宿主响应超时，请稍后再试。'
      : `等待宿主确认超时：${type} 可能已经生效。先用 work_delegations 核实，不要直接重试。`,
  );

  return [
    tool(
      'work_delegate',
      `将跨轮长耗时任务交给独立后台 Worker 会话执行，派完即可结束本轮（结果以 <work_report> 回流，勿轮询）。
Worker 看不到本会话上下文且与你共用工作目录：请确保 task 自足，多个 Worker 并行改文件时在 task 里划分互不重叠的文件范围。
model、effort 一般不填，Worker 沿用当前会话的模型和档位；只有用户指定，或任务明显更适合另一个模型（批量机械改写用更快的、难题用更强的）时才填。只能选当前会话连接里的模型，不确定有哪些就先不填；填错时宿主会列出可选的。
宿主拒绝时按返回说明处理。`,
      strict({
        title: z
          .string()
          .trim()
          .min(1)
          .max(WORK_TITLE_CHAR_LIMIT)
          .describe(
            `简短标题，给用户和任务列表看，最多 ${WORK_TITLE_CHAR_LIMIT} 字`,
          ),
        task: z
          .string()
          .trim()
          .min(1)
          .max(DELEGATE_TASK_CHAR_LIMIT)
          .describe(
            `交给 Worker 的完整说明：要做什么、约束、完成标准和要交回的结果，最多 ${DELEGATE_TASK_CHAR_LIMIT} 字`,
          ),
        context: z
          .string()
          .trim()
          .max(DELEGATE_CONTEXT_CHAR_LIMIT)
          .optional()
          .describe(
            `Worker 需要的对话背景：用户的偏好、已经确认的决定、相关结论，最多 ${DELEGATE_CONTEXT_CHAR_LIMIT} 字`,
          ),
        files: z
          .array(z.string().trim().min(1))
          .max(DELEGATE_FILES_LIMIT)
          .optional()
          .describe(
            `Worker 需要阅读或可以修改的文件，相对工作目录的路径，最多 ${DELEGATE_FILES_LIMIT} 个`,
          ),
        model: z
          .string()
          .trim()
          .min(1)
          .max(DELEGATE_MODEL_CHAR_LIMIT)
          .optional()
          .describe(
            'Worker 使用的模型 id，只能是当前会话连接里的模型；不填则沿用当前会话的模型',
          ),
        effort: z
          .string()
          .trim()
          .min(1)
          .max(DELEGATE_MODEL_CHAR_LIMIT)
          .optional()
          .describe(
            'Worker 的推理档位（如 low、medium、high）；不填时，没有换模型就沿用当前会话的档位，换了模型则用智能体设定的档位，没有设定或该模型不支持时用模型默认',
          ),
      }),
      async ({ title, task, context, files, model, effort }) =>
        send<WorkDelegateResult>(
          'work_delegate',
          {
            title,
            task,
            ...(context ? { context } : {}),
            ...(files?.length ? { files } : {}),
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            inputTurnId: currentInputTurnId() || null,
          },
          ({
            seq,
            workItemId,
            model: resolvedModel,
            effort: resolvedEffort,
          }) => {
            const shownModel = resolvedModel ?? model;
            const shownEffort = resolvedEffort ?? effort;
            const modelNote = [
              shownModel ? `模型 ${shownModel}` : null,
              shownEffort ? `档位 ${shownEffort}` : null,
            ]
              .filter(Boolean)
              .join('，');
            return `已派出 #${seq}「${title}」（id: ${workItemId}${modelNote ? `，${modelNote}` : ''}）。结果会作为 <work_report> 输入自动回到本会话，不要等待或轮询。简短告诉用户已交给后台，然后结束本轮。`;
          },
          DELEGATE_TIMEOUT_MS,
        ),
    ),

    tool(
      'work_delegations',
      '列出本会话派出、还没结束的后台任务：编号、标题、阶段、最近一次回报。用户问后台进展时使用；派出后不要用它轮询。',
      strict({}),
      async () =>
        send<DelegatedWorkSummary[]>('work_delegations', {}, (items) =>
          items.length
            ? items.map(describeDelegation).join('\n')
            : '本会话没有进行中的后台任务。',
        ),
    ),

    tool(
      'work_stop',
      '停止本会话派出的一个后台任务，只在用户要求停止时使用。停止后这个任务不会再有回报；直接告诉用户已停止。',
      strict({ item: itemSchema }),
      async ({ item }) =>
        send(
          'work_stop',
          { item },
          () => `已停止 ${item}，它不会再有回报。告诉用户已停止。`,
        ),
    ),

    tool(
      'work_followup',
      '把用户的回答、更正或补充要求转给一个进行中的后台任务，作为 Worker 的下一条输入。Worker 报告 blocked 等回答时，用它转达用户的回答。默认排在 Worker 当前这一轮之后；改了范围或方向、Worker 不应再按旧要求做下去时设 steer=true，中断它当前这一轮，让它先读到这条。',
      strict({
        item: itemSchema,
        message: z
          .string()
          .trim()
          .min(1)
          .max(DELEGATE_FOLLOWUP_CHAR_LIMIT)
          .describe(
            `转给 Worker 的内容，写成自足的一段话，最多 ${DELEGATE_FOLLOWUP_CHAR_LIMIT} 字`,
          ),
        steer: z
          .boolean()
          .optional()
          .describe(
            '中断 Worker 当前这一轮、让它先处理这条内容；默认 false，排在当前这一轮之后',
          ),
      }),
      async ({ item, message, steer }) =>
        send<WorkFollowupResult>(
          'work_followup',
          { item, message, ...(steer ? { steer: true } : {}) },
          ({ delivery }) =>
            `已转给 ${item} 的 Worker，${FOLLOWUP_DELIVERY[delivery]}。它的回报会作为 <work_report> 输入回到本会话。`,
        ),
    ),
  ];
}
