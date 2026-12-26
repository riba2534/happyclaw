/**
 * Cross-workspace inbox reads for clients that show what is waiting on the
 * user without opening every session.
 */

import { Hono } from 'hono';
import type { Variables } from '../web-context.js';
import { authMiddleware } from '../middleware/auth.js';
import { canViewGroup } from '../guest-access.js';
import {
  listConversationAgentsByJids,
  listQuestionTurnCandidates,
} from '../db.js';
import { parseStoredSteps } from '../turn-steps.js';
import { QUESTION_TOOL_NAME, type StepQuestion } from '../stream-steps.js';
import type { AuthUser } from '../types.js';
import { listVisibleGroupEntries } from './groups.js';

const SESSION_JID_SEPARATOR = '#agent:';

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

/**
 * The unanswered AskUserQuestion of every session the user can see: per
 * session, the newest agent turn after the newest visible user input whose
 * steps carry a question (the last such step of that turn). A session whose
 * newest visible input is the user's own has nothing pending.
 */
export function listPendingQuestions(user: AuthUser): PendingQuestionItem[] {
  const workspaceJids = listVisibleGroupEntries(user)
    .filter(
      ([jid, group]) =>
        jid.startsWith('web:') &&
        canViewGroup({ id: user.id, role: user.role }, { ...group, jid }),
    )
    .map(([jid]) => jid);
  const sessionJids = [
    ...listConversationAgentsByJids(workspaceJids).entries(),
  ].flatMap(([workspaceJid, sessions]) =>
    sessions.map((s) => `${workspaceJid}${SESSION_JID_SEPARATOR}${s.id}`),
  );

  const found = new Map<string, PendingQuestionItem>();
  for (const row of listQuestionTurnCandidates(sessionJids)) {
    if (found.has(row.chat_jid)) continue; // rows are newest first per chat
    const step = parseStoredSteps(row.steps_json)
      .filter((s) => s.toolName === QUESTION_TOOL_NAME && !!s.questions?.length)
      .pop();
    if (!step?.questions) continue;
    const cut = row.chat_jid.indexOf(SESSION_JID_SEPARATOR);
    found.set(row.chat_jid, {
      chatJid: row.chat_jid,
      workspaceJid: row.chat_jid.slice(0, cut),
      sessionId: row.chat_jid.slice(cut + SESSION_JID_SEPARATOR.length),
      turnId: row.turn_id,
      toolUseId: step.toolUseId ?? null,
      questions: toPayloadQuestions(step.questions),
      askedAt: Number.isFinite(step.at)
        ? new Date(step.at).toISOString()
        : row.timestamp,
    });
  }
  return [...found.values()].sort((a, b) =>
    a.askedAt < b.askedAt ? 1 : a.askedAt > b.askedAt ? -1 : 0,
  );
}

const inboxRoutes = new Hono<{ Variables: Variables }>();

// GET /api/inbox/pending-questions
inboxRoutes.get('/pending-questions', authMiddleware, (c) => {
  const user = c.get('user') as AuthUser;
  return c.json({ questions: listPendingQuestions(user) });
});

export default inboxRoutes;
