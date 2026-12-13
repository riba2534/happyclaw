import { exec } from 'child_process';
import fs from 'fs';
import path from 'path';

/**
 * Host 模式启动 Runner 前的 agent-runner 自动编译。
 *
 * 过期判断以 `dist/.tsbuildinfo` 为准（与 Makefile 的 `_build-ar-if-stale` 一致），
 * 不看 `dist/index.js`：tsc 开了 incremental，只重写内容有变化的输出，改了别的源文件后
 * `index.js` 的 mtime 不会前进。源文件只被 touch（git checkout、切分支）时 tsc 什么也不写，
 * 连 `.tsbuildinfo` 也不碰，所以编译成功后由这里把它的 mtime 推到本次编译开始的时刻。
 *
 * 编译经异步子进程执行：主进程的事件循环（WebSocket 心跳、IM 轮询）在编译期间照常运转；
 * 同时启动的多个会话共用同一次编译。
 */

export const AGENT_RUNNER_BUILD_TIMEOUT_MS = 30_000;

export function agentRunnerBuildInfoPath(agentRunnerRoot: string): string {
  return path.join(agentRunnerRoot, 'dist', '.tsbuildinfo');
}

function newestSourceMtimeMs(dir: string): number {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSourceMtimeMs(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      newest = Math.max(newest, fs.statSync(full).mtimeMs);
    }
  }
  return newest;
}

/** src 下有比上次成功编译更新的 .ts，或从没编译过（没有 .tsbuildinfo）时为 true。 */
export function isAgentRunnerDistStale(agentRunnerRoot: string): boolean {
  let builtAt: number;
  try {
    builtAt = fs.statSync(agentRunnerBuildInfoPath(agentRunnerRoot)).mtimeMs;
  } catch {
    return true;
  }
  const inputs = ['package.json', 'tsconfig.json']
    .map((name) => path.join(agentRunnerRoot, name))
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.statSync(file).mtimeMs);
  const newest = Math.max(
    newestSourceMtimeMs(path.join(agentRunnerRoot, 'src')),
    ...inputs,
  );
  return newest > builtAt;
}

export type AgentRunnerBuildCommand = (
  cwd: string,
  timeoutMs: number,
) => Promise<void>;

const npmRunBuild: AgentRunnerBuildCommand = (cwd, timeoutMs) =>
  new Promise((resolve, reject) => {
    exec('npm run build', { cwd, timeout: timeoutMs }, (err) =>
      err ? reject(err) : resolve(),
    );
  });

const inFlight = new Map<string, Promise<void>>();

/**
 * 编译 agent-runner 并在成功后刷新 `.tsbuildinfo` 的 mtime。同一目录同时只跑一次，
 * 后到的调用等待同一个结果。失败时 reject，由调用方决定是否沿用旧 dist。
 */
export function buildAgentRunner(
  agentRunnerRoot: string,
  run: AgentRunnerBuildCommand = npmRunBuild,
): Promise<void> {
  const key = path.resolve(agentRunnerRoot);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const startedAt = new Date();
  const build = run(key, AGENT_RUNNER_BUILD_TIMEOUT_MS)
    .then(() => {
      const info = agentRunnerBuildInfoPath(key);
      if (fs.existsSync(info)) fs.utimesSync(info, startedAt, startedAt);
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, build);
  return build;
}
