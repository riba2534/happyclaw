/**
 * Live host runners holding a provider's Claude OAuth credentials, and the
 * hand-off of a host rotation to them.
 *
 * A refresh retires the previous access token at once: a host runner's query
 * failed seconds after a host refresh, with most of its token's lifetime left.
 * Claude Code answers that 401 by re-reading its own credential store and
 * adopting a different access token if one is there (checked with 2.1.354 on
 * Linux and, with the Keychain, on macOS arm64, against a stub upstream). Only
 * when the store still holds the token that was just refused does it spend the
 * stored refresh token itself, and the host has already rotated that one, so the
 * grant refuses it and the run ends with "OAuth session expired and could not be
 * refreshed".
 *
 * The session `.credentials.json` is that store everywhere but macOS, where
 * Claude Code reads its Keychain item first and HappyClaw reconciled that item
 * only at spawn: a live runner never saw a host rotation. So right after a
 * rotation is persisted, each live runner of the provider gets it in its
 * credentials file and, on macOS, in its Keychain item, through the same
 * reconcile a spawn uses (ownership and fingerprint bookkeeping included).
 * Runners still never refresh themselves: the host keeps renewing ahead of
 * expiry, and a runner only adopts what the host wrote.
 */
import { logger } from './logger.js';
import {
  MacosKeychainOwnerChangedError,
  syncClaudeKeychainOAuth,
} from './macos-keychain-credentials.js';
import {
  buildClaudeAiOauthPayload,
  getProviderById,
  providerOAuthGrantIdIfCurrent,
  providerToConfig,
  updateProviderOAuthCredentialsIfCurrent,
  writeCredentialsFile,
  type ClaudeOAuthCredentials,
} from './runtime-config.js';

export interface LiveClaudeOAuthRunner {
  providerId: string;
  /**
   * CLAUDE_CONFIG_DIR exactly as the runner got it. The Keychain item Claude
   * Code reads is addressed by a hash of this string.
   */
  configDir: string;
  /** Session directory the runner's `.credentials.json` was written to. */
  sessionDir: string;
  folder: string;
  agentId: string | null;
  /** Optional hook notified with the handed-off credential snapshot. */
  onHandoff?: (credentials: ClaudeOAuthCredentials) => void;
}

export type LiveRunnerHandoffOutcome =
  /** The runner's stores now hold the rotation. */
  | 'handed_off'
  /** The Keychain item holds another credential or has another owner. */
  | 'kept'
  | 'failed';

/** What one live runner of the provider got of a rotation. */
export interface LiveRunnerHandoff {
  folder: string;
  agentId: string | null;
  outcome: LiveRunnerHandoffOutcome;
}

const liveRunners = new Map<number, LiveClaudeOAuthRunner>();
const inFlightRunnerHandoffs = new Map<
  string,
  Set<Promise<LiveRunnerHandoffOutcome>>
>();
let nextRunnerId = 1;

/** Track one live runner; returns its idempotent release. */
export function registerLiveClaudeOAuthRunner(
  runner: LiveClaudeOAuthRunner,
): () => void {
  const id = nextRunnerId++;
  liveRunners.set(id, { ...runner });
  return () => {
    liveRunners.delete(id);
  };
}

export function liveClaudeOAuthProviderIds(): string[] {
  return [...new Set([...liveRunners.values()].map((r) => r.providerId))];
}

/**
 * Wait for any in-flight rotation handoffs targeting `configDir` to settle
 * before tearing down a temporary runner credential store.
 */
export async function waitForClaudeOAuthRunnerHandoffs(
  configDir: string,
): Promise<void> {
  while (true) {
    const pending = inFlightRunnerHandoffs.get(configDir);
    if (!pending || pending.size === 0) return;
    await Promise.allSettled([...pending]);
  }
}

/** Test seam: forget every live runner. */
export function resetLiveClaudeOAuthRunnersForTest(): void {
  liveRunners.clear();
  inFlightRunnerHandoffs.clear();
}

function sameCredential(
  left: Pick<ClaudeOAuthCredentials, 'accessToken' | 'refreshToken'>,
  right: Pick<ClaudeOAuthCredentials, 'accessToken' | 'refreshToken'>,
): boolean {
  return (
    left.accessToken === right.accessToken &&
    left.refreshToken === right.refreshToken
  );
}

/** The provider's current credential, in the shape Claude Code reads. */
function currentPayload(providerId: string) {
  const provider = getProviderById(providerId);
  const config = provider ? providerToConfig(provider) : null;
  const payload = config ? buildClaudeAiOauthPayload(config) : null;
  return config && payload ? { config, payload } : null;
}

/**
 * Whether the provider no longer holds what a runner was launched with, i.e.
 * a rotation landed between reading the credential and registering the runner.
 */
export function liveRunnerMissedRotation(
  providerId: string,
  launchCredentials: Pick<
    ClaudeOAuthCredentials,
    'accessToken' | 'refreshToken'
  >,
): boolean {
  const current = currentPayload(providerId);
  return (
    current !== null && !sameCredential(current.payload, launchCredentials)
  );
}

async function runHandOffClaudeOAuthToRunner(
  runner: LiveClaudeOAuthRunner,
): Promise<LiveRunnerHandoffOutcome> {
  const current = currentPayload(runner.providerId);
  if (!current) return 'failed';
  const { config, payload } = current;
  let notified = false;
  const notifyHandoff = () => {
    if (notified) return;
    notified = true;
    try {
      runner.onHandoff?.(payload);
    } catch {
      // Observation hook must not block credential handoff.
    }
  };
  try {
    // Claude Code falls back to this file while it has no Keychain item yet,
    // and reads it everywhere but macOS. Written before anything is awaited:
    // the runner is live now, but could exit while the Keychain is slow, and
    // the session's next launch may have cleared this file by then.
    writeCredentialsFile(runner.sessionDir, config);
    notifyHandoff();
  } catch (err) {
    logger.warn(
      {
        err,
        providerId: runner.providerId,
        folder: runner.folder,
        agentId: runner.agentId,
      },
      'Failed to hand refreshed OAuth credentials to a live runner credentials file',
    );
  }
  try {
    const result = await syncClaudeKeychainOAuth(runner.configDir, {
      providerId: runner.providerId,
      claudeAiOauth: payload,
      grantId: providerOAuthGrantIdIfCurrent(runner.providerId, payload),
      folder: runner.folder,
      persistRefreshedCredentials: (expected, refreshed) =>
        updateProviderOAuthCredentialsIfCurrent(
          runner.providerId,
          expected,
          refreshed,
        ),
      requireCurrentOwner: true,
    });
    if (sameCredential(result, payload)) {
      notifyHandoff();
      return 'handed_off';
    }
    return 'kept';
  } catch (err) {
    if (err instanceof MacosKeychainOwnerChangedError) return 'kept';
    logger.warn(
      {
        providerId: runner.providerId,
        folder: runner.folder,
        agentId: runner.agentId,
        error: err instanceof Error ? err.name : typeof err,
      },
      'Failed to hand refreshed OAuth credentials to a live runner Keychain item',
    );
    return 'failed';
  }
}

/**
 * Write the provider's current credential into one live runner's stores.
 * Never throws.
 */
export function handOffClaudeOAuthToRunner(
  runner: LiveClaudeOAuthRunner,
): Promise<LiveRunnerHandoffOutcome> {
  const task = runHandOffClaudeOAuthToRunner(runner);
  let bucket = inFlightRunnerHandoffs.get(runner.configDir);
  if (!bucket) {
    bucket = new Set();
    inFlightRunnerHandoffs.set(runner.configDir, bucket);
  }
  bucket.add(task);
  const cleanup = () => {
    bucket.delete(task);
    if (bucket.size === 0) {
      inFlightRunnerHandoffs.delete(runner.configDir);
    }
  };
  void task.then(cleanup, cleanup);
  return task;
}

/**
 * Write a host rotation into the stores of every live runner of the provider.
 * The credentials files are written before this returns its promise, only the
 * Keychain items are left to wait for. Never throws.
 */
export async function handOffClaudeOAuthRotation(
  providerId: string,
): Promise<LiveRunnerHandoff[]> {
  return Promise.all(
    [...liveRunners.values()]
      .filter((runner) => runner.providerId === providerId)
      .map(async (runner) => ({
        folder: runner.folder,
        agentId: runner.agentId,
        outcome: await handOffClaudeOAuthToRunner(runner).catch(
          (): LiveRunnerHandoffOutcome => 'failed',
        ),
      })),
  );
}
