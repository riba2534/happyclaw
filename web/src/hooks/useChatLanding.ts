import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useChatStore } from '../stores/chat';
import { openWorkspaceSession } from '../lib/chat-navigation';
import { findRouteGroupJid } from '../lib/route-workspace';
import { resolveLanding } from '../lib/session-entry';
import { getLastOpenedSession } from '../utils/workspaceLastAgent';
import { useNewConversation } from './useNewConversation';

/** One landing at a time (React runs a mount effect twice in development). */
let landingInFlight = false;

/**
 * Opening the app (`/chat`) on a desktop, while `landing`, lands in a
 * session: the one last opened on this device while it exists, else Home's
 * most recently active, else a new one in Home. Each visit of `/chat` lands
 * once; it may end on the welcome screen, as it does at once when there is
 * no workspace to land in (none granted, or the list failed to load).
 * Whether this visit has landed.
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
    if (!landing || !hasGroups || landingInFlight || landed) return;
    landingInFlight = true;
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
          });
        }
      } finally {
        landingInFlight = false;
        setLandedAt(locationKey);
      }
    })();
  }, [landing, hasGroups, landed, locationKey, navigate, startNewConversation]);
  return landed;
}
