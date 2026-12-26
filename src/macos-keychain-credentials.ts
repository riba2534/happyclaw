/**
 * macOS Keychain credential reconciliation for host-mode Claude runners.
 *
 * Claude Code prefers its Keychain item over `.credentials.json`. HappyClaw
 * therefore has to reconcile that item before every host spawn and whenever it
 * hands a host rotation to a live runner. A separate ownership item records
 * which provider owns the credential and the last credential fingerprint
 * HappyClaw confirmed. That lets us distinguish an SDK refresh from an explicit
 * provider update without putting tokens in metadata.
 *
 * The Claude item can also contain MCP OAuth state. We only replace or remove
 * `claudeAiOauth`; every unrelated field is preserved.
 */
import { spawn } from 'child_process';
import crypto from 'crypto';
import os from 'os';

import { logger } from './logger.js';

const SECURITY_BIN = '/usr/bin/security';
const SECURITY_TIMEOUT_MS = 10_000;
const NOT_FOUND_MARKER = 'could not be found';
/**
 * Exact `security` results: exit status and the only stderr line
 * (SecurityTool's sec_perror for errSecItemNotFound / errSecNoDefaultKeychain).
 */
const ITEM_NOT_FOUND = {
  exitCode: 44,
  stderr:
    'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
};
const NO_DEFAULT_KEYCHAIN = {
  exitCode: 1,
  stderr:
    'security: SecKeychainCopyDefault: A default keychain could not be found.',
};
const OWNERSHIP_SUFFIX = '.happyclaw-provider-owner';
/**
 * `security -i` reads each command through a fixed 4096-byte line buffer.
 * Overflowing it is not a clean failure: security runs the truncated prefix —
 * storing a mangled payload — and only then rejects the remainder as an unknown
 * command. A Keychain item that also carries `mcpOAuth` for a handful of MCP
 * servers passes 4KB easily, so any command at risk of crossing this boundary
 * has to go through argv instead. Kept below the real 4096-byte cutoff so the
 * check never depends on counting the trailing newline exactly.
 */
const SECURITY_INTERACTIVE_LINE_LIMIT = 4000;

export interface KeychainClaudeAiOauth {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
  subscriptionType?: string;
}

interface KeychainOwnership {
  version: 1;
  providerId: string;
  credentialFingerprint: string | null;
  /**
   * The provider login (`claudeOAuthGrantId`) HappyClaw last accounted for in
   * this item: the one the confirmed credential came from or, for a conflict
   * found on a record written before logins were recorded here, the one the
   * provider held then. Absent when unknown.
   */
  grantId?: string | null;
}

interface KeychainRead {
  value: string | null;
  /** `security` reported exactly "item not found", not just a similar error. */
  confirmedMissing: boolean;
}

interface SecurityCommandRequest {
  args: string[];
  stdin?: string;
  timeoutMs: number;
}

interface SecurityCommandOutput {
  stdout: string;
  stderr: string;
}

export type SecurityCommandRunner = (
  request: SecurityCommandRequest,
) => Promise<SecurityCommandOutput>;

/**
 * Lets a reconcile/remove that hands the Keychain item to a different owner
 * (or strips OAuth credentials on a non-OAuth override) first adopt an SDK
 * refresh the previous owner left behind. Claude Code writes its own refresh
 * only to this item, so the rotated refresh token exists nowhere else;
 * overwriting or removing it unharvested strands that Provider on a refresh
 * token the authorization server has already invalidated.
 */
export interface KeychainPreviousOwnerHarvest {
  loadProviderCredentials: (providerId: string) => KeychainClaudeAiOauth | null;
  /**
   * Return the login marker only while the provider still holds the exact
   * credential snapshot returned by `loadProviderCredentials`. `undefined`
   * means the snapshot is no longer current or its login generation is
   * unknown; `null` is a known pre-marker generation.
   */
  providerOAuthGrantIdIfCurrent?: (
    providerId: string,
    expected: KeychainClaudeAiOauth,
  ) => string | null | undefined | Promise<string | null | undefined>;
  persistProviderRefresh: (
    providerId: string,
    expected: KeychainClaudeAiOauth,
    refreshed: KeychainClaudeAiOauth,
  ) => Promise<boolean> | boolean;
}

export interface ReconcileClaudeKeychainOptions {
  providerId: string;
  claudeAiOauth: KeychainClaudeAiOauth;
  persistRefreshedCredentials?: (
    expected: KeychainClaudeAiOauth,
    refreshed: KeychainClaudeAiOauth,
  ) => Promise<boolean> | boolean;
  /** Workspace folder, used only to give operational log lines context. */
  folder?: string;
  previousOwner?: KeychainPreviousOwnerHarvest;
  /**
   * Set when handing a rotation to a live runner: an item recorded for another
   * owner is left alone (MacosKeychainOwnerChangedError) instead of taken over.
   */
  requireCurrentOwner?: boolean;
  /**
   * The provider login `claudeAiOauth` comes from: its
   * `claudeOAuthGrantId`, new on every sign-in or pasted credential and kept
   * through renewals; null for a credential stored before logins were
   * tracked. Omit it when it is not known for this exact credential.
   */
  grantId?: string | null;
}

export interface RemoveClaudeKeychainOAuthOptions {
  /**
   * Preserve both Keychain items when an official API-key hand-off cannot
   * prove that stripping OAuth is safe. Other cleanup callers retain their
   * historical best-effort behavior.
   */
  preserveOnHarvestFailure?: boolean;
}

export class MacosKeychainCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MacosKeychainCredentialError';
  }
}

/**
 * The provider's credential and the Keychain item both changed since the last
 * confirmed write, and nothing shows the provider was signed in again since:
 * either one may hold the live token. A retry reads the same state again, so
 * the user has to choose, by going back to the previous model or signing the
 * connection in again.
 */
export class MacosKeychainCredentialConflictError extends MacosKeychainCredentialError {
  constructor() {
    super('Provider and Keychain OAuth credentials changed concurrently');
    this.name = 'MacosKeychainCredentialConflictError';
  }
}

/** `requireCurrentOwner`: the item belongs to another connection by now. */
export class MacosKeychainOwnerChangedError extends MacosKeychainCredentialError {
  constructor() {
    super('Keychain OAuth item belongs to another provider');
    this.name = 'MacosKeychainOwnerChangedError';
  }
}

class SecurityCommandError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly exitCode: number | null,
  ) {
    super(message);
  }
}

/**
 * Whether a failed `security` run is exactly this result: its exit status and
 * nothing on stderr but this one line. A timeout (no exit status), another
 * message, or extra output does not match.
 */
function isExactSecurityFailure(
  err: unknown,
  expected: { exitCode: number; stderr: string },
): boolean {
  const failure = err as { exitCode?: unknown; stderr?: unknown } | null;
  return (
    failure?.exitCode === expected.exitCode &&
    typeof failure.stderr === 'string' &&
    failure.stderr.trim() === expected.stderr
  );
}

/** Service name used by Claude Code for a non-default CLAUDE_CONFIG_DIR. */
export function claudeKeychainServiceName(configDir: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(configDir)
    .digest('hex')
    .slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}

export function claudeKeychainOwnershipServiceName(configDir: string): string {
  return `${claudeKeychainServiceName(configDir)}${OWNERSHIP_SUFFIX}`;
}

function normalizeScopes(scopes: string[]): string[] {
  return [...new Set(scopes)].sort();
}

/** Validate and canonicalize the complete claudeAiOauth value we manage. */
export function normalizeClaudeAiOauth(value: unknown): KeychainClaudeAiOauth {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MacosKeychainCredentialError(
      'Keychain claudeAiOauth is not an object',
    );
  }
  const oauth = value as Record<string, unknown>;
  if (
    typeof oauth.accessToken !== 'string' ||
    !oauth.accessToken ||
    typeof oauth.refreshToken !== 'string' ||
    !oauth.refreshToken ||
    typeof oauth.expiresAt !== 'number' ||
    !Number.isFinite(oauth.expiresAt) ||
    !Array.isArray(oauth.scopes) ||
    !oauth.scopes.every(
      (scope) => typeof scope === 'string' && scope.length > 0,
    )
  ) {
    throw new MacosKeychainCredentialError(
      'Keychain claudeAiOauth is incomplete or invalid',
    );
  }
  const normalized: KeychainClaudeAiOauth = {
    accessToken: oauth.accessToken,
    refreshToken: oauth.refreshToken,
    expiresAt: oauth.expiresAt,
    scopes: normalizeScopes(oauth.scopes as string[]),
  };
  if (
    oauth.subscriptionType !== undefined &&
    (typeof oauth.subscriptionType !== 'string' || !oauth.subscriptionType)
  ) {
    throw new MacosKeychainCredentialError(
      'Keychain claudeAiOauth subscriptionType is invalid',
    );
  }
  if (typeof oauth.subscriptionType === 'string') {
    normalized.subscriptionType = oauth.subscriptionType;
  }
  return normalized;
}

function isEmptyTokenField(value: unknown): boolean {
  return value === undefined || value === '';
}

/**
 * Claude Code does not delete its Keychain item when an OAuth account is
 * revoked or logged out; it blanks `claudeAiOauth` in place, leaving empty
 * tokens and a zero expiry. Such a value holds no credential at all, so it is
 * safe to treat as "no existing OAuth" rather than as a corrupt value.
 *
 * Deliberately narrow: both tokens must be empty or missing and the expiry
 * must be zero or missing. A value with only some credential fields blanked is
 * not a known Claude Code state and must still fail closed.
 */
export function isClearedClaudeAiOauth(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const oauth = value as Record<string, unknown>;
  return (
    isEmptyTokenField(oauth.accessToken) &&
    isEmptyTokenField(oauth.refreshToken) &&
    (oauth.expiresAt === undefined || oauth.expiresAt === 0)
  );
}

function oauthJson(oauth: KeychainClaudeAiOauth): string {
  return JSON.stringify(normalizeClaudeAiOauth(oauth));
}

function oauthFingerprint(oauth: KeychainClaudeAiOauth): string {
  return crypto.createHash('sha256').update(oauthJson(oauth)).digest('hex');
}

function oauthEqual(
  left: KeychainClaudeAiOauth,
  right: KeychainClaudeAiOauth,
): boolean {
  return oauthJson(left) === oauthJson(right);
}

function sharesCredentialLineage(
  left: KeychainClaudeAiOauth,
  right: KeychainClaudeAiOauth,
): boolean {
  return (
    left.accessToken === right.accessToken ||
    left.refreshToken === right.refreshToken
  );
}

function parsePayload(existingJson: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(existingJson);
  } catch {
    throw new MacosKeychainCredentialError(
      'Keychain credential payload is not valid JSON',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MacosKeychainCredentialError(
      'Keychain credential payload is not a JSON object',
    );
  }
  return parsed as Record<string, unknown>;
}

/**
 * Merge the complete normalized OAuth value while preserving MCP OAuth and all
 * other Keychain fields. Returns null only for a semantic no-op.
 */
export function mergeClaudeKeychainPayload(
  existingJson: string,
  claudeAiOauth: KeychainClaudeAiOauth | null,
): string | null {
  const payload = parsePayload(existingJson);
  if (claudeAiOauth === null) {
    if (!('claudeAiOauth' in payload)) return null;
    delete payload.claudeAiOauth;
    return JSON.stringify(payload);
  }

  const desired = normalizeClaudeAiOauth(claudeAiOauth);
  if (
    'claudeAiOauth' in payload &&
    !isClearedClaudeAiOauth(payload.claudeAiOauth)
  ) {
    const existing = normalizeClaudeAiOauth(payload.claudeAiOauth);
    if (oauthEqual(existing, desired)) return null;
  }
  payload.claudeAiOauth = desired;
  return JSON.stringify(payload);
}

function quoteSecurityInteractive(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')}"`;
}

async function defaultSecurityRunner(
  request: SecurityCommandRequest,
): Promise<SecurityCommandOutput> {
  return await new Promise<SecurityCommandOutput>((resolve, reject) => {
    const child = spawn(SECURITY_BIN, request.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      finish(() =>
        reject(
          new SecurityCommandError(
            'security command timed out',
            Buffer.concat(stderr).toString('utf8'),
            null,
          ),
        ),
      );
    }, request.timeoutMs);

    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout.push(Buffer.from(chunk));
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr.push(Buffer.from(chunk));
    });
    child.stdin.on('error', (err) => {
      finish(() =>
        reject(
          new SecurityCommandError(
            `security stdin failed: ${err.message}`,
            Buffer.concat(stderr).toString('utf8'),
            null,
          ),
        ),
      );
    });
    child.on('error', (err) => {
      finish(() =>
        reject(
          new SecurityCommandError(`security failed: ${err.message}`, '', null),
        ),
      );
    });
    child.on('close', (code, signal) => {
      const stdoutText = Buffer.concat(stdout).toString('utf8');
      const stderrText = Buffer.concat(stderr).toString('utf8');
      if (timedOut) {
        finish(() =>
          reject(
            new SecurityCommandError(
              'security command timed out',
              stderrText,
              null,
            ),
          ),
        );
      } else if (code !== 0) {
        finish(() =>
          reject(
            new SecurityCommandError(
              `security exited with ${code ?? signal ?? 'unknown status'}`,
              stderrText,
              code,
            ),
          ),
        );
      } else {
        finish(() => resolve({ stdout: stdoutText, stderr: stderrText }));
      }
    });
    if (request.stdin !== undefined) child.stdin.end(request.stdin);
    else child.stdin.end();
  });
}

function parseOwnership(json: string): KeychainOwnership {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new MacosKeychainCredentialError(
      'Keychain provider ownership payload is not valid JSON',
    );
  }
  const value = parsed as Partial<KeychainOwnership> | null;
  if (
    !value ||
    value.version !== 1 ||
    typeof value.providerId !== 'string' ||
    !value.providerId ||
    (value.credentialFingerprint !== null &&
      typeof value.credentialFingerprint !== 'string') ||
    (value.grantId !== undefined &&
      value.grantId !== null &&
      typeof value.grantId !== 'string')
  ) {
    throw new MacosKeychainCredentialError(
      'Keychain provider ownership payload is invalid',
    );
  }
  return value as KeychainOwnership;
}

export class MacosKeychainCredentialStore {
  private readonly serviceQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly account: () => string = () => os.userInfo().username,
    private readonly runSecurity: SecurityCommandRunner = defaultSecurityRunner,
  ) {}

  private async withServiceLock<T>(
    service: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.serviceQueues.get(service) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.serviceQueues.set(service, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.serviceQueues.get(service) === tail) {
        this.serviceQueues.delete(service);
      }
    }
  }

  /**
   * With HOME pointed somewhere without `Library/Keychains` (a scratch HOME in
   * tests, a service account) there is no default Keychain, and creating an
   * item makes macOS put up a modal "cannot find the keychain to store <user>"
   * dialog and then fails. When `security` confirmed that neither item is in
   * the search list and that there is no default Keychain, Claude Code under
   * the same HOME reads nothing from the Keychain and uses the credentials
   * file, so there is nothing to sync and the ownership record is not created.
   * Anything less certain (an item that exists or could not be confirmed
   * missing, a timeout, another error) keeps the Keychain path and its
   * fail-closed errors. Existing items are updated in place, which works
   * without a default Keychain.
   */
  private async nothingToSyncWithoutDefaultKeychain(
    existing: KeychainRead,
    ownership: KeychainRead,
  ): Promise<boolean> {
    if (!existing.confirmedMissing || !ownership.confirmedMissing) {
      return false;
    }
    try {
      await this.runSecurity({
        args: ['default-keychain'],
        timeoutMs: SECURITY_TIMEOUT_MS,
      });
      return false;
    } catch (err) {
      return isExactSecurityFailure(err, NO_DEFAULT_KEYCHAIN);
    }
  }

  private async read(service: string): Promise<KeychainRead> {
    let account: string;
    try {
      account = this.account();
    } catch {
      throw new MacosKeychainCredentialError(
        'Unable to resolve the macOS Keychain account',
      );
    }
    try {
      const output = await this.runSecurity({
        args: ['find-generic-password', '-s', service, '-a', account, '-w'],
        timeoutMs: SECURITY_TIMEOUT_MS,
      });
      return { value: output.stdout.trim(), confirmedMissing: false };
    } catch (err) {
      const stderr =
        err instanceof SecurityCommandError
          ? err.stderr
          : typeof (err as { stderr?: unknown })?.stderr === 'string'
            ? ((err as { stderr: string }).stderr ?? '')
            : '';
      if (
        (err instanceof SecurityCommandError && err.exitCode === 44) ||
        stderr.toLowerCase().includes(NOT_FOUND_MARKER)
      ) {
        return {
          value: null,
          confirmedMissing: isExactSecurityFailure(err, ITEM_NOT_FOUND),
        };
      }
      throw new MacosKeychainCredentialError(
        `Unable to read macOS Keychain item ${service}`,
      );
    }
  }

  private async write(service: string, payload: string): Promise<void> {
    let account: string;
    try {
      account = this.account();
    } catch {
      throw new MacosKeychainCredentialError(
        'Unable to resolve the macOS Keychain account',
      );
    }
    const input = [
      'add-generic-password',
      '-U',
      '-s',
      quoteSecurityInteractive(service),
      '-a',
      quoteSecurityInteractive(account),
      '-w',
      quoteSecurityInteractive(payload),
    ].join(' ');
    try {
      // `security -i` reads the command from stdin, so OAuth/MCP payloads never
      // appear in process argv or the process environment. Prefer it whenever
      // the command fits, and fall back to argv rather than let the payload be
      // silently truncated (see SECURITY_INTERACTIVE_LINE_LIMIT). The fallback
      // trades argv exposure for correctness: a corrupted credential item locks
      // the user out of host mode, and the value is only readable by processes
      // already running as the same user.
      const request: SecurityCommandRequest =
        Buffer.byteLength(input, 'utf8') + 1 <= SECURITY_INTERACTIVE_LINE_LIMIT
          ? {
              args: ['-i'],
              stdin: `${input}\n`,
              timeoutMs: SECURITY_TIMEOUT_MS,
            }
          : {
              args: [
                'add-generic-password',
                '-U',
                '-s',
                service,
                '-a',
                account,
                '-w',
                payload,
              ],
              timeoutMs: SECURITY_TIMEOUT_MS,
            };
      await this.runSecurity(request);
    } catch {
      throw new MacosKeychainCredentialError(
        `Unable to write macOS Keychain item ${service}`,
      );
    }
  }

  private async writeOwnership(
    service: string,
    providerId: string,
    credentialFingerprint: string | null,
    grantId?: string | null,
  ): Promise<void> {
    await this.write(
      `${service}${OWNERSHIP_SUFFIX}`,
      JSON.stringify({
        version: 1,
        providerId,
        credentialFingerprint,
        ...(grantId !== undefined ? { grantId } : {}),
      } satisfies KeychainOwnership),
    );
  }

  async reconcile(
    configDir: string,
    options: ReconcileClaudeKeychainOptions,
  ): Promise<KeychainClaudeAiOauth> {
    const desired = normalizeClaudeAiOauth(options.claudeAiOauth);
    if (this.platform !== 'darwin') return desired;
    if (!options.providerId) {
      throw new MacosKeychainCredentialError(
        'A provider ID is required for macOS Keychain OAuth reconciliation',
      );
    }

    const service = claudeKeychainServiceName(configDir);
    return await this.withServiceLock(service, async () => {
      const [existingRead, ownershipRead] = await Promise.all([
        this.read(service),
        this.read(`${service}${OWNERSHIP_SUFFIX}`),
      ]);
      const existingJson = existingRead.value;
      const ownershipJson = ownershipRead.value;
      const desiredFingerprint = oauthFingerprint(desired);
      const ownership = ownershipJson ? parseOwnership(ownershipJson) : null;

      if (
        options.requireCurrentOwner &&
        ownership &&
        ownership.providerId !== options.providerId
      ) {
        throw new MacosKeychainOwnerChangedError();
      }

      if (existingJson === null) {
        if (
          await this.nothingToSyncWithoutDefaultKeychain(
            existingRead,
            ownershipRead,
          )
        ) {
          return desired;
        }
        await this.writeOwnership(
          service,
          options.providerId,
          desiredFingerprint,
          options.grantId,
        );
        return desired;
      }

      const payload = parsePayload(existingJson);
      const clearedByClaudeCode = isClearedClaudeAiOauth(payload.claudeAiOauth);
      const existingOauth =
        payload.claudeAiOauth === undefined || clearedByClaudeCode
          ? null
          : normalizeClaudeAiOauth(payload.claudeAiOauth);

      if (existingOauth === null) {
        if (clearedByClaudeCode) {
          // Claude Code blanked the item after the previous account was
          // revoked. Without this branch every later spawn fails forever, even
          // after switching to a healthy account. If the same provider still
          // owns the item, the credential written back is probably the revoked
          // one and will be blanked again until that provider signs in afresh.
          logger.warn(
            {
              folder: options.folder ?? null,
              service,
              previousProviderId: ownership?.providerId ?? null,
              providerId: options.providerId,
              likelyRevoked: ownership?.providerId === options.providerId,
            },
            'Replacing Keychain claudeAiOauth cleared by Claude Code with the selected provider credentials',
          );
        }
        const merged = mergeClaudeKeychainPayload(existingJson, desired);
        if (merged !== null) await this.write(service, merged);
        await this.writeOwnership(
          service,
          options.providerId,
          desiredFingerprint,
          options.grantId,
        );
        return desired;
      }

      const existingFingerprint = oauthFingerprint(existingOauth);
      // Nothing confirms what HappyClaw last wrote here: there is no
      // ownership item yet, or this provider holds it without a fingerprint
      // because a switch to it records the owner before writing the token
      // and that write did not finish (the item still holds the previous
      // account's token). remove() strips the token before it clears the
      // fingerprint, so what it leaves takes the no-OAuth branch above.
      if (
        !ownership ||
        (ownership.providerId === options.providerId &&
          ownership.credentialFingerprint === null)
      ) {
        if (oauthEqual(existingOauth, desired)) {
          await this.writeOwnership(
            service,
            options.providerId,
            desiredFingerprint,
            options.grantId,
          );
          return desired;
        }
        if (!sharesCredentialLineage(existingOauth, desired)) {
          // No ownership item means this is the first reconcile after the
          // upgrade that introduced ownership tracking, and an unconfirmed
          // one an interrupted switch, so an unrelated credential is the
          // expected state rather than a suspicious one.
          //
          // Failing closed here is unrecoverable for a multi-account provider
          // pool: the item holds whichever account was seeded last, the pool
          // keeps rotating, and no selected provider can ever match it — so
          // host mode stays blocked for every provider, forever, with no
          // supported way to clear the item.
          //
          // There is also no third party to protect. The service name is
          // derived from HappyClaw's own CLAUDE_CONFIG_DIR, so HappyClaw is the
          // only writer of that item. Adopt the selected provider and record
          // ownership once, as before ownership tracking; every later
          // reconcile takes the rotation-aware branches below.
          const migrated = mergeClaudeKeychainPayload(existingJson, desired);
          if (migrated !== null) await this.write(service, migrated);
          await this.writeOwnership(
            service,
            options.providerId,
            desiredFingerprint,
            options.grantId,
          );
          return desired;
        }
        if (existingOauth.expiresAt > desired.expiresAt) {
          await this.persistRefresh(options, desired, existingOauth);
          await this.writeOwnership(
            service,
            options.providerId,
            existingFingerprint,
            options.grantId,
          );
          return existingOauth;
        }
        const merged = mergeClaudeKeychainPayload(existingJson, desired);
        if (merged !== null) await this.write(service, merged);
        await this.writeOwnership(
          service,
          options.providerId,
          desiredFingerprint,
          options.grantId,
        );
        return desired;
      }

      if (ownership.providerId !== options.providerId) {
        await this.adoptPreviousOwnerRefresh(
          options.previousOwner,
          ownership,
          existingOauth,
        );
        // Clear the previous owner's fingerprint before writing the new
        // account's token so an interrupted write cannot leave the old owner
        // pointing at the new account's Keychain credential.
        await this.writeOwnership(service, options.providerId, null);
        const merged = mergeClaudeKeychainPayload(existingJson, desired);
        if (merged !== null) await this.write(service, merged);
        await this.writeOwnership(
          service,
          options.providerId,
          desiredFingerprint,
          options.grantId,
        );
        return desired;
      }

      if (existingFingerprint === desiredFingerprint) {
        // Also records the login on a record written before logins were
        // recorded here, so a later conflict can tell a new sign-in apart.
        if (
          ownership.credentialFingerprint !== desiredFingerprint ||
          (options.grantId !== undefined &&
            ownership.grantId !== options.grantId)
        ) {
          await this.writeOwnership(
            service,
            options.providerId,
            desiredFingerprint,
            options.grantId,
          );
        }
        return desired;
      }

      if (ownership.credentialFingerprint === desiredFingerprint) {
        // Only a token that outlives the confirmed one is Claude Code's
        // refresh. A different, shorter-lived token is an older credential
        // written back over the item (a write that raced the hand-off of a
        // host rotation to a live runner); adopting it would roll the
        // provider back to a token the rotation already retired.
        if (
          existingOauth.refreshToken !== desired.refreshToken &&
          existingOauth.expiresAt <= desired.expiresAt
        ) {
          logger.warn(
            {
              folder: options.folder ?? null,
              service,
              providerId: options.providerId,
            },
            'Replacing an older Keychain OAuth credential written back over the provider credential',
          );
          const merged = mergeClaudeKeychainPayload(existingJson, desired);
          if (merged !== null) await this.write(service, merged);
          await this.writeOwnership(
            service,
            options.providerId,
            desiredFingerprint,
            options.grantId,
          );
          return desired;
        }
        await this.persistRefresh(options, desired, existingOauth);
        await this.writeOwnership(
          service,
          options.providerId,
          existingFingerprint,
          options.grantId,
        );
        return existingOauth;
      }

      if (ownership.credentialFingerprint === existingFingerprint) {
        const merged = mergeClaudeKeychainPayload(existingJson, desired);
        if (merged !== null) await this.write(service, merged);
        await this.writeOwnership(
          service,
          options.providerId,
          desiredFingerprint,
          options.grantId,
        );
        return desired;
      }

      // Both moved since the last confirmed write. Typically a run on an
      // API-key connection left this item to its owner, Claude Code there
      // refreshed the token in it, and the provider was signed in again.
      // A provider holding a login other than the one recorded here was
      // signed in again (or given pasted credentials) after HappyClaw last
      // wrote or checked this item. Only HappyClaw writes logins into it, so
      // the Keychain can only hold Claude Code's refresh of an older login:
      // the explicit sign-in wins, as in the previous-owner harvest, and the
      // dropped refresh belongs to a login the provider no longer stores.
      // Expiry times cannot tell these apart: a pasted credential keeps the
      // expiry it was exported with, and the host renews the same login
      // right before a launch.
      if (
        options.grantId !== undefined &&
        ownership.grantId !== undefined &&
        options.grantId !== ownership.grantId
      ) {
        logger.warn(
          {
            folder: options.folder ?? null,
            service,
            providerId: options.providerId,
          },
          'Replacing a Keychain OAuth refresh of a replaced login with the provider sign-in',
        );
        const merged = mergeClaudeKeychainPayload(existingJson, desired);
        if (merged !== null) await this.write(service, merged);
        await this.writeOwnership(
          service,
          options.providerId,
          desiredFingerprint,
          options.grantId,
        );
        return desired;
      }

      // The same login on both sides, or no record of which login was
      // written: either credential may be the live one, so neither is
      // overwritten. A record from before logins were recorded here notes
      // the provider's current one, so signing in again settles this.
      if (ownership.grantId === undefined && options.grantId !== undefined) {
        await this.writeOwnership(
          service,
          options.providerId,
          ownership.credentialFingerprint,
          options.grantId,
        );
      }
      throw new MacosKeychainCredentialConflictError();
    });
  }

  private async adoptPreviousOwnerRefresh(
    harvest: KeychainPreviousOwnerHarvest | undefined,
    ownership: KeychainOwnership,
    existingOauth: KeychainClaudeAiOauth,
  ): Promise<void> {
    if (!harvest || !ownership.credentialFingerprint) return;
    // Unchanged since HappyClaw's last confirmed write: nothing to adopt.
    if (oauthFingerprint(existingOauth) === ownership.credentialFingerprint) {
      return;
    }
    let previous: KeychainClaudeAiOauth;
    try {
      const loaded = harvest.loadProviderCredentials(ownership.providerId);
      if (!loaded) return;
      previous = normalizeClaudeAiOauth(loaded);
    } catch (err) {
      logger.warn(
        { err, providerId: ownership.providerId },
        'Failed to load previous Keychain OAuth owner for refresh harvest',
      );
      return;
    }
    // An explicit update of the previous Provider since our write wins.
    // Matching ownership.credentialFingerprint is the same lineage gate the
    // same-provider persistRefresh path uses (ownership fingerprint === desired).
    if (oauthFingerprint(previous) !== ownership.credentialFingerprint) {
      logger.warn(
        { providerId: ownership.providerId },
        'Skipped previous-owner Keychain OAuth harvest (store no longer matches ownership fingerprint)',
      );
      return;
    }
    // Only a lifetime-extending rewrite is evidence of an SDK refresh.
    if (existingOauth.expiresAt <= previous.expiresAt) {
      logger.warn(
        { providerId: ownership.providerId },
        'Skipped previous-owner Keychain OAuth harvest (Keychain expiry not later)',
      );
      return;
    }
    try {
      const persisted = await harvest.persistProviderRefresh(
        ownership.providerId,
        previous,
        existingOauth,
      );
      if (persisted) {
        logger.info(
          {
            providerId: ownership.providerId,
            previousExpiresAt: previous.expiresAt,
            refreshedExpiresAt: existingOauth.expiresAt,
          },
          'Harvested previous-owner Keychain OAuth refresh before overwrite',
        );
      } else {
        logger.warn(
          { providerId: ownership.providerId },
          'Declined previous-owner Keychain OAuth refresh harvest (CAS mismatch)',
        );
      }
    } catch (err) {
      // Best effort: never block the newly selected Provider's spawn.
      logger.warn(
        { err, providerId: ownership.providerId },
        'Failed to persist previous-owner Keychain OAuth refresh harvest',
      );
    }
  }

  /**
   * Decide whether an official API-key hand-off may remove a live OAuth item.
   * The provider is loaded once and every branch below reasons from that exact
   * snapshot. A grant callback is consulted only for the two-sided-change
   * case, and it must validate that same snapshot before returning a marker.
   */
  private async canSafelyRemoveApiKeyOAuth(
    harvest: KeychainPreviousOwnerHarvest | undefined,
    ownership: KeychainOwnership,
    existingOauth: KeychainClaudeAiOauth,
  ): Promise<boolean> {
    if (!harvest || !ownership.credentialFingerprint) return false;

    let previous: KeychainClaudeAiOauth;
    try {
      const loaded = harvest.loadProviderCredentials(ownership.providerId);
      if (!loaded) return false;
      previous = normalizeClaudeAiOauth(loaded);
    } catch {
      return false;
    }

    const existingFingerprint = oauthFingerprint(existingOauth);
    const ownerFingerprint = ownership.credentialFingerprint;
    const providerFingerprint = oauthFingerprint(previous);

    // The provider and Keychain hold the same payload, or only the provider
    // changed while the Keychain still matches the confirmed owner. Either
    // way the provider copy remains authoritative and no expiry is needed.
    if (
      providerFingerprint === existingFingerprint ||
      existingFingerprint === ownerFingerprint
    ) {
      return true;
    }

    // Only the Keychain changed: require the existing previous-owner harvest
    // proof and its compare-and-swap persistence before stripping the item.
    if (providerFingerprint === ownerFingerprint) {
      if (existingOauth.expiresAt <= previous.expiresAt) return false;
      try {
        return await harvest.persistProviderRefresh(
          ownership.providerId,
          previous,
          existingOauth,
        );
      } catch {
        return false;
      }
    }

    // Both sides changed. Expiry order is not evidence of a new login; only a
    // known, distinct grant from the exact provider snapshot can prove one.
    if (
      ownership.grantId === undefined ||
      !harvest.providerOAuthGrantIdIfCurrent
    ) {
      return false;
    }
    let providerGrantId: string | null | undefined;
    try {
      providerGrantId = await harvest.providerOAuthGrantIdIfCurrent(
        ownership.providerId,
        previous,
      );
    } catch {
      return false;
    }
    return (
      providerGrantId !== undefined && providerGrantId !== ownership.grantId
    );
  }

  private async persistRefresh(
    options: ReconcileClaudeKeychainOptions,
    expected: KeychainClaudeAiOauth,
    refreshed: KeychainClaudeAiOauth,
  ): Promise<void> {
    if (!options.persistRefreshedCredentials) {
      throw new MacosKeychainCredentialError(
        'Refreshed Keychain OAuth credentials cannot be persisted',
      );
    }
    let persisted: boolean;
    try {
      persisted = await options.persistRefreshedCredentials(
        expected,
        refreshed,
      );
    } catch {
      throw new MacosKeychainCredentialError(
        'Unable to persist refreshed Keychain OAuth credentials',
      );
    }
    if (!persisted) {
      throw new MacosKeychainCredentialError(
        'Provider OAuth credentials changed during Keychain reconciliation',
      );
    }
  }

  async remove(
    configDir: string,
    providerId: string,
    previousOwner?: KeychainPreviousOwnerHarvest,
    options: RemoveClaudeKeychainOAuthOptions = {},
  ): Promise<void> {
    if (this.platform !== 'darwin') return;
    if (!providerId) {
      throw new MacosKeychainCredentialError(
        'A provider ID is required for macOS Keychain OAuth cleanup',
      );
    }
    const service = claudeKeychainServiceName(configDir);
    await this.withServiceLock(service, async () => {
      const [existingRead, ownershipRead] = await Promise.all([
        this.read(service),
        this.read(`${service}${OWNERSHIP_SUFFIX}`),
      ]);
      // Nothing to strip and no earlier owner to supersede: a session that
      // never held an OAuth login needs no ownership record either.
      if (existingRead.confirmedMissing && ownershipRead.confirmedMissing) {
        return;
      }
      const existingJson = existingRead.value;
      const ownershipJson = ownershipRead.value;
      let ownership: KeychainOwnership | null;
      try {
        ownership =
          ownershipJson !== null ? parseOwnership(ownershipJson) : null;
      } catch (err) {
        if (!options.preserveOnHarvestFailure) throw err;
        // A missing or known-cleared OAuth value contains no live secret and
        // can still be stripped. A live value with unknown ownership must be
        // retained byte-for-byte instead.
        let hasLiveOauth = false;
        if (existingJson !== null) {
          try {
            const payload = parsePayload(existingJson);
            hasLiveOauth =
              payload.claudeAiOauth !== undefined &&
              !isClearedClaudeAiOauth(payload.claudeAiOauth);
          } catch {
            hasLiveOauth = true;
          }
        }
        if (hasLiveOauth) {
          logger.warn(
            { service, providerId },
            'Preserved macOS Keychain OAuth because ownership metadata is unknown',
          );
          return;
        }
        ownership = null;
      }
      if (existingJson !== null) {
        let existingOauth: KeychainClaudeAiOauth | null;
        try {
          const payload = parsePayload(existingJson);
          existingOauth =
            payload.claudeAiOauth === undefined ||
            isClearedClaudeAiOauth(payload.claudeAiOauth)
              ? null
              : normalizeClaudeAiOauth(payload.claudeAiOauth);
        } catch (err) {
          if (options.preserveOnHarvestFailure) {
            logger.warn(
              { err, service, providerId },
              'Preserved macOS Keychain OAuth because the credential payload is unknown',
            );
            return;
          }
          existingOauth = null;
        }
        if (options.preserveOnHarvestFailure && existingOauth) {
          if (
            !ownership ||
            !ownership.credentialFingerprint ||
            !(await this.canSafelyRemoveApiKeyOAuth(
              previousOwner,
              ownership,
              existingOauth,
            ))
          ) {
            logger.warn(
              {
                service,
                providerId,
                previousProviderId: ownership?.providerId ?? null,
              },
              'Preserved macOS Keychain OAuth because its removal was not proven safe',
            );
            return;
          }
        }
        if (!options.preserveOnHarvestFailure && ownership && existingOauth) {
          await this.adoptPreviousOwnerRefresh(
            previousOwner,
            ownership,
            existingOauth,
          );
        }
        const merged = mergeClaudeKeychainPayload(existingJson, null);
        if (merged !== null) await this.write(service, merged);
        else if (ownershipRead.confirmedMissing) return;
      }
      await this.writeOwnership(service, providerId, null);
    });
  }
}

const defaultStore = new MacosKeychainCredentialStore();

export async function syncClaudeKeychainOAuth(
  configDir: string,
  options: ReconcileClaudeKeychainOptions,
): Promise<KeychainClaudeAiOauth> {
  return await defaultStore.reconcile(configDir, options);
}

export async function removeClaudeKeychainOAuth(
  configDir: string,
  providerId: string,
  previousOwner?: KeychainPreviousOwnerHarvest,
  options?: RemoveClaudeKeychainOAuthOptions,
): Promise<void> {
  await defaultStore.remove(configDir, providerId, previousOwner, options);
}
