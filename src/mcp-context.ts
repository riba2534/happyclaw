import fs from 'node:fs';
import path from 'node:path';
import { isRecord } from './is-record.js';

export type McpServerMap = Record<string, Record<string, unknown>>;

/** Read only the MCP declaration from a Claude settings/.mcp.json file. */
export function readMcpServersFile(filePath: string): McpServerMap {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return {};
    return Object.fromEntries(
      Object.entries(parsed.mcpServers).filter(
        ([name, server]) => name.trim().length > 0 && isRecord(server),
      ),
    ) as McpServerMap;
  } catch {
    return {};
  }
}

/**
 * Read a project-level MCP file from the agent-writable workspace tree. The
 * container can plant symlinks there, so resolve the real path and refuse
 * anything that leaves the real workspace root before reading it.
 */
export function readWorkspaceMcpServersFile(
  workspaceDir: string,
  relativePath: string,
): McpServerMap {
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = fs.realpathSync(workspaceDir);
    realFile = fs.realpathSync(path.join(workspaceDir, relativePath));
  } catch {
    return {}; // missing or dangling link
  }
  if (!realFile.startsWith(realRoot + path.sep)) return {};
  return readMcpServersFile(realFile);
}

/**
 * Resolve every native user-level MCP source from the configured Claude
 * directory. Never consult process HOME: externalClaudeDir is the single
 * authority for both the .claude directory and its sibling .claude.json.
 */
export function getHostClaudeMcpSourcePaths(
  externalClaudeDir: string,
): string[] {
  return [
    path.join(externalClaudeDir, 'settings.json'),
    path.join(path.dirname(externalClaudeDir), '.claude.json'),
  ];
}

export function loadHostClaudeMcpServers(
  externalClaudeDir: string,
): McpServerMap {
  const [settingsPath, globalPath] =
    getHostClaudeMcpSourcePaths(externalClaudeDir);
  return {
    ...readMcpServersFile(settingsPath),
    ...readMcpServersFile(globalPath),
  };
}

/**
 * Claude-native MCP is project/host context, not a HappyClaw-managed user MCP
 * grant.  Materialize it explicitly so strict Agent MCP filtering cannot hide
 * it (and cannot accidentally re-enable unselected HappyClaw user servers).
 * Later/more-local sources win, matching Claude settings precedence.
 */
export function loadClaudeContextMcpServers(options: {
  workspaceDir: string;
  externalClaudeDir?: string;
  includeHostClaudeContext?: boolean;
}): McpServerMap {
  const hostServers =
    options.includeHostClaudeContext && options.externalClaudeDir
      ? loadHostClaudeMcpServers(options.externalClaudeDir)
      : {};
  const projectFile = readWorkspaceMcpServersFile(
    options.workspaceDir,
    '.mcp.json',
  );
  const projectSettings = readWorkspaceMcpServersFile(
    options.workspaceDir,
    path.join('.claude', 'settings.json'),
  );
  const projectLocalSettings = readWorkspaceMcpServersFile(
    options.workspaceDir,
    path.join('.claude', 'settings.local.json'),
  );
  return {
    ...hostServers,
    ...projectFile,
    ...projectSettings,
    ...projectLocalSettings,
  };
}

/** HappyClaw-managed MCP is an additive final layer. */
export function mergeMcpServerLayers(
  contextServers: McpServerMap,
  managedUserServers: McpServerMap,
): McpServerMap {
  return { ...contextServers, ...managedUserServers };
}
