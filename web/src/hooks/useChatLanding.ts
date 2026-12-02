import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useChatStore } from '../stores/chat';
import { openWorkspaceSession } from '../lib/chat-navigation';
import { findRouteGroupJid } from '../lib/route-workspace';
import { resolveLanding } from '../lib/session-entry';
import { getLastOpenedSession } from '../utils/workspaceLastAgent';
import { useNewConversation } from './useNewConversation';

/**
 * Opening the app (`/chat`) on a desktop, while `landing`, lands in a
 * session: the one last opened on this device while it exists, else Home's
 * most recently active, else a new one in Home. Each visit of `/chat` lands
 * once; it may end on the welcome screen, as it does at once when there is
 * no workspace to land in (none granted, or the list failed to load). A
 * landing the user leaves (for a workspace, another page or another visit)
 * gives up instead of taking them back. Whether this visit has landed.
 */
export function useChatLanding(landing: boolean): boolean {
  const navigate = useNavigate();
  const { startNewConversation } = useNewConversation();
  const hasGroups = useChatStore((s) => Object.keys(s.groups).length > 0);
  const groupsLoaded = useChatStore((s) => s.groupsLoaded);
  const locationKey = useLocation().key;
  const [landedAt, setLandedAt] = useState<string | null>(null);
  const landed = (groupsLoaded && !hasGroups) || landedAt === locationKey;
  useEffect(() => {
    if (!landing || !hasGroups || landed) return;
    // Left once the user goes elsewhere, or when React runs the effect again
    // (in development), which starts the landing over.
    let left = false;
    void (async () => {
      try {
        const state = useChatStore.getState();
        const last = getLastOpenedSession();
        const lastJid = last
          ? findRouteGroupJid(state.groups, last.folder)
          : null;
        const homeJid =
          Object.entries(state.groups).find(([, g]) => g.is_my_home)?.[0] ??
          null;
        await Promise.all(
          [...new Set([lastJid, homeJid])].flatMap((jid) =>
            jid ? [state.loadAgents(jid)] : [],
          ),
        );
        if (left) return;
        const loaded = useChatStore.getState();
        const target = resolveLanding({
          last:
            last && lastJid
              ? { jid: lastJid, sessionId: last.sessionId }
              : null,
          homeJid,
          sessionsOf: (jid) => loaded.agents[jid] ?? [],
        });
        if (target.kind === 'open') {
          openWorkspaceSession(
            navigate,
            { jid: target.jid, folder: loaded.groups[target.jid].folder },
            target.sessionId,
            { replace: true },
          );
        } else if (target.kind === 'create') {
          await startNewConversation({
            target: { jid: target.jid },
            replace: true,
            wanted: () => !left,
          });
        }
      } finally {
        if (!left) setLandedAt(locationKey);
      }
    })();
    return () => {
      left = true;
    };
  }, [landing, hasGroups, landed, locationKey, navigate, startNewConversation]);
  return landed;
}
