import { createHash, randomUUID } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import type { SDKControlGetContextUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeContextAudit } from './stream-event.types.js';

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CACHE_SCHEMA_VERSION = 1;

export interface PersistedContextUsageCache {
  schemaVersion: number;
  sessionId: string;
  fingerprint: string;
  cachedAt: string;
  contextUsage: SDKControlGetContextUsageResponse;
}

export interface ContextUsageFingerprintInput {
  model: string;
  initMessage: unknown;
  contextAuditBase: ClaudeContextAudit;
  promptAudit: ClaudeContextAudit['happyclawPrompt'];
  attachmentPassDisabled: boolean;
}

/**
 * Sidecar next to the session transcript storing the last valid SDK
 * getContextUsage() response for a matching startup configuration fingerprint.
 * Resuming or restarting the same session with unchanged configuration reuses
 * it instead of firing ~20–38 parallel /v1/messages/count_tokens calls.
 */
export function contextUsageCachePath(
  transcriptDir: string,
  sessionId: string,
): string | undefined {
  if (!SAFE_SESSION_ID.test(sessionId)) return undefined;
  return path.join(transcriptDir, `${sessionId}.happyclaw-context-usage.json`);
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function hashFileIfReadable(filePath: string | undefined): string | null {
  if (!filePath) return null;
  try {
    return sha256Hex(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

function hashRulesDirIfReadable(
  dirPath: string | undefined,
): Array<{ name: string; sha256: string }> | null {
  if (!dirPath) return null;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const files: Array<{ name: string; sha256: string }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const hash = hashFileIfReadable(path.join(dirPath, entry.name));
      if (hash) files.push({ name: entry.name, sha256: hash });
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    return files;
  } catch {
    return null;
  }
}

function sortedStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .sort((a, b) => a.localeCompare(b));
}

function sortedNamedEntries(
  raw: unknown,
  secondaryField: string,
): Array<{ name: string; secondary: string }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const obj = item as Record<string, unknown>;
      const name = typeof obj.name === 'string' ? obj.name : '';
      const secondary =
        typeof obj[secondaryField] === 'string'
          ? (obj[secondaryField] as string)
          : '';
      return name ? { name, secondary } : null;
    })
    .filter((item): item is { name: string; secondary: string } => item !== null)
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) || a.secondary.localeCompare(b.secondary),
    );
}

export function buildContextUsageFingerprint(
  input: ContextUsageFingerprintInput,
): string {
  const init =
    input.initMessage && typeof input.initMessage === 'object'
      ? (input.initMessage as Record<string, unknown>)
      : {};
  const promptFiles = [...(input.promptAudit?.files ?? [])]
    .map((f) => ({
      id: f.id ?? '',
      hash: f.hash ?? '',
      bytes: f.bytes,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const payload = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    model: input.model,
    initModel: typeof init.model === 'string' ? init.model : '',
    claudeCodeVersion:
      typeof init.claude_code_version === 'string'
        ? init.claude_code_version
        : '',
    tools: sortedStrings(init.tools),
    skills: sortedStrings(init.skills),
    slashCommands: sortedStrings(init.slash_commands),
    agents: sortedStrings(init.agents),
    mcpServers: sortedNamedEntries(init.mcp_servers, 'status'),
    plugins: sortedNamedEntries(init.plugins, 'path'),
    attachmentPassDisabled: input.attachmentPassDisabled,
    agentProfile: input.contextAuditBase.agentProfile ?? null,
    skillsManifestHash: input.contextAuditBase.skills.manifestHash ?? null,
    selectedSkillIds: [
      ...(input.contextAuditBase.skills.selectedSkillIds ?? []),
    ].sort((a, b) => a.localeCompare(b)),
    mcpManifestHash: input.contextAuditBase.mcp?.manifestHash ?? null,
    mcpServerIds: [...(input.contextAuditBase.mcp?.serverIds ?? [])].sort(
      (a, b) => a.localeCompare(b),
    ),
    claudeMdStatus: input.contextAuditBase.claudeMd.status,
    claudeMdHash: hashFileIfReadable(
      input.contextAuditBase.claudeMd.runtimePath ??
        input.contextAuditBase.claudeMd.sourcePath,
    ),
    claudeMdExcludes: [...(input.contextAuditBase.claudeMdExcludes ?? [])].sort(
      (a, b) => a.localeCompare(b),
    ),
    rulesStatus: input.contextAuditBase.rules.status,
    rulesFileCount: input.contextAuditBase.rules.fileCount,
    rulesFiles: hashRulesDirIfReadable(
      input.contextAuditBase.rules.runtimePath ??
        input.contextAuditBase.rules.sourcePath,
    ),
    promptFiles,
  };

  return sha256Hex(JSON.stringify(payload));
}

export function isValidContextUsage(
  value: unknown,
): value is SDKControlGetContextUsageResponse {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.totalTokens === 'number' &&
    Number.isFinite(obj.totalTokens) &&
    typeof obj.maxTokens === 'number' &&
    Number.isFinite(obj.maxTokens) &&
    obj.maxTokens > 0 &&
    Array.isArray(obj.mcpTools)
  );
}

export function readContextUsageCache(
  transcriptDir: string,
  sessionId: string,
  fingerprint: string,
): SDKControlGetContextUsageResponse | null {
  const file = contextUsageCachePath(transcriptDir, sessionId);
  if (!file) return null;
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const entry = parsed as Partial<PersistedContextUsageCache>;
  if (entry.schemaVersion !== CACHE_SCHEMA_VERSION) return null;
  if (entry.sessionId !== sessionId) return null;
  if (entry.fingerprint !== fingerprint) return null;
  if (!isValidContextUsage(entry.contextUsage)) return null;
  return entry.contextUsage;
}

/** Atomic replace so a killed runner never leaves a torn cache file. */
export function writeContextUsageCache(
  transcriptDir: string,
  sessionId: string,
  fingerprint: string,
  contextUsage: SDKControlGetContextUsageResponse,
): void {
  const file = contextUsageCachePath(transcriptDir, sessionId);
  if (!file || !isValidContextUsage(contextUsage)) return;
  const entry: PersistedContextUsageCache = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    sessionId,
    fingerprint,
    cachedAt: new Date().toISOString(),
    contextUsage,
  };
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already renamed */
    }
  }
}
