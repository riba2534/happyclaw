import fs from 'fs';
import { dropMfaChallengesForUser, removeTwoFactor } from '../auth-mfa.js';
import { dropPasskeyRegistrationChallenges } from '../passkeys.js';
import {
  deletePasskeysForUser,
  loginFactorSummary,
} from '../auth-factor-store.js';
import path from 'path';
import { Hono, type Context } from 'hono';
import type { Variables } from '../web-context.js';
import {
  authMiddleware,
  usersManageMiddleware,
  inviteManageMiddleware,
  auditViewMiddleware,
} from '../middleware/auth.js';
import {
  AdminCreateUserSchema,
  AdminPatchUserSchema,
  InviteCreateSchema,
} from '../schemas.js';
import {
  checkCurrentPassword,
  isUsernameConflictError,
  replacedSessionResponse,
  toUserPublic,
} from './auth.js';
import type {
  AuthUser,
  InviteCode,
  Permission,
  PermissionTemplateKey,
  AuthEventType,
  UserSession,
} from '../types.js';
import { invalidateUserSessions, getWebDeps } from '../web-context.js';
import { revokeGuestSessionsForOwner } from '../guest-accounts.js';
import { imManager } from '../im-manager.js';
import {
  listUsers,
  getUserById,
  getUserByUsername,
  createUser,
  updateUserFields,
  updateUserFieldsAndForceRuntimesToHost,
  deleteUser,
  restoreUser,
  deleteUserSession,
  deleteUserSessionsByUserId,
  replaceUserSessions,
  getActiveAdminCount,
  logAuthEvent,
  getAllRegisteredGroups,
  getAllInviteCodes,
  getInviteCode,
  createInviteCode as dbCreateInviteCode,
  deleteInviteCode,
  queryAuthAuditLogs,
  getRegisteredGroup,
  deleteGuestUser,
  deleteGuestWorkspaceGrantsForGuest,
} from '../db.js';
import {
  validateUsername,
  validatePassword,
  generateUserId,
  hashPassword,
  generateInviteCode,
  generateSessionToken,
  sessionExpiresAt,
} from '../auth.js';
import {
  normalizePermissions,
  ALL_PERMISSIONS,
  PERMISSION_TEMPLATES,
  resolveTemplate,
  hasPermission,
} from '../permissions.js';
import { getClientIp, escapeCsvField } from '../utils.js';
import { DATA_DIR } from '../config.js';
import {
  ACCESS_REVOKED_SAFETY_SOURCE,
  collectWorkspaceRuntimeJids,
  quiesceWorkspaceRunnersAroundCommit,
  stopRuntimesAfterRevocation,
  WorkspaceRuntimeQuiesceError,
} from '../agent-profile-runtime.js';
import {
  beginHostPrivilegeRevocation,
  endHostPrivilegeRevocation,
} from '../host-execution-policy.js';
import { terminateScriptsForOwner } from '../script-runner.js';
import { logger } from '../logger.js';
import {
  SYSTEM_CAPABILITY_LOCK_KEY,
  userCapabilityLockKey,
  withCapabilityScopeLocks,
} from '../capability-lock.js';
import {
  ADMIN_HOST_ONLY_RUNTIME_SAFETY_SOURCE,
  clearAdminHostOnlyCleanupPending,
  getPendingAdminHostOnlyCleanupFolders,
  markAdminHostOnlyCleanupPending,
} from '../admin-host-only-runtime.js';
import {
  isAdminHostOnlyEffective,
  isSingleUserHost,
} from '../deployment-mode.js';
import {
  SingleUserHostConflictError,
  singleUserHostRefusal,
} from '../single-user-host-guard.js';
import { onPasswordHashBusy } from '../password-hash-busy.js';

const adminRoutes = new Hono<{ Variables: Variables }>();
// Creating a user or resetting a password hashes on the bounded bcrypt pool.
adminRoutes.onError(onPasswordHashBusy);

function getUserWorkspaceRuntimeTargets(userId: string) {
  const seenFolders = new Set<string>();
  return Object.entries(getAllRegisteredGroups())
    .filter(([, group]) => {
      if (group.created_by !== userId || seenFolders.has(group.folder)) {
        return false;
      }
      seenFolders.add(group.folder);
      return true;
    })
    .map(([jid, group]) => ({ folder: group.folder, primaryJid: jid }));
}

/**
 * Stop a member's containers, or what an administrator without Host rights
 * left running, after the account was disabled or deleted; they
 * would otherwise keep their mounts until they exit. The account change is
 * already committed, so a runtime that will not stop never keeps someone
 * signed in. Returns the 503 to answer with, or null.
 */
async function stopDeactivatedAccount(
  c: Context,
  userId: string,
  committed: '停用' | '删除',
): Promise<Response | null> {
  const deps = getWebDeps();
  if (!deps) return null;
  try {
    await stopRuntimesAfterRevocation(
      deps,
      getUserWorkspaceRuntimeTargets(userId),
      `Account ${userId} was disabled or deleted`,
    );
    return null;
  } catch (err) {
    if (!(err instanceof WorkspaceRuntimeQuiesceError)) throw err;
    return c.json(
      {
        error: `账号已${committed}，但容器还没停下，可重试`,
        persisted: true,
        retryable: true,
      },
      503,
    );
  }
}

async function commitHostPrivilegeRevocation<T>(
  userId: string,
  reason: string,
  commit: () => T,
): Promise<T> {
  const targets = getUserWorkspaceRuntimeTargets(userId);
  const deps = getWebDeps();
  if (targets.length > 0 && !deps) {
    throw new WorkspaceRuntimeQuiesceError('pre_commit', [
      { jid: userId, err: new Error('Runtime dependencies unavailable') },
    ]);
  }

  beginHostPrivilegeRevocation(userId);
  try {
    await terminateScriptsForOwner(userId);
    let value: T;
    if (deps && targets.length > 0) {
      const result = await quiesceWorkspaceRunnersAroundCommit(
        deps,
        targets,
        {
          reason,
          revokesAccess: true,
          onPostCommitFailure: (runtimeJids) =>
            deps.queue.blockGroupsForRuntimeSafety(
              runtimeJids,
              `${reason}: post-commit runtime cleanup failed`,
              ACCESS_REVOKED_SAFETY_SOURCE,
            ),
        },
        commit,
      );
      value = result.value;
      // Left by an earlier attempt whose runtimes have now stopped.
      deps.queue.unblockGroupsForRuntimeSafety(
        result.runtimeJids,
        ACCESS_REVOKED_SAFETY_SOURCE,
      );
    } else {
      value = commit();
    }
    try {
      // Close the script start-before-commit race. New starts are denied by
      // beginHostPrivilegeRevocation; this second pass catches any process
      // registered immediately before the gate became visible.
      await terminateScriptsForOwner(userId);
    } catch (err) {
      throw new WorkspaceRuntimeQuiesceError(
        'post_commit',
        [{ jid: `${userId}:scripts`, err }],
        value,
      );
    }
    return value;
  } finally {
    endHostPrivilegeRevocation(userId);
  }
}

async function commitActiveAdminHostOnlyGrant(
  userId: string,
  updates: Parameters<typeof updateUserFields>[1],
  reason: string,
  /** Runs synchronously right before the write; throws to abort it. */
  beforeWrite: () => void,
): Promise<void> {
  const targets = getUserWorkspaceRuntimeTargets(userId);
  const folders = targets.map((target) => target.folder);
  const deps = getWebDeps();
  if (targets.length > 0 && !deps) {
    throw new WorkspaceRuntimeQuiesceError('pre_commit', [
      { jid: userId, err: new Error('Runtime dependencies unavailable') },
    ]);
  }

  const commit = () => {
    beforeWrite();
    const migration = updateUserFieldsAndForceRuntimesToHost(userId, updates);
    if (deps) {
      const liveGroups = deps.getRegisteredGroups();
      for (const { jid } of migration.affectedGroups) {
        const fresh = getRegisteredGroup(jid);
        if (fresh) liveGroups[jid] = fresh;
      }
    }
  };

  if (!deps || targets.length === 0) {
    commit();
    return;
  }

  const result = await quiesceWorkspaceRunnersAroundCommit(
    deps,
    targets,
    {
      reason,
      onPostCommitFailure: (runtimeJids) => {
        markAdminHostOnlyCleanupPending(folders);
        deps.queue.blockGroupsForRuntimeSafety?.(
          runtimeJids,
          `${reason}: post-commit runtime cleanup failed`,
          ADMIN_HOST_ONLY_RUNTIME_SAFETY_SOURCE,
        );
      },
    },
    commit,
  );
  clearAdminHostOnlyCleanupPending(folders);
  deps.queue.unblockGroupsForRuntimeSafety?.(
    result.runtimeJids,
    ADMIN_HOST_ONLY_RUNTIME_SAFETY_SOURCE,
  );
}

// ISO 8601 日期格式验证正则（审计日志查询 from/to 参数）
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * 防止特权升级：非 admin actor 不应能对持有自己未持有权限的目标做 destructive
 * 操作（改密码、改状态、删除/恢复、撤所有 session）。返回 null = 通过；返回
 * Response = 403 失败响应。
 *
 * Admin role 拥有 ALL_PERMISSIONS，自然不会触发；target 是 admin 的情况由各
 * handler 自己的 `target.role === 'admin'` 早 return 拦截。
 */
function denyEscalationToTarget(
  c: any,
  actor: AuthUser,
  target: {
    role: string;
    permissions?: readonly Permission[];
    guest_owner_id?: string | null;
  },
  action: string,
): Response | null {
  if (actor.role === 'admin') return null;
  if (target.role === 'admin') return null;
  // A guest holds no permissions but reads its owner's granted workspaces:
  // resetting its password or re-enabling it would hand those over. Owners
  // manage their own guests through /api/guests, which keeps an admin's
  // disable in force; here only an admin may.
  if (target.role === 'guest') {
    return c.json(
      { error: `Forbidden: only admin can ${action} a guest account` },
      403,
    );
  }
  const actorPerms = new Set<Permission>(actor.permissions);
  const extra = (target.permissions ?? []).filter((p) => !actorPerms.has(p));
  if (extra.length === 0) return null;
  return c.json(
    {
      error: `Forbidden: cannot ${action} a user who holds permissions you don't [${extra.join(', ')}]`,
    },
    403,
  );
}

// --- User Management ---

// GET /api/admin/users - 获取用户列表
adminRoutes.get('/users', authMiddleware, usersManageMiddleware, (c) => {
  const query = c.req.query('q') || '';
  const roleRaw = c.req.query('role') || 'all';
  const statusRaw = c.req.query('status') || 'all';
  const page = parseInt(c.req.query('page') || '1', 10);
  const pageSize = parseInt(c.req.query('pageSize') || '50', 10);
  const role =
    roleRaw === 'admin' || roleRaw === 'member' || roleRaw === 'guest'
      ? roleRaw
      : 'all';
  const status =
    statusRaw === 'active' ||
    statusRaw === 'disabled' ||
    statusRaw === 'deleted'
      ? statusRaw
      : 'all';

  const result = listUsers({
    query,
    role,
    status,
    page: Number.isFinite(page) ? page : 1,
    pageSize: Number.isFinite(pageSize) ? pageSize : 50,
  });
  const factors = loginFactorSummary(result.users.map((user) => user.id));
  return c.json({
    ...result,
    users: result.users.map((user) => ({
      ...user,
      ...factors.get(user.id),
    })),
  });
});

// GET /api/admin/permission-templates - 获取权限模板
adminRoutes.get('/permission-templates', authMiddleware, (c) => {
  const user = c.get('user') as AuthUser;
  if (
    !hasPermission(user, 'manage_users') &&
    !hasPermission(user, 'manage_invites')
  ) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  return c.json({
    permissions: ALL_PERMISSIONS,
    templates: Object.values(PERMISSION_TEMPLATES).map((item) => ({
      key: item.key,
      label: item.label,
      role: item.role,
      permissions: item.permissions,
    })),
  });
});

// POST /api/admin/users - 创建用户
adminRoutes.post('/users', authMiddleware, usersManageMiddleware, async (c) => {
  if (isSingleUserHost()) return singleUserHostRefusal(c);
  const body = await c.req.json().catch(() => ({}));
  const validation = AdminCreateUserSchema.safeParse(body);
  if (!validation.success) {
    return c.json(
      { error: 'Invalid request', details: validation.error.format() },
      400,
    );
  }

  const {
    username: rawUsername,
    password,
    display_name,
    role,
    permissions,
    must_change_password,
    notes,
  } = validation.data;
  const actor = c.get('user') as AuthUser;

  const usernameError = validateUsername(rawUsername);
  if (usernameError) return c.json({ error: usernameError }, 400);
  // Username 归一化（与 login / register / setup 一致）。
  const username = rawUsername.toLowerCase();

  if (getUserByUsername(username)) {
    return c.json({ error: 'Username already taken' }, 409);
  }

  const passwordError = validatePassword(password);
  if (passwordError) return c.json({ error: passwordError }, 400);

  const now = new Date().toISOString();
  const userId = generateUserId();
  const passwordHash = await hashPassword(password);
  // The mode may have switched while the password was hashing.
  if (isSingleUserHost()) return singleUserHostRefusal(c);

  const finalRole = role || 'member';
  const finalPermissions = normalizePermissions(
    permissions ?? (finalRole === 'admin' ? ALL_PERMISSIONS : []),
  );

  if (actor.role !== 'admin') {
    if (finalRole === 'admin') {
      return c.json(
        { error: 'Forbidden: only admin can create admin users' },
        403,
      );
    }
    const allowed = new Set(actor.permissions);
    const forbidden = finalPermissions.filter((perm) => !allowed.has(perm));
    if (forbidden.length > 0) {
      return c.json(
        {
          error: `Forbidden: cannot grant permissions [${forbidden.join(', ')}]`,
        },
        403,
      );
    }
  }

  try {
    createUser({
      id: userId,
      username,
      password_hash: passwordHash,
      display_name: display_name || username,
      role: finalRole,
      status: 'active',
      permissions: finalPermissions,
      must_change_password: must_change_password ?? true,
      notes: notes ?? null,
      created_at: now,
      updated_at: now,
    });
  } catch (err) {
    if (isUsernameConflictError(err)) {
      return c.json({ error: 'Username already taken' }, 409);
    }
    throw err;
  }

  logAuthEvent({
    event_type: 'user_created',
    username,
    actor_username: actor.username,
    ip_address: getClientIp(c),
    details: {
      role: finalRole,
      permissions: finalPermissions,
      must_change_password: must_change_password ?? true,
    },
  });

  const newUser = getUserById(userId)!;
  return c.json({ success: true, user: toUserPublic(newUser) }, 201);
});

// PATCH /api/admin/users/:id - 更新用户
adminRoutes.patch(
  '/users/:id',
  authMiddleware,
  usersManageMiddleware,
  async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const validation = AdminPatchUserSchema.safeParse(body);
    if (!validation.success) {
      return c.json(
        { error: 'Invalid request', details: validation.error.format() },
        400,
      );
    }
    // One's own password takes the current one, as in Settings: a stolen
    // session must not reset it and then pass the password re-check that
    // adding a passkey asks for. Counted like a login attempt.
    if (
      validation.data.password !== undefined &&
      id === (c.get('user') as AuthUser).id
    ) {
      const denied = await checkCurrentPassword(
        c,
        c.get('user') as AuthUser,
        validation.data.current_password ?? '',
      );
      if (denied) return denied;
    }

    return withCapabilityScopeLocks(
      [SYSTEM_CAPABILITY_LOCK_KEY, userCapabilityLockKey(id)],
      async () => {
        const target = getUserById(id);
        if (!target) return c.json({ error: 'User not found' }, 404);
        // Reactivating or promoting would add a second active user (or
        // admin); disabling, deleting and editing stay allowed. Checked
        // again right before each write, after the awaits below.
        const addsActiveUser =
          (validation.data.status === 'active' && target.status !== 'active') ||
          (validation.data.role === 'admin' && target.role !== 'admin');
        const refusedBySingleUserHost = () =>
          addsActiveUser && isSingleUserHost();
        if (refusedBySingleUserHost()) return singleUserHostRefusal(c);

        const actor = c.get('user') as AuthUser;
        if (actor.role !== 'admin' && target.role === 'admin') {
          return c.json(
            { error: 'Forbidden: only admin can manage admin users' },
            403,
          );
        }
        // 防止特权升级：非 admin 不能对持有自己未持有权限的目标做 destructive 操作
        // （改密码、改状态、改/撤 session、删除 / 恢复、改权限）。否则一个仅持
        // `manage_users` 的账号可重置密码登录目标账号、继承目标的权限（典型路径：
        // user_admin → 持有 manage_system_config 的 member → 全套 provider 配置）。
        //
        // 注意 permissions 也必须纳入 trigger：否则两步绕过 (1) PATCH permissions=[]
        // 把 target 权限抹平 → (2) PATCH password=X 此时 target.permissions 已为空
        // → denyEscalationToTarget 通过 → 接管账号。
        const triggersPrivCheck =
          validation.data.password !== undefined ||
          validation.data.status !== undefined ||
          validation.data.disable_reason !== undefined ||
          validation.data.permissions !== undefined;
        if (triggersPrivCheck) {
          const denial = denyEscalationToTarget(c, actor, target, 'modify');
          if (denial) return denial;
        }
        // Guest accounts are owned by their creator (POST /api/guests). Admin
        // user management may rename, disable, delete or reset them, but a
        // guest can never be promoted, nor a member/admin demoted to guest.
        if (
          target.role === 'guest' &&
          (validation.data.role !== undefined ||
            (validation.data.permissions !== undefined &&
              validation.data.permissions.length > 0))
        ) {
          return c.json(
            { error: 'Guest accounts cannot change role or permissions' },
            400,
          );
        }
        if (
          actor.role !== 'admin' &&
          validation.data.role !== undefined &&
          validation.data.role !== target.role
        ) {
          return c.json(
            { error: 'Forbidden: only admin can change roles' },
            403,
          );
        }
        if (target.id === actor.id) {
          if (validation.data.role && validation.data.role !== 'admin') {
            return c.json({ error: 'Cannot remove your own admin role' }, 400);
          }
          if (
            validation.data.status === 'disabled' ||
            validation.data.status === 'deleted'
          ) {
            return c.json({ error: 'Cannot disable your own account' }, 400);
          }
        }

        const nextRole = validation.data.role ?? target.role;
        const nextStatus = validation.data.status ?? target.status;
        const targetIsActiveAdmin =
          target.role === 'admin' && target.status === 'active';
        const targetRemainsActiveAdmin =
          nextRole === 'admin' && nextStatus === 'active';
        if (
          targetIsActiveAdmin &&
          !targetRemainsActiveAdmin &&
          getActiveAdminCount() <= 1
        ) {
          return c.json({ error: 'Cannot remove the last active admin' }, 400);
        }

        const postCommitActions: Array<() => void> = [];
        let postCommitActionsRan = false;
        const runPostCommitActions = () => {
          if (postCommitActionsRan) return;
          postCommitActionsRan = true;
          for (const action of postCommitActions) action();
        };
        const updates: Parameters<typeof updateUserFields>[1] = {};

        if (validation.data.role !== undefined) {
          updates.role = validation.data.role;
          if (
            validation.data.permissions === undefined &&
            validation.data.role !== target.role
          ) {
            updates.permissions =
              validation.data.role === 'admin' ? [...ALL_PERMISSIONS] : [];
          }
          if (validation.data.role !== target.role) {
            postCommitActions.push(() => {
              invalidateUserSessions(id);
              logAuthEvent({
                event_type: 'role_changed',
                username: target.username,
                actor_username: actor.username,
                ip_address: getClientIp(c),
                details: { from: target.role, to: validation.data.role },
              });
              logAuthEvent({
                event_type: 'session_revoked',
                username: target.username,
                actor_username: actor.username,
                ip_address: getClientIp(c),
                details: { action: 'role_change' },
              });
            });
          }
        }

        if (validation.data.permissions !== undefined) {
          const nextPermissions = normalizePermissions(
            validation.data.permissions,
          );
          if (actor.role !== 'admin') {
            const allowed = new Set(actor.permissions);
            // 不能赋予 actor 自己没有的权限（grant 上限）。
            const forbidden = nextPermissions.filter(
              (perm) => !allowed.has(perm),
            );
            if (forbidden.length > 0) {
              return c.json(
                {
                  error: `Forbidden: cannot assign permissions [${forbidden.join(', ')}]`,
                },
                403,
              );
            }
            // 也不能撤掉 actor 自己没有的权限（remove 对称约束）。否则可以
            // 二步走绕过 denyEscalationToTarget：先 PATCH permissions=[]
            // 把目标权限抹平，再 PATCH password=X 接管账号。
            const targetPerms = target.permissions ?? [];
            const removed = targetPerms.filter(
              (p) => !nextPermissions.includes(p),
            );
            const removedForbidden = removed.filter((p) => !allowed.has(p));
            if (removedForbidden.length > 0) {
              return c.json(
                {
                  error: `Forbidden: cannot remove permissions [${removedForbidden.join(', ')}] you don't hold`,
                },
                403,
              );
            }
          }
          updates.permissions = nextPermissions;
          // 权限变更也走作废逻辑，与角色变更对齐。比较使用规范化后的 permissions
          // 排序+JSON 字符串比对，避免顺序差异误判为变更。
          const prevSorted = JSON.stringify(
            [...(target.permissions ?? [])].sort(),
          );
          const nextSorted = JSON.stringify([...nextPermissions].sort());
          if (prevSorted !== nextSorted) {
            postCommitActions.push(() => {
              invalidateUserSessions(id);
              logAuthEvent({
                event_type: 'session_revoked',
                username: target.username,
                actor_username: actor.username,
                ip_address: getClientIp(c),
                details: { action: 'permissions_change' },
              });
            });
          }
        }

        if (validation.data.notes !== undefined) {
          updates.notes = validation.data.notes;
        }

        if (validation.data.status !== undefined) {
          if (validation.data.status === 'deleted') {
            updates.status = 'deleted';
            updates.deleted_at = new Date().toISOString();
            updates.disable_reason =
              validation.data.disable_reason ??
              target.disable_reason ??
              'deleted_by_admin';
            postCommitActions.push(() => {
              invalidateUserSessions(id);
              deleteUserSessionsByUserId(id);
              dropMfaChallengesForUser(id);
              dropPasskeyRegistrationChallenges(id);
              revokeGuestSessionsForOwner(id);
              if (target.role === 'guest') {
                deleteGuestWorkspaceGrantsForGuest(id);
              }
              void imManager
                .disconnectAllUserChannels(id)
                .catch(() => undefined);
              logAuthEvent({
                event_type: 'user_deleted',
                username: target.username,
                actor_username: actor.username,
                ip_address: getClientIp(c),
              });
            });
          } else if (validation.data.status === 'disabled') {
            updates.status = 'disabled';
            updates.disable_reason =
              validation.data.disable_reason ?? 'disabled_by_admin';
            postCommitActions.push(() => {
              invalidateUserSessions(id);
              deleteUserSessionsByUserId(id);
              // A pending 2FA login must not survive being re-enabled.
              dropMfaChallengesForUser(id);
              revokeGuestSessionsForOwner(id);
              void imManager
                .disconnectAllUserChannels(id)
                .catch(() => undefined);
              logAuthEvent({
                event_type: 'user_disabled',
                username: target.username,
                actor_username: actor.username,
                ip_address: getClientIp(c),
              });
            });
          } else if (validation.data.status === 'active') {
            updates.status = 'active';
            updates.disable_reason = null;
            if (target.status === 'disabled' || target.status === 'deleted') {
              // Keep reconnection in the idempotent post-commit set so it also
              // runs when the account update persisted but runtime teardown
              // returns a retryable 503.
              postCommitActions.push(() => {
                void getWebDeps()
                  ?.reconnectUserIMChannels?.(id)
                  .catch(() => undefined);
              });
            }
            if (target.status === 'disabled') {
              postCommitActions.push(() => {
                logAuthEvent({
                  event_type: 'user_enabled',
                  username: target.username,
                  actor_username: actor.username,
                  ip_address: getClientIp(c),
                });
              });
            }
            if (target.status === 'deleted') {
              updates.deleted_at = null;
              postCommitActions.push(() => {
                logAuthEvent({
                  event_type: 'user_restored',
                  username: target.username,
                  actor_username: actor.username,
                  ip_address: getClientIp(c),
                });
              });
            }
          }
        }
        if (validation.data.display_name !== undefined)
          updates.display_name = validation.data.display_name;
        if (
          validation.data.disable_reason !== undefined &&
          validation.data.status !== 'disabled'
        ) {
          updates.disable_reason = validation.data.disable_reason;
        }

        const isSelfPasswordReset =
          validation.data.password !== undefined && id === actor.id;
        // An admin resetting their own password stays signed in on this
        // device under a new session, which keeps its Web Push subscription.
        const issuedAt = new Date().toISOString();
        const selfSession: UserSession | null = isSelfPasswordReset
          ? {
              id: generateSessionToken(),
              user_id: actor.id,
              ip_address: getClientIp(c),
              user_agent: c.req.header('user-agent') || null,
              created_at: issuedAt,
              expires_at: sessionExpiresAt(),
              last_active_at: issuedAt,
            }
          : null;
        if (validation.data.password !== undefined) {
          updates.password_hash = await hashPassword(validation.data.password);
          // Only force password change when resetting OTHER user's password
          // Admin resetting their own password should not trigger forced change
          if (id !== actor.id) {
            updates.must_change_password = true;
          }
          postCommitActions.push(() => {
            invalidateUserSessions(id);
            if (selfSession) {
              replaceUserSessions(id, c.get('sessionId'), selfSession);
            } else {
              deleteUserSessionsByUserId(id);
            }
            logAuthEvent({
              event_type: 'password_changed',
              username: target.username,
              actor_username: actor.username,
              ip_address: getClientIp(c),
              details: { admin_reset: true },
            });
            logAuthEvent({
              event_type: 'session_revoked',
              username: target.username,
              actor_username: actor.username,
              ip_address: getClientIp(c),
              details: { action: 'password_reset_revoke_all' },
            });
          });
        }

        if (Object.keys(updates).length > 0) {
          postCommitActions.push(() => {
            logAuthEvent({
              event_type: 'user_updated',
              username: target.username,
              actor_username: actor.username,
              ip_address: getClientIp(c),
              details: { fields: Object.keys(updates) },
            });
          });
        }

        if (refusedBySingleUserHost()) return singleUserHostRefusal(c);
        let updateAlreadyCommitted = false;
        const revokesHostPrivilege =
          targetIsActiveAdmin && !targetRemainsActiveAdmin;
        // Also when already inactive, so retrying after a 503 stops the rest.
        const deactivatesMember =
          target.role === 'member' &&
          validation.data.status !== undefined &&
          nextStatus !== 'active';
        const userRuntimeFolders = new Set(
          getUserWorkspaceRuntimeTargets(id).map((item) => item.folder),
        );
        const hasPendingHostOnlyCleanup =
          getPendingAdminHostOnlyCleanupFolders().some((folder) =>
            userRuntimeFolders.has(folder),
          );
        const grantsHostOnlyAdminRuntime =
          targetRemainsActiveAdmin &&
          isAdminHostOnlyEffective() &&
          (!targetIsActiveAdmin || hasPendingHostOnlyCleanup);
        // The revocation gate still up means a runtime survived disabling or
        // demoting the account: stop that before the account is usable again,
        // and when an administrator's change is retried. Only the workspaces
        // behind it; another source's gate says nothing about the account.
        const deps = getWebDeps();
        const leftoverTargets =
          deps &&
          !targetIsActiveAdmin &&
          !deactivatesMember &&
          (validation.data.status !== undefined ||
            validation.data.role !== undefined)
            ? getUserWorkspaceRuntimeTargets(id).filter((item) =>
                collectWorkspaceRuntimeJids(deps, [item]).some((jid) =>
                  deps.queue.isGroupRuntimeSafetyBlocked(
                    jid,
                    ACCESS_REVOKED_SAFETY_SOURCE,
                  ),
                ),
              )
            : [];
        if (deps && leftoverTargets.length > 0) {
          try {
            await stopRuntimesAfterRevocation(
              deps,
              leftoverTargets,
              `Account ${id} still had runtimes from before`,
            );
          } catch (err) {
            if (!(err instanceof WorkspaceRuntimeQuiesceError)) throw err;
            return c.json(
              {
                error: '之前没停下的容器还在运行，这次修改没有保存，可重试',
                persisted: false,
                retryable: true,
              },
              503,
            );
          }
          if (refusedBySingleUserHost()) return singleUserHostRefusal(c);
        }
        if (grantsHostOnlyAdminRuntime) {
          try {
            await commitActiveAdminHostOnlyGrant(
              id,
              updates,
              `Administrator ${id} gained active host-only privileges`,
              () => {
                if (refusedBySingleUserHost()) {
                  throw new SingleUserHostConflictError();
                }
              },
            );
            updateAlreadyCommitted = true;
          } catch (err) {
            if (err instanceof SingleUserHostConflictError) {
              return singleUserHostRefusal(c);
            }
            if (!(err instanceof WorkspaceRuntimeQuiesceError)) throw err;
            logger.error(
              { err, userId: id, persisted: err.persisted },
              'Failed to apply active administrator host-only runtime policy',
            );
            if (err.persisted) runPostCommitActions();
            // No cookie goes out: end the session it would have been.
            if (selfSession) deleteUserSession(selfSession.id);
            return c.json(
              {
                error: err.persisted
                  ? 'Account changed, but one or more previous runtimes could not be stopped; retry the same request'
                  : 'Could not stop active runtimes; account was not changed',
                persisted: err.persisted,
                retryable: true,
              },
              503,
            );
          }
        } else if (revokesHostPrivilege) {
          try {
            await commitHostPrivilegeRevocation(
              id,
              `Administrator ${id} lost active host privileges`,
              () => updateUserFields(id, updates),
            );
            updateAlreadyCommitted = true;
          } catch (err) {
            if (!(err instanceof WorkspaceRuntimeQuiesceError)) throw err;
            logger.error(
              { err, userId: id, persisted: err.persisted },
              'Failed to revoke active administrator host privileges',
            );
            if (err.persisted) runPostCommitActions();
            // No cookie goes out: end the session it would have been.
            if (selfSession) deleteUserSession(selfSession.id);
            return c.json(
              {
                error: err.persisted
                  ? 'Account changed, but one or more host runtimes could not be stopped'
                  : 'Could not stop active runtimes; account was not changed',
                persisted: err.persisted,
                retryable: true,
              },
              503,
            );
          }
        }
        if (!updateAlreadyCommitted) updateUserFields(id, updates);
        runPostCommitActions();
        if (deactivatesMember) {
          const failed = await stopDeactivatedAccount(
            c,
            id,
            nextStatus === 'deleted' ? '删除' : '停用',
          );
          if (failed) return failed;
        }
        const updated = getUserById(id)!;

        // When admin resets their own password, hand over the new session
        if (selfSession) {
          return replacedSessionResponse(c, updated, selfSession.id);
        }

        return c.json({ success: true, user: toUserPublic(updated) });
      },
    );
  },
);

// DELETE /api/admin/users/:id - 删除用户
adminRoutes.delete(
  '/users/:id',
  authMiddleware,
  usersManageMiddleware,
  async (c) => {
    const id = c.req.param('id');
    const target = getUserById(id);
    if (!target) return c.json({ error: 'User not found' }, 404);

    const actor = c.get('user') as AuthUser;
    if (actor.role !== 'admin' && target.role === 'admin') {
      return c.json(
        { error: 'Forbidden: only admin can delete admin users' },
        403,
      );
    }
    {
      const denial = denyEscalationToTarget(c, actor, target, 'delete');
      if (denial) return denial;
    }
    if (target.id === actor.id) {
      return c.json({ error: 'Cannot delete yourself' }, 400);
    }
    if (
      target.role === 'admin' &&
      target.status === 'active' &&
      getActiveAdminCount() <= 1
    ) {
      return c.json({ error: 'Cannot delete the last active admin' }, 400);
    }
    const losesHostPrivilege =
      target.role === 'admin' && target.status === 'active';
    try {
      if (losesHostPrivilege) {
        await commitHostPrivilegeRevocation(
          id,
          `Administrator ${id} was deleted`,
          () => deleteUser(id),
        );
      } else if (target.role === 'guest') {
        // Also drops the guest's grants and pinned rows.
        deleteGuestUser(id);
      } else {
        deleteUser(id);
      }
    } catch (err) {
      if (!(err instanceof WorkspaceRuntimeQuiesceError)) throw err;
      if (err.persisted) {
        invalidateUserSessions(id);
        deleteUserSessionsByUserId(id);
        dropMfaChallengesForUser(id);
        dropPasskeyRegistrationChallenges(id);
        revokeGuestSessionsForOwner(id);
        void imManager.disconnectAllUserChannels(id).catch(() => undefined);
      }
      return c.json(
        {
          error: err.persisted
            ? 'User was deleted, but one or more runtimes could not be stopped'
            : 'Could not stop active runtimes; user was not deleted',
          persisted: err.persisted,
          retryable: true,
        },
        503,
      );
    }
    // 与 PATCH status='deleted' 路径对齐：清缓存 + 断 IM 连接，否则前端调
    // DELETE 之后 sessionCache 仍是 active 状态、IM bot 持续响应群消息直到重启。
    invalidateUserSessions(id);
    dropMfaChallengesForUser(id);
    dropPasskeyRegistrationChallenges(id);
    revokeGuestSessionsForOwner(id);
    void imManager.disconnectAllUserChannels(id).catch(() => undefined);

    // Cleanup avatar files for deleted user
    try {
      const avatarsDir = path.join(DATA_DIR, 'avatars');
      if (fs.existsSync(avatarsDir)) {
        const files = fs
          .readdirSync(avatarsDir)
          .filter((f) => f.startsWith(`${id}-`));
        for (const file of files) {
          fs.unlinkSync(path.join(avatarsDir, file));
        }
      }
    } catch (e) {
      // Avatar cleanup failure should not block user deletion
      logger.warn({ error: e, userId: id }, 'Failed to cleanup avatar files');
    }

    logAuthEvent({
      event_type: 'user_deleted',
      username: target.username,
      actor_username: actor.username,
      ip_address: getClientIp(c),
      details: { action: 'deleted' },
    });

    if (target.role !== 'guest' && !losesHostPrivilege) {
      const failed = await stopDeactivatedAccount(c, id, '删除');
      if (failed) return failed;
    }

    return c.json({ success: true });
  },
);

// POST /api/admin/users/:id/restore - 恢复已删除用户
adminRoutes.post(
  '/users/:id/restore',
  authMiddleware,
  usersManageMiddleware,
  (c) => {
    const id = c.req.param('id');
    const target = getUserById(id);
    if (!target) return c.json({ error: 'User not found' }, 404);
    const actor = c.get('user') as AuthUser;
    if (actor.role !== 'admin' && target.role === 'admin') {
      return c.json(
        { error: 'Forbidden: only admin can restore admin users' },
        403,
      );
    }
    {
      const denial = denyEscalationToTarget(c, actor, target, 'restore');
      if (denial) return denial;
    }
    if (target.status !== 'deleted')
      return c.json({ error: 'User is not deleted' }, 400);

    restoreUser(id);
    logAuthEvent({
      event_type: 'user_restored',
      username: target.username,
      actor_username: actor.username,
      ip_address: getClientIp(c),
    });
    const restored = getUserById(id)!;
    return c.json({ success: true, user: toUserPublic(restored) });
  },
);

// DELETE /api/admin/users/:id/sessions - 撤销用户所有会话
adminRoutes.delete(
  '/users/:id/sessions',
  authMiddleware,
  usersManageMiddleware,
  (c) => {
    const id = c.req.param('id');
    const target = getUserById(id);
    if (!target) return c.json({ error: 'User not found' }, 404);
    const actor = c.get('user') as AuthUser;
    if (actor.role !== 'admin' && target.role === 'admin') {
      return c.json(
        { error: 'Forbidden: only admin can revoke admin sessions' },
        403,
      );
    }
    {
      const denial = denyEscalationToTarget(
        c,
        actor,
        target,
        'revoke sessions for',
      );
      if (denial) return denial;
    }

    invalidateUserSessions(id);
    deleteUserSessionsByUserId(id);
    logAuthEvent({
      event_type: 'session_revoked',
      username: target.username,
      actor_username: actor.username,
      ip_address: getClientIp(c),
      details: { action: 'revoke_all' },
    });

    return c.json({ success: true });
  },
);

/**
 * Who may clear another user's login factors: someone with manage_users, not
 * for themselves (that is done in Settings, with the password), and an
 * admin's only by an admin.
 */
function loginFactorResetDenial(
  c: any,
  actor: AuthUser,
  target: Parameters<typeof denyEscalationToTarget>[2] & { id: string },
  what: { own: string; admin: string; action: string },
): Response | null {
  if (actor.id === target.id) return c.json({ error: what.own }, 400);
  if (actor.role !== 'admin' && target.role === 'admin') {
    return c.json({ error: what.admin }, 403);
  }
  return denyEscalationToTarget(c, actor, target, what.action);
}

// DELETE /api/admin/users/:id/2fa - 清除用户的二次验证（丢失验证器时的恢复路径）
adminRoutes.delete(
  '/users/:id/2fa',
  authMiddleware,
  usersManageMiddleware,
  (c) => {
    const id = c.req.param('id');
    const target = getUserById(id);
    if (!target) return c.json({ error: 'User not found' }, 404);
    const actor = c.get('user') as AuthUser;
    // One's own factor is turned off in Settings with a password and a code.
    const denial = loginFactorResetDenial(c, actor, target, {
      own: 'Turn off your own two-factor authentication in Settings',
      admin: 'Forbidden: only admin can reset admin two-factor',
      action: 'reset two-factor for',
    });
    if (denial) return denial;
    const removed = removeTwoFactor(id);
    if (removed) {
      logAuthEvent({
        event_type: 'mfa_reset',
        username: target.username,
        actor_username: actor.username,
        ip_address: getClientIp(c),
      });
    }
    return c.json({ success: true, removed });
  },
);

// DELETE /api/admin/users/:id/passkeys - 撤销用户的全部通行密钥
// A passkey stands in for the password and the second factor, and neither a
// password change nor a 2FA reset removes it: this is the way to take back
// passkeys that may be in the wrong hands.
adminRoutes.delete(
  '/users/:id/passkeys',
  authMiddleware,
  usersManageMiddleware,
  (c) => {
    const id = c.req.param('id');
    const target = getUserById(id);
    if (!target) return c.json({ error: 'User not found' }, 404);
    const actor = c.get('user') as AuthUser;
    const denial = loginFactorResetDenial(c, actor, target, {
      own: 'Remove your own passkeys in Settings',
      admin: 'Forbidden: only admin can revoke admin passkeys',
      action: 'revoke passkeys of',
    });
    if (denial) return denial;
    const removed = deletePasskeysForUser(id);
    // A registration started before must not add one back.
    dropPasskeyRegistrationChallenges(id);
    if (removed > 0) {
      logAuthEvent({
        event_type: 'passkeys_revoked',
        username: target.username,
        actor_username: actor.username,
        ip_address: getClientIp(c),
        details: { removed },
      });
    }
    return c.json({ success: true, removed });
  },
);

// --- Invite Codes ---

/**
 * Invite visibility and deletion share the same privilege ceiling as creation:
 * non-admin actors with `manage_invites` may only inspect or delete `member`
 * invites whose granted permissions are a subset of their own. This prevents
 * a `user_admin` from reading an `admin` or `ops_manager` invite code to
 * escalate privileges, or from deleting higher-privileged invites.
 */
function inviteWithinActorCeiling(
  actor: Pick<AuthUser, 'role' | 'permissions'>,
  invite: Pick<InviteCode, 'role' | 'permissions'>,
): boolean {
  if (actor.role === 'admin') return true;
  if (invite.role !== 'member') return false;
  const allowed = new Set<Permission>(actor.permissions);
  return invite.permissions.every((perm) => allowed.has(perm));
}

// GET /api/admin/invites - 获取邀请码列表
adminRoutes.get('/invites', authMiddleware, inviteManageMiddleware, (c) => {
  const actor = c.get('user') as AuthUser;
  const invites = getAllInviteCodes().filter((invite) =>
    inviteWithinActorCeiling(actor, invite),
  );
  return c.json({ invites });
});

// POST /api/admin/invites - 创建邀请码
adminRoutes.post(
  '/invites',
  authMiddleware,
  inviteManageMiddleware,
  async (c) => {
    if (isSingleUserHost()) return singleUserHostRefusal(c);
    const body = await c.req.json().catch(() => ({}));
    const validation = InviteCreateSchema.safeParse(body);
    if (!validation.success) {
      return c.json(
        { error: 'Invalid request', details: validation.error.format() },
        400,
      );
    }

    const actor = c.get('user') as AuthUser;
    const template = resolveTemplate(validation.data.permission_template);
    if (
      template &&
      validation.data.role !== undefined &&
      validation.data.role !== template.role
    ) {
      return c.json({ error: 'role conflicts with permission_template' }, 400);
    }

    const role = template?.role || validation.data.role || 'member';
    const permissions = normalizePermissions(
      validation.data.permissions ??
        template?.permissions ??
        (role === 'admin' ? ALL_PERMISSIONS : []),
    );

    if (actor.role !== 'admin') {
      if (role === 'admin') {
        return c.json(
          { error: 'Forbidden: only admin can create admin invites' },
          403,
        );
      }
      const allowed = new Set(actor.permissions);
      const forbidden = permissions.filter((perm) => !allowed.has(perm));
      if (forbidden.length > 0) {
        return c.json(
          {
            error: `Forbidden: cannot grant permissions [${forbidden.join(', ')}]`,
          },
          403,
        );
      }
    }

    const code = generateInviteCode();
    const now = new Date().toISOString();
    const expiresAt = validation.data.expires_in_hours
      ? new Date(
          Date.now() + validation.data.expires_in_hours * 60 * 60 * 1000,
        ).toISOString()
      : null;

    dbCreateInviteCode({
      code,
      created_by: actor.id,
      role,
      permission_template:
        (validation.data.permission_template as
          | PermissionTemplateKey
          | undefined) ?? null,
      permissions,
      max_uses: validation.data.max_uses ?? 1,
      used_count: 0,
      expires_at: expiresAt,
      created_at: now,
    });

    logAuthEvent({
      event_type: 'invite_created',
      username: actor.username,
      ip_address: getClientIp(c),
      details: {
        code_prefix: code.slice(0, 8),
        role,
        permission_template: validation.data.permission_template || null,
        permissions,
      },
    });

    return c.json({ success: true, code }, 201);
  },
);

// DELETE /api/admin/invites/:code - 删除邀请码
adminRoutes.delete(
  '/invites/:code',
  authMiddleware,
  inviteManageMiddleware,
  (c) => {
    const code = c.req.param('code');
    const invite = getInviteCode(code);
    const actor = c.get('user') as AuthUser;
    if (!invite || !inviteWithinActorCeiling(actor, invite)) {
      return c.json({ error: 'Invite not found' }, 404);
    }

    deleteInviteCode(code);
    logAuthEvent({
      event_type: 'invite_deleted',
      username: actor.username,
      actor_username: actor.username,
      ip_address: getClientIp(c),
      details: { code_prefix: code.slice(0, 8) },
    });
    return c.json({ success: true });
  },
);

// --- Audit Log ---

// GET /api/admin/audit-log - 获取审计日志
adminRoutes.get('/audit-log', authMiddleware, auditViewMiddleware, (c) => {
  const limit = parseInt(c.req.query('limit') || '100', 10);
  const offset = parseInt(c.req.query('offset') || '0', 10);
  const event_type = c.req.query('event_type');
  const username = c.req.query('username');
  const actor_username = c.req.query('actor_username');
  const from = c.req.query('from');
  const to = c.req.query('to');

  if (from && !ISO_DATE_RE.test(from)) {
    return c.json(
      { error: 'Invalid "from" date format (expected ISO 8601)' },
      400,
    );
  }
  if (to && !ISO_DATE_RE.test(to)) {
    return c.json(
      { error: 'Invalid "to" date format (expected ISO 8601)' },
      400,
    );
  }

  const result = queryAuthAuditLogs({
    limit: Number.isFinite(limit) ? Math.min(limit, 500) : 100,
    offset: Number.isFinite(offset) ? offset : 0,
    event_type: (event_type || 'all') as AuthEventType | 'all',
    username: username || undefined,
    actor_username: actor_username || undefined,
    from: from || undefined,
    to: to || undefined,
  });
  return c.json(result);
});

// GET /api/admin/audit-log/export - 导出审计日志为 CSV
adminRoutes.get(
  '/audit-log/export',
  authMiddleware,
  auditViewMiddleware,
  (c) => {
    const limit = parseInt(c.req.query('limit') || '2000', 10);
    const offset = parseInt(c.req.query('offset') || '0', 10);
    const event_type = c.req.query('event_type');
    const username = c.req.query('username');
    const actor_username = c.req.query('actor_username');
    const from = c.req.query('from');
    const to = c.req.query('to');

    if (from && !ISO_DATE_RE.test(from)) {
      return c.json(
        { error: 'Invalid "from" date format (expected ISO 8601)' },
        400,
      );
    }
    if (to && !ISO_DATE_RE.test(to)) {
      return c.json(
        { error: 'Invalid "to" date format (expected ISO 8601)' },
        400,
      );
    }

    const result = queryAuthAuditLogs({
      limit: Number.isFinite(limit) ? Math.min(limit, 5000) : 2000,
      offset: Number.isFinite(offset) ? offset : 0,
      event_type: (event_type || 'all') as AuthEventType | 'all',
      username: username || undefined,
      actor_username: actor_username || undefined,
      from: from || undefined,
      to: to || undefined,
    });

    const rows = [
      [
        'id',
        'event_type',
        'username',
        'actor_username',
        'ip_address',
        'user_agent',
        'created_at',
        'details_json',
      ].join(','),
      ...result.logs.map((log) =>
        [
          log.id,
          log.event_type,
          log.username,
          log.actor_username ?? '',
          log.ip_address ?? '',
          log.user_agent ?? '',
          log.created_at,
          JSON.stringify(log.details ?? {}),
        ]
          .map(escapeCsvField)
          .join(','),
      ),
    ];

    return new Response(rows.join('\n'), {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="audit-log-${Date.now()}.csv"`,
      },
    });
  },
);

export default adminRoutes;
