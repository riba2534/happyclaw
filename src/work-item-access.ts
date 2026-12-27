import { canModifyGroup } from './group-acl.js';
import type { AuthUser, RegisteredGroup } from './types.js';
import {
  hasHostExecutionPermission,
  isHostExecutionGroup,
} from './web-context.js';

/** Shared by the work-item routes and the origin labels on session lists. */
export function canReadWorkItems(
  user: AuthUser,
  workspace: RegisteredGroup & { jid: string },
): boolean {
  return (
    user.role !== 'guest' &&
    workspace.jid.startsWith('web:') &&
    canModifyGroup(user, workspace) &&
    (!isHostExecutionGroup(workspace) || hasHostExecutionPermission(user))
  );
}
