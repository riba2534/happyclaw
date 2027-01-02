import { wsManager } from '../../api/ws';
import { useChatStore } from '../../stores/chat';

const POLL_INTERVAL_MS = 2000;
const POLL_INTERVAL_CONNECTED_MS = 30_000;

/** Keep the workspace list and the open session current while ChatView is mounted. */
export function subscribeChatRefresh(
  groupJid: string,
  sessionId: string | null,
) {
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  let pendingResync = false;

  // Reopening the socket only changes the safety-net cadence. Replay covers
  // messages and agent_status; a server restart changes streams and resyncs.
  const reschedule = () => {
    clearTimeout(timer);
    if (!active || !sessionId || document.hidden || polling) return;
    timer = setTimeout(
      poll,
      wsManager.isConnected() ? POLL_INTERVAL_CONNECTED_MS : POLL_INTERVAL_MS,
    );
  };

  const poll = async () => {
    if (!active || !sessionId || polling) return;
    clearTimeout(timer);
    polling = true;
    try {
      await useChatStore.getState().refreshAgentMessages(groupJid, sessionId);
    } catch {
      /* handled in store */
    } finally {
      polling = false;
    }
    if (pendingResync) {
      pendingResync = false;
      void poll();
    } else {
      reschedule();
    }
  };

  const offConnected = wsManager.on('connected', reschedule);
  const offDisconnected = wsManager.on('disconnected', reschedule);
  const offResync = wsManager.on('resync', () => {
    // An in-flight request may predate the gap. Follow it with one fresh poll.
    if (polling) pendingResync = true;
    else void poll();
    void useChatStore.getState().loadAgents(groupJid, { force: true });
  });

  const handleVisibility = () => {
    if (!document.hidden) void poll();
  };
  document.addEventListener('visibilitychange', handleVisibility);
  // A cached session may have missed events while another workspace was open.
  if (sessionId && useChatStore.getState().agentMessages[sessionId])
    void poll();
  else reschedule();

  return () => {
    active = false;
    clearTimeout(timer);
    offConnected();
    offDisconnected();
    offResync();
    document.removeEventListener('visibilitychange', handleVisibility);
  };
}
