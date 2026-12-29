import { create } from 'zustand';
import { api } from '../api/client';
import { useAuthStore } from './auth';
import { captureUserScope, registerUserScopedReset } from './user-scope';

export type SessionBackgroundTaskStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface BackgroundTaskSubagentTool {
  toolUseId: string;
  toolName: string;
  skillName?: string;
  toolInputSummary?: string;
  elapsedSeconds?: number;
}

export interface BackgroundTaskSubagentTrace {
  activeTools: BackgroundTaskSubagentTool[];
  recentTools: Array<{ id: string; text: string; kind: 'tool' | 'skill' }>;
  thinkingTail: string;
  textTail: string;
  finalResult?: string;
}

export interface SessionBackgroundTask {
  id: string;
  taskType: string;
  subagentType?: string;
  title: string;
  command?: string;
  status: SessionBackgroundTaskStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  summary?: string;
  hasOutputFile: boolean;
  hasLiveOutput?: boolean;
  hasSubagentTrace?: boolean;
  lastToolName?: string;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
}

export type TaskOutputUnavailableReason =
  | 'invalid_task_id'
  | 'ipc_unavailable'
  | 'unsupported'
  | 'timeout'
  | 'not_found'
  | 'task_id_mismatch'
  | 'closed'
  | 'error';

export interface BackgroundTaskOutputTail {
  text: string;
  truncated: boolean;
  totalBytes: number;
  missing?: boolean;
  binary?: boolean;
  waiting?: boolean;
  unavailable?: boolean;
  unavailableReason?: TaskOutputUnavailableReason;
  liveSource?: 'file' | 'sdk_control';
  subagentTrace?: BackgroundTaskSubagentTrace;
}

export const EMPTY_BACKGROUND_TASKS: SessionBackgroundTask[] = [];

interface BackgroundTasksState {
  tasksBySession: Record<string, SessionBackgroundTask[]>;
  workspaceBySession: Record<string, string>;
  versionBySession: Record<string, number>;
  setTasks: (
    agentId: string,
    tasks: SessionBackgroundTask[],
    groupJid?: string,
  ) => void;
  loadTasks: (groupJid: string, agentId: string) => Promise<void>;
  clearSession: (agentId: string) => void;
  clearWorkspace: (
    workspaceJid: string,
    extraSessionIds?: readonly string[],
  ) => void;
}

export const useBackgroundTasksStore = create<BackgroundTasksState>(
  (set, get) => ({
    tasksBySession: {},
    workspaceBySession: {},
    versionBySession: {},

    setTasks: (agentId, tasks, groupJid) =>
      set((state) => ({
        tasksBySession: {
          ...state.tasksBySession,
          [agentId]: tasks,
        },
        workspaceBySession: groupJid
          ? { ...state.workspaceBySession, [agentId]: groupJid }
          : state.workspaceBySession,
        versionBySession: {
          ...state.versionBySession,
          [agentId]: (state.versionBySession[agentId] ?? 0) + 1,
        },
      })),

    loadTasks: async (groupJid, agentId) => {
      // Read-only guests are refused background-task routes by the server;
      // never issue the request on their behalf.
      if (useAuthStore.getState().user?.role === 'guest') return;
      const current = captureUserScope();
      // Record workspace ownership up front so a visibility change while the
      // GET is in flight can immediately fence this session's version.
      if (get().workspaceBySession[agentId] !== groupJid) {
        set((state) => ({
          workspaceBySession: {
            ...state.workspaceBySession,
            [agentId]: groupJid,
          },
        }));
      }
      const startVersion = get().versionBySession[agentId] ?? 0;
      try {
        const data = await api.get<{ tasks?: SessionBackgroundTask[] }>(
          `/api/groups/${encodeURIComponent(groupJid)}/agents/${encodeURIComponent(agentId)}/background-tasks`,
        );
        if (!current() || !Array.isArray(data?.tasks)) return;
        // Skip writing stale HTTP snapshots if a fresher WS update or clear
        // arrived while the GET was in flight.
        if ((get().versionBySession[agentId] ?? 0) !== startVersion) return;
        set((state) => {
          if ((state.versionBySession[agentId] ?? 0) !== startVersion) {
            return state;
          }
          return {
            tasksBySession: {
              ...state.tasksBySession,
              [agentId]: data.tasks!,
            },
            workspaceBySession: {
              ...state.workspaceBySession,
              [agentId]: groupJid,
            },
            versionBySession: {
              ...state.versionBySession,
              [agentId]: startVersion + 1,
            },
          };
        });
      } catch {
        // 403/404 and transient network errors stay silent; WS pushes reconcile.
      }
    },

    clearSession: (agentId) =>
      set((state) => {
        if (!(agentId in state.tasksBySession)) return state;
        const next = { ...state.tasksBySession };
        delete next[agentId];
        return {
          tasksBySession: next,
          versionBySession: {
            ...state.versionBySession,
            [agentId]: (state.versionBySession[agentId] ?? 0) + 1,
          },
        };
      }),

    clearWorkspace: (workspaceJid, extraSessionIds = []) =>
      set((state) => {
        const targetIds = new Set<string>();
        for (const [agentId, ownerJid] of Object.entries(
          state.workspaceBySession,
        )) {
          if (ownerJid === workspaceJid) targetIds.add(agentId);
        }
        for (const agentId of extraSessionIds) {
          if (agentId) targetIds.add(agentId);
        }
        if (targetIds.size === 0) return state;
        const nextTasks = { ...state.tasksBySession };
        const nextVersions = { ...state.versionBySession };
        for (const agentId of targetIds) {
          delete nextTasks[agentId];
          nextVersions[agentId] = (nextVersions[agentId] ?? 0) + 1;
        }
        return {
          tasksBySession: nextTasks,
          versionBySession: nextVersions,
        };
      }),
  }),
);

registerUserScopedReset(() => {
  useBackgroundTasksStore.setState(
    useBackgroundTasksStore.getInitialState(),
    true,
  );
});

export async function fetchBackgroundTaskOutputTail(
  groupJid: string,
  agentId: string,
  taskId: string,
): Promise<BackgroundTaskOutputTail> {
  return api.get<BackgroundTaskOutputTail>(
    `/api/groups/${encodeURIComponent(groupJid)}/agents/${encodeURIComponent(agentId)}/background-tasks/${encodeURIComponent(taskId)}/output`,
  );
}
