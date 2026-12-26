/**
 * Live host runners holding a provider's Claude OAuth credentials, and the
 * hand-off of a host rotation to them.
 *
 * A refresh retires the previous access token at once: a host runner's query
 * failed seconds after a host refresh, with most of its token's lifetime left.
 * Claude Code answers that 401 by re-reading its own credential store and
 * adopting a different access token if one is there. Only when the store
 * still holds the token that was just refused does it spend the stored refresh
 * token itself, and the host has already rotated that one, so the grant
 * refuses it and the run ends with "OAuth session expired and could not be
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
import { syncClaudeKeychainOAuth } from './macos-keychain-credentials.js';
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
}

export type LiveRunnerHandoffOutcome =
  /** The runner's stores now hold the rotation. */
  | 'handed_off'
  /** The Keychain reconcile kept another credential (it was not ours). */
  | 'kept'
  | 'failed';

export interface ClaudeOAuthHandoffSummary {
  /** Live runners of the provider when the rotation was persisted. */
  liveRunners: number;
  handedOff: number;
  kept: number;
  failed: number;
  runners: Array<{
    folder: string;
    agentId: string | null;
    outcome: LiveRunnerHandoffOutcome;
  }>;
}

const liveRunners = new Map<number, LiveClaudeOAuthRunner>();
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

export function liveClaudeOAuthRunners(
  providerId?: string,
): LiveClaudeOAuthRunner[] {
  return [...liveRunners.values()].filter(
    (runner) => providerId === undefined || runner.providerId === providerId,
  );
}

export function liveClaudeOAuthProviderIds(): string[] {
  return [...new Set([...liveRunners.values()].map((r) => r.providerId))];
}

/** Test seam: forget every live runner. */
export function resetLiveClaudeOAuthRunnersForTest(): void {
  liveRunners.clear();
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

/**
 * Write the provider's current credential into one live runner's stores.
 * Never throws.
 */
export async function handOffClaudeOAuthToRunner(
  runner: LiveClaudeOAuthRunner,
): Promise<LiveRunnerHandoffOutcome> {
  const current = currentPayload(runner.providerId);
  if (!current) return 'failed';
  const { config, payload } = current;
  try {
    // Claude Code falls back to this file while it has no Keychain item yet,
    // and reads it everywhere but macOS.
    writeCredentialsFile(runner.sessionDir, config);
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
      previousOwner: {
        loadProviderCredentials: (providerId) => {
          const owner = getProviderById(providerId);
          return owner
            ? buildClaudeAiOauthPayload(providerToConfig(owner))
            : null;
        },
        persistProviderRefresh: (providerId, expected, refreshed) =>
          updateProviderOAuthCredentialsIfCurrent(
            providerId,
            expected,
            refreshed,
          ),
      },
    });
    return sameCredential(result, payload) ? 'handed_off' : 'kept';
  } catch (err) {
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
 * Write a host rotation into the stores of every live runner of the provider.
 * Runs before the fan-out to persisted sessions: a live runner's request can
 * be refused the moment the rotation lands, and the fan-out is one synchronous
 * write per bound session. Never throws.
 */
export async function handOffClaudeOAuthRotation(
  providerId: string,
): Promise<ClaudeOAuthHandoffSummary> {
  const runners = liveClaudeOAuthRunners(providerId);
  const outcomes = await Promise.all(
    runners.map((runner) =>
      handOffClaudeOAuthToRunner(runner).catch(
        (): LiveRunnerHandoffOutcome => 'failed',
      ),
    ),
  );
  const summary: ClaudeOAuthHandoffSummary = {
    liveRunners: runners.length,
    handedOff: 0,
    kept: 0,
    failed: 0,
    runners: [],
  };
  runners.forEach((runner, index) => {
    const outcome = outcomes[index];
    if (outcome === 'handed_off') summary.handedOff++;
    else if (outcome === 'kept') summary.kept++;
    else summary.failed++;
    summary.runners.push({
      folder: runner.folder,
      agentId: runner.agentId,
      outcome,
    });
  });
  return summary;
}
