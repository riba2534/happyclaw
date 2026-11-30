/**
 * Workspace-level Skills and MCP Servers management routes.
 *
 * Operates on the workspace's `.claude/` directory (project-level config).
 * SDK reads both 'project' and 'user' settingSources, so these configs
 * take effect alongside global (user-level) configs without any changes
 * to agent-runner or container-runner.
 */

import { Hono, type Context } from 'hono';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { Variables } from '../web-context.js';
import type { AuthUser, RegisteredGroup } from '../types.js';
import { authMiddleware } from '../middleware/auth.js';
import { resolveWorkspaceProjectRoot } from '../session-worktree.js';
import { canAccessGroup, canModifyGroup } from '../group-acl.js';
import { getRegisteredGroup } from '../db.js';
import {
  validateSkillId,
  validateSkillPath,
  scanSkillDirectory,
} from '../skill-utils.js';
import {
  buildSkillsCliEnvironment,
  canonicalizeGitHubSkillUrl,
  SkillUrlRefusedError,
} from '../skill-import-service.js';

const execFileAsync = promisify(execFile);

const workspaceConfigRoutes = new Hono<{ Variables: Variables }>();

// --- Path Resolution ---

/**
 * The workspace's project root, shared with the runner and the capability
 * preview: a Host workspace's custom directory, else data/groups/{folder}/.
 */
function getWorkspaceRoot(group: RegisteredGroup & { jid: string }): string {
  return resolveWorkspaceProjectRoot(group);
}

function getWorkspaceClaudeDir(
  group: RegisteredGroup & { jid: string },
): string {
  return path.join(getWorkspaceRoot(group), '.claude');
}

function getWorkspaceSkillsDir(
  group: RegisteredGroup & { jid: string },
): string {
  return path.join(getWorkspaceClaudeDir(group), 'skills');
}

function getWorkspaceSettingsPath(
  group: RegisteredGroup & { jid: string },
): string {
  return path.join(getWorkspaceClaudeDir(group), 'settings.json');
}

/**
 * Metadata file for workspace MCP servers.
 * Stores full config + enabled state so we can remove disabled servers
 * from settings.json (SDK won't see them) while preserving the config
 * for re-enabling.
 */
function getWorkspaceMcpMetaPath(
  group: RegisteredGroup & { jid: string },
): string {
  return path.join(getWorkspaceClaudeDir(group), 'happyclaw-workspace.json');
}

// --- MCP Metadata Helpers ---

interface McpServerMeta {
  enabled: boolean;
  description?: string;
  addedAt: string;
  // Full config preserved for re-enabling
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  type?: 'http' | 'sse';
  url?: string;
  headers?: Record<string, string>;
}

interface WorkspaceMeta {
  mcpServers: Record<string, McpServerMeta>;
}

function readWorkspaceMeta(
  group: RegisteredGroup & { jid: string },
): WorkspaceMeta {
  try {
    const data = fs.readFileSync(getWorkspaceMcpMetaPath(group), 'utf-8');
    return JSON.parse(data);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw err;
    }
    return { mcpServers: {} };
  }
}

function writeWorkspaceMeta(
  group: RegisteredGroup & { jid: string },
  meta: WorkspaceMeta,
): void {
  const metaPath = getWorkspaceMcpMetaPath(group);
  try {
    const existing = fs.readFileSync(metaPath, 'utf-8');
    JSON.parse(existing);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw err;
    }
  }
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  const tmpPath = `${metaPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2), {
      flag: 'wx',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, metaPath);
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* already renamed or never created */
    }
  }
}

function readWorkspaceSettings(
  group: RegisteredGroup & { jid: string },
): Record<string, unknown> {
  try {
    const data = fs.readFileSync(getWorkspaceSettingsPath(group), 'utf-8');
    return JSON.parse(data);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw err;
    }
    return {};
  }
}

function writeWorkspaceSettings(
  group: RegisteredGroup & { jid: string },
  settings: Record<string, unknown>,
): void {
  const settingsPath = getWorkspaceSettingsPath(group);
  try {
    const existing = fs.readFileSync(settingsPath, 'utf-8');
    JSON.parse(existing);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw err;
    }
  }
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const tmpPath = `${settingsPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2), {
      flag: 'wx',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, settingsPath);
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* already renamed or never created */
    }
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * Sync enabled MCP servers to settings.json so SDK can discover them.
 * Disabled servers are removed from settings.json but kept in metadata.
 */
function syncMcpToSettings(
  group: RegisteredGroup & { jid: string },
  meta: WorkspaceMeta,
  existingSettings?: Record<string, unknown>,
  removedId?: string,
): void {
  const settings = existingSettings ?? readWorkspaceSettings(group);
  const mcpServers: Record<string, Record<string, unknown>> = {};

  // Keep servers that exist only in settings.json (externally added, not
  // tracked in metadata) unless this call is deleting that id. Servers that
  // are in metadata are rebuilt below, so disabled ones stay removed.
  const currentMcp = isPlainRecord(settings.mcpServers)
    ? settings.mcpServers
    : {};
  for (const [id, server] of Object.entries(currentMcp)) {
    if (Object.hasOwn(meta.mcpServers, id) || id === removedId) continue;
    if (!isPlainRecord(server)) continue;
    mcpServers[id] = server;
  }

  for (const [id, entry] of Object.entries(meta.mcpServers)) {
    if (!entry.enabled) continue;

    const isHttpType = entry.type === 'http' || entry.type === 'sse';
    if (isHttpType) {
      if (!entry.url) continue;
      const server: Record<string, unknown> = {
        type: entry.type,
        url: entry.url,
      };
      if (entry.headers && Object.keys(entry.headers).length > 0) {
        server.headers = entry.headers;
      }
      mcpServers[id] = server;
    } else {
      if (!entry.command) continue;
      const server: Record<string, unknown> = { command: entry.command };
      if (entry.args && entry.args.length > 0) server.args = entry.args;
      if (entry.env && Object.keys(entry.env).length > 0)
        server.env = entry.env;
      mcpServers[id] = server;
    }
  }

  if (Object.keys(mcpServers).length > 0) {
    settings.mcpServers = mcpServers;
  } else {
    delete settings.mcpServers;
  }

  writeWorkspaceSettings(group, settings);
}

// --- Middleware: resolve group + access check ---

function resolveGroup(
  c: Context<{ Variables: Variables }>,
): (RegisteredGroup & { jid: string }) | null {
  const jid = c.req.param('jid');
  if (!jid) return null;
  const authUser = c.get('user') as AuthUser;

  const group = getRegisteredGroup(jid!);
  if (!group) {
    return null;
  }

  if (!canAccessGroup(authUser, group)) {
    return null;
  }

  return group;
}

/**
 * Write routes require workspace ownership (canModifyGroup), not just access.
 * Skills install/toggle/delete and MCP server CRUD all mutate `.claude/` files
 * with the same destructive effect as `reset-session` — keep ACL aligned.
 *
 * Returns a 403 Response if denied, null if allowed.
 */
function requireWorkspaceOwner(
  c: Context<{ Variables: Variables }>,
  group: RegisteredGroup & { jid: string },
): Response | null {
  const authUser = c.get('user') as AuthUser;
  if (!canModifyGroup({ id: authUser.id, role: authUser.role }, group)) {
    return c.json(
      { error: 'Only the workspace owner can modify workspace config' },
      403,
    );
  }
  return null;
}

// ===========================
// Skills API
// ===========================

// GET /workspace-config/skills — list workspace skills
workspaceConfigRoutes.get(
  '/:jid/workspace-config/skills',
  authMiddleware,
  async (c) => {
    const group = resolveGroup(c);
    if (!group)
      return c.json({ error: 'Group not found or access denied' }, 404);

    const skillsDir = getWorkspaceSkillsDir(group);
    const skills = scanSkillDirectory(skillsDir, 'workspace');
    return c.json({ skills });
  },
);

// POST /workspace-config/skills/install — install skill to workspace
workspaceConfigRoutes.post(
  '/:jid/workspace-config/skills/install',
  authMiddleware,
  async (c) => {
    const group = resolveGroup(c);
    if (!group)
      return c.json({ error: 'Group not found or access denied' }, 404);
    const denied = requireWorkspaceOwner(c, group);
    if (denied) return denied;

    const body = await c.req.json().catch(() => ({}));
    const pkg = typeof body.package === 'string' ? body.package.trim() : '';

    const isNpmName = /^[\w\-]+\/[\w\-.]+(?:[@#][\w\-.\/]+)?$/.test(pkg);
    const isUrl = /^https?:\/\//.test(pkg);
    if (!isNpmName && !isUrl) {
      return c.json({ error: 'Invalid package name format' }, 400);
    }
    // URL form is limited to github.com and rebuilt before reaching the CLI, so
    // `skills add` can never fetch or clone an arbitrary host (SSRF).
    let source = pkg;
    if (isUrl) {
      try {
        source = canonicalizeGitHubSkillUrl(pkg);
      } catch (error) {
        if (error instanceof SkillUrlRefusedError) {
          return c.json({ error: error.message }, 400);
        }
        throw error;
      }
    }

    // Install to a temp HOME, then copy to workspace skills dir
    const tempHome = fs.mkdtempSync(
      path.join(os.tmpdir(), 'ws-skill-install-'),
    );
    const tempSkillsDir = path.join(tempHome, '.claude', 'skills');
    fs.mkdirSync(tempSkillsDir, { recursive: true });

    try {
      await execFileAsync(
        'npx',
        [
          '-y',
          'skills',
          'add',
          source,
          '--global',
          '--yes',
          '-a',
          'claude-code',
        ],
        {
          timeout: 60_000,
          env: buildSkillsCliEnvironment(tempHome),
        },
      );

      // Discover installed skill directories
      const installedEntries: string[] = [];
      if (fs.existsSync(tempSkillsDir)) {
        for (const entry of fs.readdirSync(tempSkillsDir, {
          withFileTypes: true,
        })) {
          if (entry.isDirectory() || entry.isSymbolicLink()) {
            installedEntries.push(entry.name);
          }
        }
      }

      if (installedEntries.length === 0) {
        return c.json(
          { error: 'No skills were installed — package may be invalid' },
          500,
        );
      }

      // Copy to workspace skills directory
      const targetDir = getWorkspaceSkillsDir(group);
      fs.mkdirSync(targetDir, { recursive: true });

      for (const name of installedEntries) {
        const src = path.join(tempSkillsDir, name);
        const dest = path.join(targetDir, name);
        if (fs.existsSync(dest)) {
          fs.rmSync(dest, { recursive: true, force: true });
        }
        // Resolve symlinks and copy real content
        let realSrc = src;
        try {
          const lstat = fs.lstatSync(src);
          if (lstat.isSymbolicLink()) {
            realSrc = fs.realpathSync(src);
          }
        } catch {
          // use src as-is
        }
        fs.cpSync(realSrc, dest, { recursive: true });
      }

      return c.json({ success: true, installed: installedEntries });
    } catch (error) {
      return c.json(
        {
          error: 'Failed to install skill',
          details: error instanceof Error ? error.message : 'Unknown error',
        },
        500,
      );
    } finally {
      try {
        fs.rmSync(tempHome, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  },
);

// PATCH /workspace-config/skills/:id — enable/disable
workspaceConfigRoutes.patch(
  '/:jid/workspace-config/skills/:id',
  authMiddleware,
  async (c) => {
    const group = resolveGroup(c);
    if (!group)
      return c.json({ error: 'Group not found or access denied' }, 404);
    const denied = requireWorkspaceOwner(c, group);
    if (denied) return denied;

    const id = c.req.param('id');
    if (!validateSkillId(id)) {
      return c.json({ error: 'Invalid skill ID' }, 400);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      enabled?: unknown;
    };
    if (typeof body.enabled !== 'boolean') {
      return c.json({ error: 'enabled must be a boolean' }, 400);
    }
    const enabled = body.enabled;
    const skillsDir = getWorkspaceSkillsDir(group);
    const skillDir = path.join(skillsDir, id);

    if (!fs.existsSync(skillDir)) {
      return c.json({ error: 'Skill not found' }, 404);
    }
    if (!validateSkillPath(skillsDir, skillDir)) {
      return c.json({ error: 'Invalid skill path' }, 400);
    }

    const srcPath = path.join(
      skillDir,
      enabled ? 'SKILL.md.disabled' : 'SKILL.md',
    );
    const dstPath = path.join(
      skillDir,
      enabled ? 'SKILL.md' : 'SKILL.md.disabled',
    );

    if (!fs.existsSync(srcPath)) {
      return c.json(
        { error: 'Skill not found or already in desired state' },
        404,
      );
    }

    fs.renameSync(srcPath, dstPath);
    return c.json({ success: true });
  },
);

// DELETE /workspace-config/skills/:id — delete skill
workspaceConfigRoutes.delete(
  '/:jid/workspace-config/skills/:id',
  authMiddleware,
  async (c) => {
    const group = resolveGroup(c);
    if (!group)
      return c.json({ error: 'Group not found or access denied' }, 404);
    const denied = requireWorkspaceOwner(c, group);
    if (denied) return denied;

    const id = c.req.param('id');
    if (!validateSkillId(id)) {
      return c.json({ error: 'Invalid skill ID' }, 400);
    }

    const skillsDir = getWorkspaceSkillsDir(group);
    const skillDir = path.join(skillsDir, id);

    if (!fs.existsSync(skillDir)) {
      return c.json({ error: 'Skill not found' }, 404);
    }
    if (!validateSkillPath(skillsDir, skillDir)) {
      return c.json({ error: 'Invalid skill path' }, 400);
    }

    fs.rmSync(skillDir, { recursive: true, force: true });
    return c.json({ success: true });
  },
);

// ===========================
// MCP Servers API
// ===========================

// GET /workspace-config/mcp-servers — list workspace MCP servers
workspaceConfigRoutes.get(
  '/:jid/workspace-config/mcp-servers',
  authMiddleware,
  async (c) => {
    const group = resolveGroup(c);
    if (!group)
      return c.json({ error: 'Group not found or access denied' }, 404);

    const meta = readWorkspaceMeta(group);
    const settings = readWorkspaceSettings(group);
    const settingsMcp = isPlainRecord(settings.mcpServers)
      ? settings.mcpServers
      : {};

    // Merge: metadata has full info; also discover servers in settings.json
    // that aren't in metadata (e.g. manually added by user)
    const servers: Array<McpServerMeta & { id: string }> = [];

    // From metadata
    for (const [id, entry] of Object.entries(meta.mcpServers)) {
      servers.push({ id, ...entry });
    }

    // From settings.json (not in metadata = externally added)
    for (const [id, entry] of Object.entries(settingsMcp)) {
      if (Object.hasOwn(meta.mcpServers, id)) continue; // already covered
      if (!isPlainRecord(entry)) continue;
      const isHttpType = entry.type === 'http' || entry.type === 'sse';
      servers.push({
        id,
        enabled: true, // in settings.json = enabled
        addedAt: '',
        ...(isHttpType
          ? {
              type: entry.type as 'http' | 'sse',
              url: entry.url as string,
              ...(isPlainRecord(entry.headers)
                ? { headers: entry.headers as Record<string, string> }
                : {}),
            }
          : {
              command: entry.command as string,
              ...(Array.isArray(entry.args)
                ? { args: entry.args as string[] }
                : {}),
              ...(isPlainRecord(entry.env)
                ? { env: entry.env as Record<string, string> }
                : {}),
            }),
      });
    }

    return c.json({ servers });
  },
);

// POST /workspace-config/mcp-servers — add MCP server
workspaceConfigRoutes.post(
  '/:jid/workspace-config/mcp-servers',
  authMiddleware,
  async (c) => {
    const group = resolveGroup(c);
    if (!group)
      return c.json({ error: 'Group not found or access denied' }, 404);
    const denied = requireWorkspaceOwner(c, group);
    if (denied) return denied;

    const body = await c.req.json().catch(() => ({}));
    const { id, command, args, env, description, type, url, headers } =
      body as {
        id?: string;
        command?: string;
        args?: string[];
        env?: Record<string, string>;
        description?: string;
        type?: string;
        url?: string;
        headers?: Record<string, string>;
      };

    if (!id || typeof id !== 'string') {
      return c.json({ error: 'id is required' }, 400);
    }
    if (!/^[\w\-]+$/.test(id)) {
      return c.json({ error: 'Invalid server ID' }, 400);
    }

    const isHttpType = type === 'http' || type === 'sse';
    if (isHttpType) {
      if (!url || typeof url !== 'string') {
        return c.json({ error: 'url is required for http/sse type' }, 400);
      }
    } else {
      if (!command || typeof command !== 'string') {
        return c.json({ error: 'command is required' }, 400);
      }
    }

    const meta = readWorkspaceMeta(group);
    if (Object.hasOwn(meta.mcpServers, id)) {
      return c.json({ error: `Server "${id}" already exists` }, 409);
    }

    const entry: McpServerMeta = {
      enabled: true,
      addedAt: new Date().toISOString(),
      ...(description ? { description } : {}),
    };

    if (isHttpType) {
      entry.type = type as 'http' | 'sse';
      entry.url = url;
      if (headers && Object.keys(headers).length > 0) entry.headers = headers;
    } else {
      entry.command = command;
      if (args && args.length > 0) entry.args = args;
      if (env && Object.keys(env).length > 0) entry.env = env;
    }

    meta.mcpServers[id] = entry;
    writeWorkspaceMeta(group, meta);
    syncMcpToSettings(group, meta);

    return c.json({ success: true, server: { id, ...entry } });
  },
);

// PATCH /workspace-config/mcp-servers/:id — update/enable/disable
workspaceConfigRoutes.patch(
  '/:jid/workspace-config/mcp-servers/:id',
  authMiddleware,
  async (c) => {
    const group = resolveGroup(c);
    if (!group)
      return c.json({ error: 'Group not found or access denied' }, 404);
    const denied = requireWorkspaceOwner(c, group);
    if (denied) return denied;

    const id = c.req.param('id');
    if (!/^[\w\-]+$/.test(id)) {
      return c.json({ error: 'Invalid server ID' }, 400);
    }

    const body = await c.req.json().catch(() => ({}));
    const { command, args, env, enabled, description, url, headers } = body as {
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      enabled?: boolean;
      description?: string;
      url?: string;
      headers?: Record<string, string>;
    };

    const meta = readWorkspaceMeta(group);
    let entry = Object.hasOwn(meta.mcpServers, id)
      ? meta.mcpServers[id]
      : undefined;

    // If not in metadata, check settings.json for externally added servers
    if (!entry) {
      const settings = readWorkspaceSettings(group);
      const settingsMcp = isPlainRecord(settings.mcpServers)
        ? settings.mcpServers
        : {};
      const settingsEntry = Object.hasOwn(settingsMcp, id)
        ? settingsMcp[id]
        : undefined;
      if (!isPlainRecord(settingsEntry)) {
        return c.json({ error: 'Server not found' }, 404);
      }
      // Import from settings into metadata
      const isHttp =
        settingsEntry.type === 'http' || settingsEntry.type === 'sse';
      entry = {
        enabled: true,
        addedAt: '',
        ...(isHttp
          ? {
              type: settingsEntry.type as 'http' | 'sse',
              url: settingsEntry.url as string,
              ...(isPlainRecord(settingsEntry.headers)
                ? { headers: settingsEntry.headers as Record<string, string> }
                : {}),
            }
          : {
              command: settingsEntry.command as string,
              ...(Array.isArray(settingsEntry.args)
                ? { args: settingsEntry.args as string[] }
                : {}),
              ...(isPlainRecord(settingsEntry.env)
                ? { env: settingsEntry.env as Record<string, string> }
                : {}),
            }),
      };
      meta.mcpServers[id] = entry;
    }

    if (command !== undefined) entry.command = command;
    if (args !== undefined) entry.args = args;
    if (env !== undefined) entry.env = env;
    if (url !== undefined) entry.url = url;
    if (headers !== undefined) entry.headers = headers;
    if (typeof enabled === 'boolean') entry.enabled = enabled;
    if (description !== undefined) {
      entry.description =
        typeof description === 'string' ? description : undefined;
    }

    writeWorkspaceMeta(group, meta);
    syncMcpToSettings(group, meta);

    return c.json({ success: true, server: { id, ...entry } });
  },
);

// DELETE /workspace-config/mcp-servers/:id — delete MCP server
workspaceConfigRoutes.delete(
  '/:jid/workspace-config/mcp-servers/:id',
  authMiddleware,
  async (c) => {
    const group = resolveGroup(c);
    if (!group)
      return c.json({ error: 'Group not found or access denied' }, 404);
    const denied = requireWorkspaceOwner(c, group);
    if (denied) return denied;

    const id = c.req.param('id');
    if (!/^[\w\-]+$/.test(id)) {
      return c.json({ error: 'Invalid server ID' }, 400);
    }

    const meta = readWorkspaceMeta(group);
    const hadMeta = Object.hasOwn(meta.mcpServers, id);
    delete meta.mcpServers[id];

    // Also remove from settings.json directly
    const settings = readWorkspaceSettings(group);
    const settingsMcp = isPlainRecord(settings.mcpServers)
      ? settings.mcpServers
      : {};
    const hadSettings = Object.hasOwn(settingsMcp, id);

    if (!hadMeta && !hadSettings) {
      return c.json({ error: 'Server not found' }, 404);
    }

    if (hadMeta) {
      writeWorkspaceMeta(group, meta);
    }
    syncMcpToSettings(group, meta, settings, id);

    return c.json({ success: true });
  },
);

export default workspaceConfigRoutes;
