import { createHash, randomUUID } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import type { SDKControlGetContextUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeContextAudit } from './stream-event.types.js';

import { setTimeout as delay } from 'node:timers/promises';
import { calculateStaticStartupTokens } from './context-budget.js';

const CACHE_SCHEMA_VERSION = 2;
const TTL_MS = 60 * 60 * 1000;
export interface StartupSnapshot {
  startupTokens: number;
  maxTokens: number;
}

export interface ContextUsageFingerprintInput {
  workspace: string;
  model: string;
  initMessage: unknown;
  contextAuditBase: ClaudeContextAudit;
  promptAudit: ClaudeContextAudit['happyclawPrompt'];
  attachmentPassDisabled: boolean;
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
    const entries = fs.readdirSync(dirPath, {
      withFileTypes: true,
      recursive: true,
    });
    const files: Array<{ name: string; sha256: string }> = [];
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const name = path.relative(
        dirPath,
        path.join(entry.parentPath, entry.name),
      );
      const hash = hashFileIfReadable(path.join(dirPath, name));
      if (hash) files.push({ name, sha256: hash });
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
    .filter(
      (item): item is { name: string; secondary: string } => item !== null,
    )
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
    workspace: input.workspace,
    cwd: input.contextAuditBase.cwd,
    nativeConfig: input.contextAuditBase.nativeConfig,
    externalClaudeDir: input.contextAuditBase.externalClaudeDir,
    mode: input.contextAuditBase.executionMode,
    permissionMode: init.permissionMode,
    outputStyle: init.output_style,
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

function valid(value: StartupSnapshot): boolean {
  return (
    Number.isSafeInteger(value.startupTokens) &&
    value.startupTokens >= 0 &&
    Number.isSafeInteger(value.maxTokens) &&
    value.maxTokens > 0
  );
}

function read(file: string, fingerprint: string): StartupSnapshot | undefined {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const age = Date.now() - data.cachedAt;
    if (
      data.schemaVersion === CACHE_SCHEMA_VERSION &&
      data.fingerprint === fingerprint &&
      age >= 0 &&
      age < TTL_MS &&
      valid(data)
    )
      return { startupTokens: data.startupTokens, maxTokens: data.maxTokens };
  } catch {
    /* absent or torn sidecar */
  }
}

// Only the producer sees the SDK response. Never project a cached budget
// back into an SDK response (messages, memory paths and tool state are local).
export async function loadStartupAudit(
  dir: string,
  fingerprint: string,
  probe: () => Promise<SDKControlGetContextUsageResponse>,
  force = false,
  canSeed = true,
): Promise<{
  live?: SDKControlGetContextUsageResponse;
  cached?: StartupSnapshot;
}> {
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) return { live: await probe() };
  const file = path.join(dir, `.happyclaw-context-${fingerprint}.json`);
  const lock = file + '.lock';
  const deadline = Date.now() + 5250;
  let owner = false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    while (!owner) {
      if (!force) {
        const cached = read(file, fingerprint);
        if (cached) return { cached };
      }
      try {
        fs.mkdirSync(lock, { mode: 0o700 });
        owner = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') break;
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 30000)
            fs.rmdirSync(lock);
        } catch {
          /* another runner released it */
        }
        if (Date.now() >= deadline) break;
        await delay(75);
      }
    }
  } catch {
    /* read-only transcript: probe directly */
  }
  try {
    if (owner && !force) {
      const cached = read(file, fingerprint);
      if (cached) return { cached };
    }
    const live = await probe();
    // A resumed SDK can already have dynamically loaded tools/memories.
    if (owner && canSeed) {
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        const snapshot = {
          startupTokens: calculateStaticStartupTokens(live),
          maxTokens: live.maxTokens,
        };
        if (valid(snapshot) && Number.isFinite(live.totalTokens)) {
          fs.writeFileSync(
            tmp,
            JSON.stringify({
              schemaVersion: CACHE_SCHEMA_VERSION,
              fingerprint,
              cachedAt: Date.now(),
              ...snapshot,
            }),
            { mode: 0o600, flag: 'wx' },
          );
          fs.renameSync(tmp, file);
        }
      } catch {
        /* persistence is best effort */
      } finally {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* renamed */
        }
      }
    }
    return { live };
  } finally {
    if (owner)
      try {
        fs.rmdirSync(lock);
      } catch {
        /* stale lock expires */
      }
  }
}
