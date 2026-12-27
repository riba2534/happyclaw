import { create } from 'zustand';
import { api, apiFetch } from '../api/client';
import { extractErrorMessage } from '../utils/error';
import type { DeploymentMode } from './auth';
import { registerUserScopedReset } from './user-scope';

export interface SystemStatus {
  activeContainers: number;
  activeHostProcesses?: number;
  activeTotal?: number;
  maxConcurrentContainers: number;
  queueLength: number;
  uptime: number;
  // The Docker fields are null in single-user host mode: Docker is not used.
  dockerImageExists: boolean | null;
  dockerRequired?: boolean | null;
  adminHostOnlyMode?: boolean;
  deploymentMode?: DeploymentMode;
  dockerPullInProgress?: boolean | null;
  claudeCodeVersions?: {
    host: string | null;
    container: string | null;
    latest: string | null;
  } | null;
  dockerPullLogs?: string[];
  dockerPullResult?: { success: boolean; error?: string } | null;
  groups: Array<{
    jid: string;
    workspaceName: string | null;
    workspaceFolder: string | null;
    sessionId: string | null;
    sessionName: string | null;
    executionMode: 'host' | 'container';
    active: boolean;
    queryInFlight: boolean;
    /** Compatibility flag equivalent to pendingTasks > 0. */
    pendingMessages: boolean;
    pendingTasks: number;
    containerName: string | null;
    displayName: string | null;
    groupFolder: string | null;
    ownerUsername: string | null;
    selectedProviderId: string | null;
    selectedProviderName: string | null;
  }>;
}

export type MonitorGroupStatus = SystemStatus['groups'][number];

interface MonitorState {
  status: SystemStatus | null;
  loading: boolean;
  error: string | null;
  pulling: boolean;
  pullLogs: string[];
  pullResult: {
    success: boolean;
    error?: string;
    stdout?: string;
    stderr?: string;
  } | null;
  loadStatus: () => Promise<void>;
  pullDockerImage: () => Promise<void>;
  clearPullResult: () => void;
}

let statusRequestId = 0;
// A newer request may still be waiting for a version probe. Accept each
// response that advances the displayed snapshot, even while polling overlaps.
let appliedStatusId = 0;

export const useMonitorStore = create<MonitorState>((set) => ({
  status: null,
  loading: false,
  error: null,
  pulling: false,
  pullLogs: [],
  pullResult: null,

  loadStatus: async () => {
    const requestId = ++statusRequestId;
    set({ loading: true });
    try {
      // Cold Docker image and version probes can take 10s + 30s.
      const status = await apiFetch<SystemStatus>('/api/status', {
        timeoutMs: 60_000,
      });
      if (requestId <= appliedStatusId) return;
      appliedStatusId = requestId;
      const update: Partial<MonitorState> = {
        status,
        loading: requestId !== statusRequestId,
        error: null,
      };
      const state = useMonitorStore.getState();
      if (status.dockerPullInProgress && !state.pulling) {
        // 后端正在拉取，但前端不知道（页面刷新后恢复）
        update.pulling = true;
        // 恢复日志（仅当本地无日志时）
        if (
          state.pullLogs.length === 0 &&
          status.dockerPullLogs &&
          status.dockerPullLogs.length > 0
        ) {
          update.pullLogs = status.dockerPullLogs;
        }
      } else if (!status.dockerPullInProgress && state.pulling) {
        // 后端拉取已结束，同步重置
        update.pulling = false;
        // 恢复结果
        if (status.dockerPullResult) {
          update.pullResult = status.dockerPullResult;
        }
      }
      set(update);
    } catch (err) {
      if (requestId <= appliedStatusId) return;
      appliedStatusId = requestId;
      set({
        loading: requestId !== statusRequestId,
        error: extractErrorMessage(err),
      });
    }
  },

  pullDockerImage: async () => {
    set({ pulling: true, pullLogs: [], pullResult: null });
    try {
      await api.post('/api/docker/pull', {});
      // POST returns 202 immediately; progress comes via WebSocket
    } catch (err) {
      set({
        pulling: false,
        pullResult: {
          success: false,
          error: extractErrorMessage(err),
        },
      });
    }
  },

  clearPullResult: () => set({ pullResult: null, pullLogs: [] }),
}));

registerUserScopedReset(() => {
  // A slow version probe may finish after the next user has signed in.
  appliedStatusId = statusRequestId;
  useMonitorStore.setState(useMonitorStore.getInitialState(), true);
});
