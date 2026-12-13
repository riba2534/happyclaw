/**
 * The escalation webhook: one signed JSON POST per click, and the verdict on
 * what came back. Nothing here knows which system receives it; the contract
 * is documented in docs/escalation-webhook.md.
 *
 * Secrets, signatures and request bodies are never logged by this module.
 */
import crypto from 'node:crypto';

export const ESCALATION_EVENT = 'escalation.requested';
export const ESCALATION_PAYLOAD_VERSION = 1;
export const ESCALATION_QUESTION_MAX = 8_000;
export const ESCALATION_ANSWER_MAX = 16_000;
export const ESCALATION_MESSAGE_MAX = 500;
export const ESCALATION_URL_MAX = 2_048;
export const ESCALATION_REQUEST_TIMEOUT_MS = 20_000;
/** A reply body above this is read no further and counts as unparseable. */
export const ESCALATION_RESPONSE_MAX_BYTES = 64 * 1024;

const OPEN_CHAT_ID_RE = /^oc_[A-Za-z0-9]{1,64}$/;

export interface EscalationRequester {
  open_id: string;
  union_id?: string;
  user_id?: string;
  email?: string;
  name?: string;
}

export interface EscalationPayload {
  version: typeof ESCALATION_PAYLOAD_VERSION;
  event: typeof ESCALATION_EVENT;
  idempotency_key: string;
  requested_at: string;
  requester: EscalationRequester;
  source: {
    provider: 'feishu';
    chat_id: string;
    chat_name?: string;
    question_message_id: string;
    card_message_id: string;
    link: string;
  };
  workspace: { folder: string; name: string };
  question: string;
  answer: string;
}

export interface EscalationPayloadInput {
  idempotencyKey: string;
  requestedAt: Date;
  requester: EscalationRequester;
  chatId: string;
  chatName?: string;
  questionMessageId: string;
  cardMessageId: string;
  link: string;
  workspace: { folder: string; name: string };
  question: string;
  answer: string;
}

/** Keeps at most `max` characters (code points), marking a cut with "…". */
export function clipText(text: string, max: number): string {
  const points = Array.from(text);
  if (points.length <= max) return text;
  return `${points.slice(0, max - 1).join('')}…`;
}

/**
 * The key of one card's escalation: stable for (account, chat, turn), so the
 * same card always sends the same key and the receiver can deduplicate.
 */
export function escalationIdempotencyKey(
  accountId: string,
  chatId: string,
  turnRunId: string,
): string {
  const digest = crypto
    .createHash('sha256')
    .update(['escalation-v1', accountId, chatId, turnRunId].join('\u0000'))
    .digest('hex')
    .slice(0, 40);
  return `esc_${digest}`;
}

export function buildEscalationPayload(
  input: EscalationPayloadInput,
): EscalationPayload {
  const requester: EscalationRequester = { open_id: input.requester.open_id };
  for (const key of ['union_id', 'user_id', 'email', 'name'] as const) {
    const value = input.requester[key];
    if (value) requester[key] = value;
  }
  return {
    version: ESCALATION_PAYLOAD_VERSION,
    event: ESCALATION_EVENT,
    idempotency_key: input.idempotencyKey,
    requested_at: input.requestedAt.toISOString(),
    requester,
    source: {
      provider: 'feishu',
      chat_id: input.chatId,
      ...(input.chatName ? { chat_name: input.chatName } : {}),
      question_message_id: input.questionMessageId,
      card_message_id: input.cardMessageId,
      link: input.link,
    },
    workspace: input.workspace,
    question: clipText(input.question, ESCALATION_QUESTION_MAX),
    answer: clipText(input.answer, ESCALATION_ANSWER_MAX),
  };
}

/** `sha256=` + hex HMAC-SHA256 of `${timestamp}.${rawBody}`. */
export function signEscalationBody(
  secret: string,
  timestamp: string,
  rawBody: string,
): string {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `sha256=${digest}`;
}

/** What a webhook call came to; `unknown` means it may have taken effect. */
export type EscalationOutcome =
  | { kind: 'succeeded'; url?: string; chatId?: string; message?: string }
  | { kind: 'failed'; reason: string; message?: string }
  | { kind: 'unknown'; reason: string };

/** Printable text of at most `max` characters, or undefined. */
function cleanMessage(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
    '',
  );
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).length > max ? undefined : trimmed;
}

interface ParsedReply {
  url?: string;
  chatId?: string;
  message?: string;
}

/** Validates a reply body; null when any field is present but invalid. */
export function parseEscalationReply(text: string): ParsedReply | null {
  if (!text.trim()) return {};
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const reply: ParsedReply = {};
  if (record.url !== undefined && record.url !== null) {
    if (
      typeof record.url !== 'string' ||
      record.url.length > ESCALATION_URL_MAX
    ) {
      return null;
    }
    let url: URL;
    try {
      url = new URL(record.url);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    reply.url = url.toString();
  }
  if (record.chat_id !== undefined && record.chat_id !== null) {
    if (
      typeof record.chat_id !== 'string' ||
      !OPEN_CHAT_ID_RE.test(record.chat_id)
    ) {
      return null;
    }
    reply.chatId = record.chat_id;
  }
  if (record.message !== undefined && record.message !== null) {
    const message = cleanMessage(record.message, ESCALATION_MESSAGE_MAX);
    if (message === undefined) return null;
    reply.message = message;
  }
  return reply;
}

async function readBounded(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > ESCALATION_RESPONSE_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export type EscalationFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export interface PostEscalationInput {
  endpoint: string;
  secret: string;
  payload: EscalationPayload;
  fetchImpl?: EscalationFetch;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Sends the request and classifies the answer.
 * - 2xx with an empty body or a valid JSON object: succeeded.
 * - 400/401/403/404/409/422/429 and the other 4xx but 408: failed, the
 *   receiver refused and did nothing.
 * - 5xx, 408, timeouts, network errors, redirects and bodies that do not
 *   validate: unknown, the receiver may have acted.
 */
export async function postEscalation(
  input: PostEscalationInput,
): Promise<EscalationOutcome> {
  const rawBody = JSON.stringify(input.payload);
  const timestamp = String(Math.floor((input.now?.() ?? Date.now()) / 1000));
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'x-happyclaw-event': ESCALATION_EVENT,
    'x-happyclaw-timestamp': timestamp,
    'x-happyclaw-idempotency-key': input.payload.idempotency_key,
    'x-happyclaw-signature': signEscalationBody(
      input.secret,
      timestamp,
      rawBody,
    ),
  };
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? ESCALATION_REQUEST_TIMEOUT_MS,
  );
  try {
    const response = await (input.fetchImpl ?? fetch)(input.endpoint, {
      method: 'POST',
      headers,
      body: rawBody,
      redirect: 'error',
      signal: controller.signal,
    });
    const status = response.status;
    if (status >= 200 && status < 300) {
      const text = await readBounded(response);
      if (text === null) {
        return { kind: 'unknown', reason: '响应体过大' };
      }
      const reply = parseEscalationReply(text);
      if (!reply) return { kind: 'unknown', reason: '响应无法解析' };
      return { kind: 'succeeded', ...reply };
    }
    if (status >= 400 && status < 500 && status !== 408) {
      const text = await readBounded(response).catch(() => null);
      const reply = text ? parseEscalationReply(text) : null;
      return {
        kind: 'failed',
        reason: `HTTP ${status}`,
        ...(reply?.message ? { message: reply.message } : {}),
      };
    }
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'unknown', reason: `HTTP ${status}` };
  } catch (error) {
    const aborted = controller.signal.aborted;
    return {
      kind: 'unknown',
      reason: aborted
        ? '请求超时'
        : error instanceof Error && error.name
          ? `网络错误（${error.name}）`
          : '网络错误',
    };
  } finally {
    clearTimeout(timer);
  }
}

/** The text posted back under the card for an outcome. */
export function escalationReplyText(outcome: EscalationOutcome): string {
  if (outcome.kind === 'succeeded') {
    const parts: string[] = [];
    if (outcome.message) parts.push(outcome.message);
    if (outcome.url) parts.push(outcome.url);
    return parts.length > 0 ? parts.join('\n') : '已发起处理。';
  }
  if (outcome.kind === 'failed') {
    return outcome.message
      ? `发起失败：${outcome.message}\n可以稍后再次点击重试。`
      : '发起失败，可以稍后再次点击重试。';
  }
  return '结果待确认，可重试（同一请求不会重复创建，前提是接收方去重）。';
}
