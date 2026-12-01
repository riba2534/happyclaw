// Which session this device opened last: per workspace, so entering a
// workspace without `?agent=` returns to it, and overall, so opening the app
// (`/chat`) does. An entry naming a session that is gone is ignored.

const STORAGE_KEY = 'happyclaw-workspace-last-agent';
const LAST_SESSION_KEY = 'happyclaw-last-session';

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** The JSON stored under `key`; null when absent or unreadable. */
function readJson(key: string): unknown {
  try {
    return JSON.parse(safeStorage()?.getItem(key) || 'null');
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    safeStorage()?.setItem(key, JSON.stringify(value));
  } catch {
    /* quota exceeded — ignore */
  }
}

function readMap(): Record<string, string> {
  const parsed = readJson(STORAGE_KEY);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, string>)
    : {};
}

export function getWorkspaceLastAgent(jid: string): string | null {
  return readMap()[jid] || null;
}

/** The session last opened on this device, by workspace folder. */
export interface LastOpenedSession {
  folder: string;
  sessionId: string;
}

export function getLastOpenedSession(): LastOpenedSession | null {
  const parsed = readJson(LAST_SESSION_KEY) as {
    folder?: unknown;
    sessionId?: unknown;
  } | null;
  return parsed &&
    typeof parsed.folder === 'string' &&
    typeof parsed.sessionId === 'string' &&
    parsed.folder &&
    parsed.sessionId
    ? { folder: parsed.folder, sessionId: parsed.sessionId }
    : null;
}

/** Remember a session as the one last opened, overall and in its workspace. */
export function rememberOpenedSession(
  workspace: { jid: string; folder: string },
  sessionId: string,
): void {
  writeJson(STORAGE_KEY, { ...readMap(), [workspace.jid]: sessionId });
  writeJson(LAST_SESSION_KEY, { folder: workspace.folder, sessionId });
}
