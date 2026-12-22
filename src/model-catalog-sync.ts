/**
 * Keeping a third-party gateway connection's model list in step with upstream.
 *
 * Every third-party connection with credentials and a model list endpoint is
 * synced every few hours and whenever its detail opens (mergeCatalogModels
 * says what a sync takes). Responses carrying `magpie_label` also mark the
 * connection as magpie. Endpoints that do not expose a usable model list
 * (404/405/501, non-list body, empty list on a non-magpie relay) back off
 * steeply without log spam or affecting normal inference.
 *
 * A sync changes model metadata only. Like an edit of a model's window or
 * efforts, it stops no runner and clears no session: the next launch reads
 * the list as it is.
 */
import { logger } from './logger.js';
import { discoverEndpointModels } from './provider-connectivity.js';
import {
  discoveredModelEntry,
  effectiveProviderModels,
  effortSuffixedBaseModel,
  findPresetsByBaseUrl,
  getModelPreset,
  MAX_PROVIDER_MODELS,
  MODEL_EFFORTS,
  modelsUrlFor,
  resolveModelCapabilities,
  type CatalogSyncResult,
  type DiscoveredModel,
  type ModelEffort,
  type ProviderErrorCode,
  type ProviderGateway,
  type ProviderModelEntry,
} from './model-providers.js';
import {
  getProviderById,
  getProviders,
  isCodexGatewayProvider,
  providerHasCredentials,
  providerToolSearchEnabled,
  recordProviderCatalog,
  type ProviderAuthMode,
  type ProviderCatalogState,
  type UnifiedProvider,
} from './runtime-config.js';

const CATALOG_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** The first scheduled pass waits for startup to settle. */
const CATALOG_SYNC_STARTUP_DELAY_MS = 2 * 60 * 1000;
/** How often the schedule looks for connections that are due. */
const CATALOG_SYNC_TICK_MS = 15 * 60 * 1000;
/** A detail opened again this soon reads what the last sync found. */
const CATALOG_SYNC_RECENT_MS = 60 * 1000;
const CATALOG_BACKOFF_BASE_MS = 15 * 60 * 1000;
const CATALOG_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
/** Longer backoff for non-magpie endpoints that do not expose `/v1/models`. */
const CATALOG_UNSUPPORTED_BACKOFF_BASE_MS = 6 * 60 * 60 * 1000;
const CATALOG_UNSUPPORTED_BACKOFF_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** Upstream ids remembered to tell a new model from a known one. */
const MAX_KNOWN_IDS = 500;

// ─── The list merge ───────────────────────────────────────────

export interface CatalogMerge {
  models: ProviderModelEntry[];
  /** Upstream models that appeared and joined the list by themselves. */
  added: string[];
  /** Upstream models the list does not have, still to be picked. */
  newModels: ProviderModelEntry[];
  /** Listed models the gateway no longer offers. */
  missing: string[];
  /** Every id the gateway listed this time. */
  knownIds: string[];
}

function sameEfforts(
  a: readonly ModelEffort[] | undefined,
  b: readonly ModelEffort[] | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((effort, i) => effort === b[i]);
}

/**
 * A discovered entry with what the sync writes for the fields an admin may
 * override, to tell the admin's value from the sync's next time.
 */
function withSyncedRecord(entry: ProviderModelEntry): ProviderModelEntry {
  const synced = {
    ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
    ...(entry.efforts ? { efforts: entry.efforts } : {}),
  };
  return Object.keys(synced).length > 0 ? { ...entry, synced } : entry;
}

/**
 * Fill known capability defaults for a newly discovered third-party model when
 * upstream omitted them (e.g. a relay returning only `{ id: 'claude-opus-5-6' }`):
 * registry/suffixed context window and pinned effort-suffix effort, matching the
 * Web add flow without modifying `synced` so future sparse syncs keep them.
 */
function enrichNewCatalogEntry(entry: ProviderModelEntry): ProviderModelEntry {
  const known = resolveModelCapabilities(entry);
  const suffixed =
    !known.suggestedContextWindow || known.effortsSource === 'none'
      ? effortSuffixedBaseModel(entry.id)
      : null;
  const next: ProviderModelEntry = { ...entry };
  if (!next.contextWindow) {
    const suggestedWindow =
      known.suggestedContextWindow ??
      suffixed?.capabilities.suggestedContextWindow ??
      null;
    if (suggestedWindow) next.contextWindow = suggestedWindow;
  }
  if (
    next.efforts === undefined &&
    known.effortsSource === 'none' &&
    suffixed
  ) {
    next.efforts = [suffixed.effort];
  }
  return next;
}

/** A field the sync owns outright: the gateway's value, or none. */
function mirror<K extends keyof ProviderModelEntry>(
  entry: ProviderModelEntry,
  key: K,
  value: ProviderModelEntry[K] | undefined,
): void {
  if (value === undefined) delete entry[key];
  else entry[key] = value;
}

/**
 * Merge what the gateway lists now into a connection's model list. A
 * listed model takes the gateway's name, reply limit and vendor; its window
 * and efforts only while they are unset or still what the last sync wrote
 * (`synced`), so an admin's own value stays. A listed model the gateway
 * dropped is marked with the time it was first found gone. Models that
 * appeared since the last sync are new: with `autoAdd` they join the list
 * while there is room, otherwise they wait in `newModels`, with those still
 * waiting from before. Pure; `previous` is the connection's catalog state.
 */
export function mergeCatalogModels(input: {
  models: readonly ProviderModelEntry[];
  discovered: readonly DiscoveredModel[];
  previous: ProviderCatalogState | undefined;
  autoAdd: boolean;
  now: string;
}): CatalogMerge {
  const upstream = new Map<string, ProviderModelEntry>();
  for (const item of input.discovered) {
    const entry = discoveredModelEntry(item);
    if (entry && !upstream.has(entry.id)) {
      upstream.set(entry.id, withSyncedRecord(entry));
    }
  }
  const missing: string[] = [];
  const models = input.models.map((current) => {
    const found = upstream.get(current.id);
    const next: ProviderModelEntry = { ...current };
    if (!found) {
      next.upstreamMissingSince = current.upstreamMissingSince ?? input.now;
      missing.push(current.id);
      return next;
    }
    delete next.upstreamMissingSince;
    mirror(next, 'displayName', found.displayName);
    mirror(next, 'maxOutputTokens', found.maxOutputTokens);
    mirror(next, 'vendor', found.vendor);
    mirror(next, 'thinks', found.thinks);
    const synced = current.synced ?? {};
    if (
      current.contextWindow === undefined ||
      current.contextWindow === synced.contextWindow
    ) {
      mirror(next, 'contextWindow', found.contextWindow);
    }
    if (
      current.efforts === undefined ||
      sameEfforts(current.efforts, synced.efforts) ||
      // Never synced: every effort is what the add wizard fills in, unverified,
      // for a model it knows nothing about (an earlier release read magpie's
      // empty levels as unknown), not an admin's choice.
      (current.synced === undefined &&
        sameEfforts(current.efforts, MODEL_EFFORTS))
    ) {
      mirror(next, 'efforts', found.efforts);
      if (
        next.defaultEffort &&
        next.efforts !== undefined &&
        !next.efforts.includes(next.defaultEffort)
      ) {
        delete next.defaultEffort;
      }
    }
    mirror(next, 'synced', found.synced);
    return next;
  });

  const listed = new Set(models.map((entry) => entry.id));
  const known = new Set(input.previous?.knownIds ?? []);
  // The first sync of a connection learns the list; nothing on it is new.
  const firstSync = input.previous?.knownIds === undefined;
  const waiting = new Set(
    (input.previous?.newModels ?? []).map((entry) => entry.id),
  );
  const added: string[] = [];
  const newModels: ProviderModelEntry[] = [];
  for (const entry of upstream.values()) {
    if (listed.has(entry.id)) continue;
    const appeared = !firstSync && !known.has(entry.id);
    if (!appeared && !waiting.has(entry.id)) continue;
    const enriched = enrichNewCatalogEntry(entry);
    if (input.autoAdd && appeared && models.length < MAX_PROVIDER_MODELS) {
      models.push(enriched);
      added.push(enriched.id);
    } else {
      newModels.push(enriched);
    }
  }
  return {
    models,
    added,
    newModels,
    missing,
    knownIds: [...upstream.keys()].slice(0, MAX_KNOWN_IDS),
  };
}

// ─── Reading a saved connection's list ────────────────────────

/** How a saved third-party connection reaches its endpoint, as it runs. */
export interface StoredConnectionAccess {
  baseUrl: string;
  credential: string;
  authMode: ProviderAuthMode;
  explicitAuthMode: boolean;
  customHeaders?: string;
}

/**
 * The endpoint, key and header a saved third-party connection's runner
 * uses: an explicit header style, else the one the runtime infers (a key
 * stored as an API key, or a bare token behind a custom endpoint, goes as
 * x-api-key; `Bearer …` as Authorization). Null when it cannot be reached.
 */
export function storedConnectionAccess(
  provider: UnifiedProvider,
): StoredConnectionAccess | null {
  if (provider.type !== 'third_party' || isCodexGatewayProvider(provider)) {
    return null;
  }
  const credential = provider.anthropicAuthToken || provider.anthropicApiKey;
  if (!provider.anthropicBaseUrl || !credential) return null;
  const apiKeyOnly = !provider.anthropicAuthToken && !!provider.anthropicApiKey;
  // A key stored as an API key reaches Claude Code as ANTHROPIC_API_KEY,
  // which has no other header, whatever style was saved for a token.
  const explicit = apiKeyOnly ? 'x-api-key' : provider.anthropicAuthMode;
  return {
    baseUrl: provider.anthropicBaseUrl,
    credential,
    authMode:
      explicit ?? (/^Bearer\s/i.test(credential) ? 'bearer' : 'x-api-key'),
    explicitAuthMode: !!explicit,
    customHeaders: provider.customEnv.ANTHROPIC_CUSTOM_HEADERS,
  };
}

/** Where a saved connection's models are listed (see modelsUrlFor). */
function storedModelsUrl(provider: UnifiedProvider): string {
  const named = getModelPreset(provider.presetId);
  const matches = findPresetsByBaseUrl(provider.anthropicBaseUrl);
  return modelsUrlFor(
    provider.anthropicBaseUrl,
    named ?? (matches.length === 1 ? matches[0] : null),
  );
}

// ─── Syncing one connection ───────────────────────────────────

interface SyncOptions {
  now?: number;
}

/** Runners of a connection retire after their turn when its tool search flips. */
let toolSearchChangeListener: ((providerId: string) => void) | null = null;

export function setCatalogToolSearchChangeListener(
  listener: ((providerId: string) => void) | null,
): void {
  toolSearchChangeListener = listener;
}

function backoffMs(failures: number): number {
  return Math.min(
    CATALOG_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1),
    CATALOG_BACKOFF_MAX_MS,
  );
}

function unsupportedBackoffMs(failures: number): number {
  return Math.min(
    CATALOG_UNSUPPORTED_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1),
    CATALOG_UNSUPPORTED_BACKOFF_MAX_MS,
  );
}

/**
 * Whether a failed `/v1/models` read indicates a gateway that does not expose
 * a usable model list (404/405/501, invalid URL, or a 2xx non-list body)
 * rather than a transient network, auth or upstream outage.
 */
function isUnsupportedCatalogEndpoint(result: {
  code: ProviderErrorCode;
  status: number | null;
}): boolean {
  return (
    result.code === 'ENDPOINT_NOT_FOUND' ||
    result.status === 404 ||
    result.status === 405 ||
    result.status === 501 ||
    (result.code === 'UNKNOWN' &&
      result.status !== null &&
      result.status >= 200 &&
      result.status < 300)
  );
}

/** Keep the outcome and tell runners when the gateway's default flipped. */
function commit(
  provider: UnifiedProvider,
  build: Parameters<typeof recordProviderCatalog>[2],
): UnifiedProvider | null {
  let before = providerToolSearchEnabled(provider);
  const stored = recordProviderCatalog(provider.id, provider, (current) => {
    before = providerToolSearchEnabled(current);
    return build(current);
  });
  if (stored && providerToolSearchEnabled(stored) !== before) {
    toolSearchChangeListener?.(provider.id);
  }
  return stored;
}

/**
 * Record a model list read for a saved connection elsewhere (the model
 * discovery route): a magpie list marks the connection, any successful read
 * records `checkedAt` and lifts an earlier unsupported/error backoff when the
 * endpoint returned models. The list itself is not merged here.
 */
export function noteConnectionModelList(
  provider: UnifiedProvider,
  gateway: ProviderGateway | null,
  now = Date.now(),
  hasModels = true,
): void {
  if (!storedConnectionAccess(provider)) return;
  commit(provider, (current) => {
    const newlyMarked = gateway === 'magpie' && current.gateway !== 'magpie';
    const clearBackoff =
      hasModels &&
      (!!current.catalog?.unsupported ||
        !!current.catalog?.error ||
        !!current.catalog?.retryAt ||
        !!current.catalog?.failures);
    if (!newlyMarked && !clearBackoff && current.catalog?.checkedAt) {
      return null;
    }
    const nextCatalog: ProviderCatalogState = {
      ...(current.catalog ?? {}),
      checkedAt: new Date(now).toISOString(),
    };
    if (clearBackoff) {
      delete nextCatalog.unsupported;
      delete nextCatalog.failures;
      delete nextCatalog.retryAt;
      delete nextCatalog.error;
    }
    return {
      ...(newlyMarked ? { gateway } : {}),
      catalog: nextCatalog,
    };
  });
}

/**
 * Why a sync of this connection would read nothing upstream right now:
 * it was synced moments ago (`recent`), or it is a non-magpie endpoint whose
 * `/v1/models` previously looked unsupported and is still in backoff
 * (`unsupported`). Null when it reads the list.
 */
export function catalogSyncSkip(
  provider: UnifiedProvider,
  now = Date.now(),
): 'recent' | 'unsupported' | null {
  const catalog = provider.catalog ?? {};
  if (
    catalog.syncedAt &&
    now - Date.parse(catalog.syncedAt) < CATALOG_SYNC_RECENT_MS
  ) {
    return 'recent';
  }
  if (
    provider.gateway !== 'magpie' &&
    catalog.unsupported &&
    !catalog.syncedAt &&
    catalog.retryAt &&
    Date.parse(catalog.retryAt) > now
  ) {
    return 'unsupported';
  }
  return null;
}

/**
 * Check a saved third-party connection for a gateway and sync its model list
 * now: the schedule decides when (catalogSyncDue), an opened detail asks
 * itself. Never throws: a failure is recorded with a backoff for the
 * schedule.
 */
export async function syncProviderCatalog(
  providerId: string,
  options: SyncOptions = {},
): Promise<CatalogSyncResult> {
  const provider = getProviderById(providerId);
  const access = provider ? storedConnectionAccess(provider) : null;
  if (!provider || !access) {
    return {
      ok: false,
      code: 'UNKNOWN',
      message: '这个连接没有可同步的模型列表',
    };
  }
  const now = options.now ?? Date.now();
  const at = new Date(now).toISOString();
  const catalog = provider.catalog ?? {};
  const skipped = catalogSyncSkip(provider, now);
  if (skipped === 'unsupported') {
    return {
      ok: true,
      gateway: null,
      added: [],
      newModels: [],
      missing: [],
      skipped,
    };
  }
  if (skipped === 'recent') {
    return {
      ok: true,
      gateway: provider.gateway ?? null,
      added: [],
      newModels: (catalog.newModels ?? []).map((entry) => entry.id),
      missing: (provider.models ?? [])
        .filter((entry) => entry.upstreamMissingSince)
        .map((entry) => entry.id),
      skipped: 'recent',
    };
  }
  const url = storedModelsUrl(provider);
  const result = url
    ? await discoverEndpointModels({
        url,
        credential: access.credential,
        authMode: access.authMode,
        explicitAuthMode: access.explicitAuthMode,
        customHeaders: access.customHeaders,
      })
    : ({
        ok: false,
        code: 'ENDPOINT_NOT_FOUND',
        status: null,
        message: '地址无效',
      } as const);

  if (!result.ok) {
    const unsupported =
      provider.gateway !== 'magpie' && isUnsupportedCatalogEndpoint(result);
    let failures = 1;
    commit(provider, (current) => {
      const state = current.catalog ?? {};
      failures = (state.failures ?? 0) + 1;
      const delay = unsupported
        ? unsupportedBackoffMs(failures)
        : backoffMs(failures);
      const nextCatalog: ProviderCatalogState = {
        ...state,
        failures,
        retryAt: new Date(now + delay).toISOString(),
        error: { code: result.code, message: result.message, at },
      };
      if (unsupported) nextCatalog.unsupported = true;
      else delete nextCatalog.unsupported;
      return { catalog: nextCatalog };
    });
    const logMeta = {
      providerId,
      code: result.code,
      status: result.status,
      failures,
      unsupported,
    };
    if (unsupported || failures > 1) {
      logger.debug(logMeta, 'Model catalog sync failed');
    } else {
      logger.warn(logMeta, 'Model catalog sync failed');
    }
    return { ok: false, code: result.code, message: result.message };
  }

  /** A successful read, on the connection's catalog state as stored now. */
  const settle = (current: UnifiedProvider): ProviderCatalogState => {
    const settled: ProviderCatalogState = {
      ...(current.catalog ?? {}),
      checkedAt: at,
    };
    delete settled.failures;
    delete settled.retryAt;
    delete settled.error;
    delete settled.unsupported;
    return settled;
  };
  const gateway = result.gateway ?? provider.gateway ?? null;
  // A non-magpie relay returning an empty array typically stubs `/v1/models`;
  // back off gently rather than marking every configured model missing.
  if (gateway !== 'magpie' && result.models.length === 0) {
    commit(provider, (current) => {
      const state = current.catalog ?? {};
      const failures = (state.failures ?? 0) + 1;
      return {
        catalog: {
          ...settle(current),
          unsupported: true,
          failures,
          retryAt: new Date(now + unsupportedBackoffMs(failures)).toISOString(),
        },
      };
    });
    logger.debug(
      { providerId },
      'Model catalog endpoint returned empty list; backing off',
    );
    return {
      ok: true,
      gateway: null,
      added: [],
      newModels: [],
      missing: [],
      skipped: 'unsupported',
    };
  }

  // Merged into the list as stored when the result is written: a model the
  // admin removed while the list was read stays removed, and auto-add is
  // what the admin set last.
  let merge: CatalogMerge | null = null;
  const stored = commit(provider, (current) => {
    const state = current.catalog ?? {};
    merge = mergeCatalogModels({
      // A connection saved before lists existed offers its own model.
      models: effectiveProviderModels(current),
      discovered: result.models,
      previous: state,
      autoAdd: state.autoAdd === true,
      now: at,
    });
    const nextCatalog: ProviderCatalogState = {
      ...settle(current),
      syncedAt: at,
      knownIds: merge.knownIds,
    };
    if (merge.newModels.length > 0) nextCatalog.newModels = merge.newModels;
    else delete nextCatalog.newModels;
    return {
      ...(gateway ? { gateway } : {}),
      models: merge.models,
      catalog: nextCatalog,
    };
  });
  if (!stored || !merge) {
    return {
      ok: false,
      code: 'UNKNOWN',
      message: '连接在同步期间改了地址或密钥，本次结果没有保存',
    };
  }
  const merged: CatalogMerge = merge;
  logger.info(
    {
      providerId,
      gateway,
      added: merged.added.length,
      newModels: merged.newModels.length,
      missing: merged.missing.length,
    },
    'Model catalog synced',
  );
  return {
    ok: true,
    gateway,
    added: merged.added,
    newModels: merged.newModels.map((entry) => entry.id),
    missing: merged.missing,
  };
}

// ─── The schedule ─────────────────────────────────────────────

/** Whether the schedule should read this connection's list now. */
export function catalogSyncDue(
  provider: UnifiedProvider,
  now: number,
): boolean {
  if (
    !storedConnectionAccess(provider) ||
    !providerHasCredentials(provider) ||
    !storedModelsUrl(provider)
  ) {
    return false;
  }
  const catalog = provider.catalog ?? {};
  if (catalog.retryAt && Date.parse(catalog.retryAt) > now) return false;
  return (
    !catalog.syncedAt ||
    now - Date.parse(catalog.syncedAt) >= CATALOG_SYNC_INTERVAL_MS
  );
}

/** One pass over every connection that is due, one at a time. */
export async function runCatalogSyncPass(
  options: SyncOptions = {},
): Promise<void> {
  const now = options.now ?? Date.now();
  for (const provider of getProviders()) {
    if (!catalogSyncDue(provider, now)) continue;
    try {
      await syncProviderCatalog(provider.id, options);
    } catch (err) {
      logger.warn({ err, providerId: provider.id }, 'Model catalog sync threw');
    }
  }
}

let startTimer: ReturnType<typeof setTimeout> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let passRunning = false;

async function scheduledPass(): Promise<void> {
  if (passRunning) return;
  passRunning = true;
  try {
    await runCatalogSyncPass();
  } finally {
    passRunning = false;
  }
}

/** Start the schedule (startWebServer); idempotent, never keeps the process up. */
export function initModelCatalogSync(): void {
  if (startTimer || tickTimer) return;
  startTimer = setTimeout(() => {
    startTimer = null;
    void scheduledPass();
    tickTimer = setInterval(() => void scheduledPass(), CATALOG_SYNC_TICK_MS);
    tickTimer.unref?.();
  }, CATALOG_SYNC_STARTUP_DELAY_MS);
  startTimer.unref?.();
}

export function stopModelCatalogSync(): void {
  if (startTimer) clearTimeout(startTimer);
  if (tickTimer) clearInterval(tickTimer);
  startTimer = null;
  tickTimer = null;
}
