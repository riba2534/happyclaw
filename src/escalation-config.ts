/**
 * Settings of the Feishu "escalate" button (升级处理): one account decides
 * which group chats get the button and which HTTPS webhook the click is sent
 * to. The settings live in the account's encrypted secret (key `escalation`)
 * so the signing secret never touches a plain table; the API only ever
 * reports whether a secret is configured.
 */

export const ESCALATION_SECRET_KEY = 'escalation';
export const ESCALATION_CHAT_ID_LIMIT = 500;
export const ESCALATION_LABEL_MAX = 20;
export const ESCALATION_ENDPOINT_MAX = 2048;
export const ESCALATION_SECRET_MIN = 16;
export const ESCALATION_SECRET_MAX = 256;
export const DEFAULT_ESCALATION_LABEL = '发起 Oncall';

const CHAT_ID_RE = /^oc_[A-Za-z0-9]{1,64}$/;

/** The stored settings, secret included. Never returned by the API. */
export interface EscalationSettings {
  enabled: boolean;
  chatIds: string[];
  buttonLabel?: string;
  endpoint: string;
  secret: string;
}

/** What the API shows back: the secret reduced to a flag. */
export interface EscalationPublicSettings {
  enabled: boolean;
  chatIds: string[];
  buttonLabel?: string;
  endpoint: string;
  secretConfigured: boolean;
}

/** A PUT body. An omitted `secret` keeps the stored one. */
export interface EscalationInput {
  enabled?: boolean;
  chatIds?: string[];
  buttonLabel?: string | null;
  endpoint?: string | null;
  secret?: string;
}

/** The normalized endpoint, or why it is refused. */
export function parseEscalationEndpoint(
  raw: string,
): { ok: true; endpoint: string } | { ok: false; error: string } {
  const text = raw.trim();
  if (!text) return { ok: false, error: 'Webhook 地址不能为空' };
  if (text.length > ESCALATION_ENDPOINT_MAX) {
    return { ok: false, error: 'Webhook 地址过长' };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: 'Webhook 地址不是有效的 URL' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: 'Webhook 地址必须使用 https' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Webhook 地址不能包含用户名或密码' };
  }
  if (url.hash) {
    return { ok: false, error: 'Webhook 地址不能包含 # 片段' };
  }
  if (!url.hostname) return { ok: false, error: 'Webhook 地址缺少主机名' };
  return { ok: true, endpoint: url.toString() };
}

function normalizeChatIds(
  value: unknown,
): { ok: true; chatIds: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: '群白名单必须是数组' };
  const chatIds: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!CHAT_ID_RE.test(id)) {
      return {
        ok: false,
        error: `无效的群 ID（应形如 oc_xxx）：${String(item)}`,
      };
    }
    if (seen.has(id)) continue;
    seen.add(id);
    chatIds.push(id);
  }
  if (chatIds.length > ESCALATION_CHAT_ID_LIMIT) {
    return {
      ok: false,
      error: `群白名单最多 ${ESCALATION_CHAT_ID_LIMIT} 个`,
    };
  }
  return { ok: true, chatIds };
}

/** Reads the stored value; anything malformed counts as "not configured". */
export function parseStoredEscalation(
  raw: string | undefined | null,
): EscalationSettings | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const chatIds = normalizeChatIds(record.chatIds ?? []);
  const endpoint =
    typeof record.endpoint === 'string'
      ? parseEscalationEndpoint(record.endpoint)
      : null;
  return {
    enabled: record.enabled === true,
    chatIds: chatIds.ok ? chatIds.chatIds : [],
    ...(typeof record.buttonLabel === 'string' && record.buttonLabel.trim()
      ? {
          buttonLabel: record.buttonLabel.trim().slice(0, ESCALATION_LABEL_MAX),
        }
      : {}),
    endpoint: endpoint?.ok ? endpoint.endpoint : '',
    secret: typeof record.secret === 'string' ? record.secret : '',
  };
}

export function serializeEscalation(settings: EscalationSettings): string {
  return JSON.stringify({
    enabled: settings.enabled,
    chatIds: settings.chatIds,
    ...(settings.buttonLabel ? { buttonLabel: settings.buttonLabel } : {}),
    endpoint: settings.endpoint,
    secret: settings.secret,
  });
}

export function publicEscalation(
  settings: EscalationSettings | null,
): EscalationPublicSettings {
  return {
    enabled: settings?.enabled === true,
    chatIds: settings?.chatIds ?? [],
    ...(settings?.buttonLabel ? { buttonLabel: settings.buttonLabel } : {}),
    endpoint: settings?.endpoint ?? '',
    secretConfigured: !!settings?.secret,
  };
}

/**
 * Applies a PUT body to the stored settings. An enabled configuration must be
 * complete (endpoint and secret), so a button can never point nowhere.
 */
export function applyEscalationInput(
  previous: EscalationSettings | null,
  input: EscalationInput,
): { ok: true; settings: EscalationSettings } | { ok: false; error: string } {
  const next: EscalationSettings = {
    enabled: previous?.enabled ?? false,
    chatIds: previous?.chatIds ?? [],
    ...(previous?.buttonLabel ? { buttonLabel: previous.buttonLabel } : {}),
    endpoint: previous?.endpoint ?? '',
    secret: previous?.secret ?? '',
  };
  if (input.enabled !== undefined) next.enabled = input.enabled;
  if (input.chatIds !== undefined) {
    const chatIds = normalizeChatIds(input.chatIds);
    if (!chatIds.ok) return chatIds;
    next.chatIds = chatIds.chatIds;
  }
  if (input.buttonLabel !== undefined) {
    const label = input.buttonLabel?.trim() ?? '';
    if (Array.from(label).length > ESCALATION_LABEL_MAX) {
      return { ok: false, error: `按钮文案最多 ${ESCALATION_LABEL_MAX} 个字` };
    }
    if (label) next.buttonLabel = label;
    else delete next.buttonLabel;
  }
  if (input.endpoint !== undefined) {
    if (input.endpoint === null || !input.endpoint.trim()) {
      next.endpoint = '';
    } else {
      const parsed = parseEscalationEndpoint(input.endpoint);
      if (!parsed.ok) return parsed;
      next.endpoint = parsed.endpoint;
    }
  }
  if (input.secret !== undefined) {
    const secret = input.secret.trim();
    if (secret.length < ESCALATION_SECRET_MIN) {
      return {
        ok: false,
        error: `签名密钥至少 ${ESCALATION_SECRET_MIN} 个字符`,
      };
    }
    if (secret.length > ESCALATION_SECRET_MAX) {
      return {
        ok: false,
        error: `签名密钥最多 ${ESCALATION_SECRET_MAX} 个字符`,
      };
    }
    next.secret = secret;
  }
  if (next.enabled) {
    if (!next.endpoint)
      return { ok: false, error: '启用前请填写 Webhook 地址' };
    if (!next.secret) return { ok: false, error: '启用前请设置签名密钥' };
  }
  return { ok: true, settings: next };
}

/** Whether the button belongs on a card of `chatId` for this account. */
export function escalationAppliesToChat(
  settings: EscalationSettings | null | undefined,
  chatId: string,
): settings is EscalationSettings {
  return (
    !!settings &&
    settings.enabled &&
    !!settings.endpoint &&
    !!settings.secret &&
    settings.chatIds.includes(chatId)
  );
}

export function escalationButtonLabel(settings: EscalationSettings): string {
  return settings.buttonLabel || DEFAULT_ESCALATION_LABEL;
}
