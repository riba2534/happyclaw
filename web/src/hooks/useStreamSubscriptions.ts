import { useEffect } from 'react';
import { wsManager } from '../api/ws';
import { useAuthStore } from '../stores/auth';
import { useBackgroundTasksStore } from '../stores/background-tasks';
import { useChatStore } from '../stores/chat';
import { sessionIdOf, workspaceJidOf } from '../lib/session-jid';

/**
 * Apply every workspace's stream deltas and reconnect snapshots to the store,
 * not only the open workspace's. Run lifecycle events are global; when the
 * deltas were scoped to the mounted ChatView, leaving a workspace mid-reply
 * dropped every delta that arrived meanwhile and the reply came back with a
 * hole in it (and a broken fence after it) until the final message.
 */
export function useGlobalStreamSubscriptions(): void {
  useEffect(() => {
    const unsubEvent = wsManager.on('stream_event', (data: any) => {
      if (typeof data?.chatJid !== 'string' || !data.event) return;
      useChatStore
        .getState()
        .handleStreamEvent(data.chatJid, data.event, data.agentId, data.runId);
    });
    // Sent per active session runtime on every (re)connect.
    const unsubSnapshot = wsManager.on('stream_snapshot', (data: any) => {
      if (typeof data?.chatJid !== 'string' || !data.snapshot) return;
      const agentId = sessionIdOf(data.chatJid);
      if (!agentId) return;
      useChatStore
        .getState()
        .handleStreamSnapshot(
          workspaceJidOf(data.chatJid),
          data.snapshot,
          agentId,
          data.runId,
        );
    });
    const unsubBgTasks = wsManager.on(
      'background_tasks_updated',
      (data: any) => {
        if (useAuthStore.getState().user?.role === 'guest') return;
        if (typeof data?.agentId !== 'string' || !Array.isArray(data?.tasks)) {
          return;
        }
        useBackgroundTasksStore
          .getState()
          .setTasks(
            data.agentId,
            data.tasks,
            typeof data?.chatJid === 'string' ? data.chatJid : undefined,
          );
      },
    );
    return () => {
      unsubEvent();
      unsubSnapshot();
      unsubBgTasks();
    };
  }, []);
}
