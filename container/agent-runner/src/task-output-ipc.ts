import fs from 'fs';
import path from 'path';
import {
  SdkControlTimeoutError,
  runSdkControlWithTimeout,
} from './sdk-control.js';

export const TASK_OUTPUT_IPC_SUBDIR = 'task-output';

export const MAX_SDK_TASK_OUTPUT_BYTES = 8 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REQ_FILE_RE = /^req-([A-Za-z0-9_-]{1,80})\.json$/;
const STALE_FILE_MS = 30_000;
const FALLBACK_POLL_MS = 750;
const DEFAULT_CONTROL_TIMEOUT_MS = 3_500;

export interface SdkTaskOutputResponse {
  task_id?: string;
  output?: string;
  total_bytes?: number;
  truncated?: boolean;
}

export interface QueryWithTaskOutput {
  request?: (
    req: {
      subtype: 'get_task_output';
      task_id: string;
    },
    opts?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  getTaskOutput?: (taskId: string) => Promise<SdkTaskOutputResponse>;
}

export type TaskOutputUnavailableReason =
  | 'unsupported'
  | 'timeout'
  | 'not_found'
  | 'invalid_task_id'
  | 'task_id_mismatch'
  | 'closed'
  | 'error';
export interface TaskOutputIpcResponse {
  ok: boolean;
  text?: string;
  totalBytes?: number;
  truncated?: boolean;
  binary?: boolean;
  unavailableReason?: TaskOutputUnavailableReason;
  error?: string;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload), { flag: 'wx' });
    fs.renameSync(tmpPath, filePath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

function pruneFiles(dir: string, all = false): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!/^(?:req|res)-.*\.json$/.test(name) && !name.endsWith('.tmp'))
      continue;
    const file = path.join(dir, name);
    try {
      if (all || Date.now() - fs.lstatSync(file).mtimeMs > STALE_FILE_MS)
        fs.unlinkSync(file);
    } catch {
      /* already consumed */
    }
  }
}

function classifyError(err: unknown): TaskOutputUnavailableReason {
  const message = String(err);
  if (err instanceof SdkControlTimeoutError || /timed out/i.test(message))
    return 'timeout';
  if (
    /unknown control|unsupported|not implemented|invalid.*subtype|get_task_output is not available on this connection/i.test(
      message,
    )
  )
    return 'unsupported';
  if (
    /not found|no such task|no shell or Monitor task with that task_id in this session/i.test(
      message,
    )
  )
    return 'not_found';
  return 'error';
}

async function readOutput(
  query: QueryWithTaskOutput,
  taskId: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<TaskOutputIpcResponse> {
  if (
    typeof query.request !== 'function' &&
    typeof query.getTaskOutput !== 'function'
  ) {
    return {
      ok: false,
      unavailableReason: 'unsupported',
      error: 'SDK Query does not support get_task_output',
    };
  }
  const res = await runSdkControlWithTimeout(
    'getTaskOutput',
    async () => {
      signal.throwIfAborted();
      // Only request forwards the signal to the SDK's pending response map.
      if (typeof query.request !== 'function')
        return query.getTaskOutput!(taskId);
      const raw = await query.request(
        { subtype: 'get_task_output', task_id: taskId },
        { signal },
      );
      return (
        raw && typeof raw === 'object' && 'response' in raw ? raw.response : raw
      ) as SdkTaskOutputResponse;
    },
    timeoutMs,
  );
  if (!res || typeof res !== 'object' || typeof res.output !== 'string') {
    return {
      ok: false,
      unavailableReason: 'unsupported',
      error: 'Invalid get_task_output response payload',
    };
  }
  if (res.task_id !== undefined && res.task_id !== taskId) {
    return {
      ok: false,
      unavailableReason: 'task_id_mismatch',
      error: 'task_id mismatch',
    };
  }
  const text = res.output;
  const bytes = Buffer.byteLength(text);
  const totalBytes =
    typeof res?.total_bytes === 'number' && Number.isFinite(res.total_bytes)
      ? res.total_bytes
      : bytes;
  const truncated = res?.truncated === true;
  if (text.includes('\0'))
    return { ok: true, text: '', totalBytes, truncated, binary: true };
  if (bytes <= MAX_SDK_TASK_OUTPUT_BYTES)
    return { ok: true, text, totalBytes, truncated };
  const buf = Buffer.from(text);
  let start = bytes - MAX_SDK_TASK_OUTPUT_BYTES;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return {
    ok: true,
    text: buf.toString('utf8', start),
    totalBytes,
    truncated: true,
  };
}

/**
 * Watch `<workspaceIpcDir>/task-output` while a Claude Agent SDK query is alive
 * and answer host `get_task_output` requests over the SDK control channel.
 * Read-only, no model turn, works in both Host and Container execution modes.
 */
export function startTaskOutputIpcWatcher(
  workspaceIpcDir: string,
  query: QueryWithTaskOutput,
  log: (msg: string) => void,
  timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
): { close: () => void } {
  const dir = path.join(workspaceIpcDir, TASK_OUTPUT_IPC_SUBDIR);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.lstatSync(dir).isDirectory())
      throw new Error('Invalid IPC directory');
  } catch (err) {
    log(
      `[task-output-ipc] failed to create dir ${dir}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { close: () => {} };
  }

  pruneFiles(dir);

  let closed = false;
  const inFlight = new Set<string>();
  const activeControllers = new Set<AbortController>();

  const processRequestFile = async (filename: string, requestId: string) => {
    const reqPath = path.join(dir, filename);
    const resPath = path.join(dir, `res-${requestId}.json`);
    const controller = new AbortController();
    activeControllers.add(controller);
    let payload: TaskOutputIpcResponse;
    try {
      const stat = fs.lstatSync(reqPath);
      if (!stat.isFile() || stat.size > 4096)
        throw new Error('Invalid request');
      const raw = fs.readFileSync(reqPath, 'utf8');
      const { taskId } = JSON.parse(raw);
      payload =
        typeof taskId === 'string' && SAFE_ID_RE.test(taskId)
          ? await readOutput(query, taskId, timeoutMs, controller.signal)
          : {
              ok: false,
              unavailableReason: 'invalid_task_id',
              error: 'invalid_task_id',
            };
    } catch (err) {
      const reason = closed ? 'closed' : classifyError(err);
      if (reason === 'timeout') controller.abort('timeout');
      payload = { ok: false, unavailableReason: reason };
    } finally {
      activeControllers.delete(controller);
    }
    // The host removes reqPath to cancel. Keep it through publication
    // so either side can clean up if the host times out during rename.
    if (closed || !fs.existsSync(reqPath)) return;
    try {
      writeJsonAtomic(resPath, payload);
      try {
        fs.unlinkSync(reqPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT')
          fs.rmSync(resPath, { force: true });
      }
    } catch {
      /* session removed or response no longer writable */
    }
  };

  const scan = () => {
    if (closed) return;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const match = REQ_FILE_RE.exec(name);
      if (!match || inFlight.has(name)) continue;
      inFlight.add(name);
      void processRequestFile(name, match[1]).finally(() => {
        inFlight.delete(name);
      });
    }
  };

  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(dir, () => scan());
    watcher.on('error', () => {
      try {
        watcher?.close();
      } catch {
        /* ignore */
      }
      watcher = null;
    });
  } catch {
    watcher = null;
  }

  const pollTimer = setInterval(scan, FALLBACK_POLL_MS);
  pollTimer.unref?.();
  const onProcessExit = () => close();
  function close() {
    if (closed) return;
    closed = true;
    process.off('exit', onProcessExit);
    clearInterval(pollTimer);
    for (const controller of activeControllers) controller.abort('closed');
    activeControllers.clear();
    try {
      watcher?.close();
    } catch {
      /* already closed */
    }
    watcher = null;
    pruneFiles(dir, true);
  }
  process.once('exit', onProcessExit);
  scan();
  return { close };
}
