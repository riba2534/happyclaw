/**
 * Cross-workspace inbox reads for clients that show what is waiting on the
 * user without opening every session.
 */

import { Hono } from 'hono';
import { isHostExecutionGroup, type Variables } from '../web-context.js';
import { authMiddleware } from '../middleware/auth.js';
import { canViewHostGroup } from '../guest-access.js';
import {
  iterateQuestionHistory,
  listConversationAgentsByJids,
  type QuestionHistoryRow,
} from '../db.js';
import { QUESTION_TOOL_NAME, type StepQuestion } from '../stream-steps.js';
import {
  resolveTurnTraceExposure,
  type TurnTraceExposure,
} from '../turn-trace.js';
import { parseStoredSteps, viewSteps } from '../turn-steps.js';
import type { AuthUser } from '../types.js';
import { listVisibleGroupEntries } from './groups.js';

/**
 * How far back a session is searched: messages, and agent turns, whose stored
 * steps are what costs. Only a session that has gone on without a person for
 * this long (an automation's) reaches either.
 */
const MAX_HISTORY_ROWS = 200;
const MAX_HISTORY_TURNS = 20;

/** Inputs nobody typed as the session's next message. */
const NOT_AN_ANSWER: ReadonlySet<string> = new Set([
  'work_item_input',
  'automation_prompt',
  'scheduled_task_prompt',
  // The echo of a /sw command, which runs beside the session.
  'user_command',
]);

export interface PendingQuestionItem {
  chatJid: string;
  workspaceJid: string;
  sessionId: string;
  turnId: string;
  toolUseId: string | null;
  questions: Array<{
    question: string;
    multiSelect: boolean;
    options: Array<{ label: string; description: string | null }>;
  }>;
  askedAt: string;
}

function toPayloadQuestions(
  questions: StepQuestion[],
): PendingQuestionItem['questions'] {
  return questions.map((q) => ({
    question: q.question,
    multiSelect: !!q.multiSelect,
    options: q.options.map((label, index) => ({
      label,
      description: q.descriptions?.[index] || null,
    })),
  }));
}

/** An input a person sent, which is how a question gets its answer. */
function isAnswer(row: QuestionHistoryRow): boolean {
  return (
    !row.is_from_me &&
    row.sender !== '__system__' &&
    !NOT_AN_ANSWER.has(row.source_kind ?? '') &&
    // Recalled, or taken back from the queue: it was never answered.
    row.delivery_status !== 'cancelled'
  );
}

type OpenQuestion = Pick<
  PendingQuestionItem,
  'turnId' | 'toolUseId' | 'questions'
> & { at: number };

/**
 * The question a session is waiting on, if any. AskUserQuestion has no answer
 * channel: the next message a person sends is the answer, so a question is
 * open until then. A reset forgets it, and stopping the turn that asked drops
 * it. What the host sends the session itself (a worker's report, an
 * automation's prompt) answers nothing.
 */
function findOpenQuestion(
  chatJid: string,
  exposure: TurnTraceExposure,
): OpenQuestion | null {
  const asked: OpenQuestion[] = [];
  const turns = new Set<string>();
  // Rows come in ingest order, but a reply is stored when its turn ends and a
  // held one moves to the end again: a message in front of it may have been
  // sent after the question. So the two are compared by time.
  let closedAt = -Infinity;
  for (const row of iterateQuestionHistory(chatJid, MAX_HISTORY_ROWS)) {
    if (row.is_reset || isAnswer(row)) {
      const ranAt =
        row.delivery_status === 'released' ? row.delivery_updated_at : null;
      closedAt = Date.parse(ranAt ?? row.timestamp);
      break;
    }
    if (!row.is_from_me || !row.turn_id || turns.has(row.turn_id)) continue;
    if (turns.size === MAX_HISTORY_TURNS) break;
    // The newest message of a turn is its last word; they share the steps.
    turns.add(row.turn_id);
    const stopped =
      row.source_kind === 'interrupt_partial' &&
      row.finalization_reason === 'interrupted';
    if (stopped || !row.steps_json) continue;
    const step = viewSteps(parseStoredSteps(row.steps_json), exposure)
      .filter((s) => s.toolName === QUESTION_TOOL_NAME && s.questions?.length)
      .at(-1);
    if (!step?.questions) continue;
    asked.push({
      turnId: row.turn_id,
      toolUseId: step.toolUseId ?? null,
      questions: toPayloadQuestions(step.questions),
      at: step.at,
    });
  }
  return asked.find((question) => question.at > closedAt) ?? null;
}

/** The open question of every session the user can see, newest first. */
export function listPendingQuestions(user: AuthUser): PendingQuestionItem[] {
  // The rule of the turn-traces route, where the same steps can be read.
  const workspaces = new Map(
    listVisibleGroupEntries(user).filter(
      ([jid, group]) =>
        jid.startsWith('web:') &&
        (!isHostExecutionGroup(group) ||
          canViewHostGroup(user, { ...group, jid })),
    ),
  );
  const found: Array<{ at: number; item: PendingQuestionItem }> = [];
  for (const [workspaceJid, sessions] of listConversationAgentsByJids([
    ...workspaces.keys(),
  ])) {
    const exposure = resolveTurnTraceExposure(
      workspaces.get(workspaceJid)!.folder,
    );
    for (const { id: sessionId } of sessions) {
      const chatJid = `${workspaceJid}#agent:${sessionId}`;
      const open = findOpenQuestion(chatJid, exposure);
      if (!open) continue;
      const { at, turnId, toolUseId, questions } = open;
      found.push({
        at,
        item: {
          chatJid,
          workspaceJid,
          sessionId,
          turnId,
          toolUseId,
          questions,
          askedAt: new Date(at).toISOString(),
        },
      });
    }
  }
  return found.sort((a, b) => b.at - a.at).map(({ item }) => item);
}

const inboxRoutes = new Hono<{ Variables: Variables }>();

// GET /api/inbox/pending-questions
inboxRoutes.get('/pending-questions', authMiddleware, (c) => {
  const user = c.get('user') as AuthUser;
  return c.json({ questions: listPendingQuestions(user) });
});

export default inboxRoutes;
