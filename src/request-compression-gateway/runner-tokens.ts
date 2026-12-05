// ─── 请求体压缩网关 — Runner 级临时凭据与地址解析 ──────────────────────
//
// 与 codex-gateway 同样的安全模型：每次 Runner（容器、宿主机进程、sdkQuery）
// 启动时签发一枚进程内随机短命 token（hccmp_...），只绑定到该连接的上游地址
// 与真实上游鉴权头，Runner 退出即吊销；真实上游密钥不进入 Runner 环境。

import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

import {
  requestCompressionActive,
  type RequestCompressionSetting,
} from '../model-providers.js';
import type { ProviderAuthMode } from '../runtime-config.js';
import { isCodexGatewayBaseUrl } from '../codex-gateway/resolve-gateway-url.js';

export const REQUEST_COMPRESSION_GATEWAY_ROUTE = '/gateway/compress';

export type RequestCompressionExecutionMode = 'host' | 'container';
export type RequestCompressionRunnerKind = 'container' | 'host' | 'sdk-query';

export interface RequestCompressionRunnerOwner {
  kind: RequestCompressionRunnerKind;
  groupFolder?: string | null;
  agentId?: string | null;
  providerId?: string | null;
}

export interface UpstreamAuthHeader {
  name: 'x-api-key' | 'authorization';
  value: string;
}

export interface RequestCompressionGrant {
  readonly id: string;
  readonly providerId: string | null;
  readonly upstreamBaseUrl: string;
  readonly upstreamAuth: UpstreamAuthHeader | null;
  /** SHA-256 hex of upstreamAuth (or 'anon'), used to isolate dcz dictionaries. */
  readonly authDigest: string;
  readonly owner: Readonly<RequestCompressionRunnerOwner>;
  readonly createdAt: number;
}

const TOKEN_PREFIX = 'hccmp_';
const TOKEN_PATTERN = /^hccmp_[A-Za-z0-9_-]{43}$/;

/** Keyed by SHA-256 hex of the token: the map never holds a usable credential. */
const grants = new Map<
  string,
  { digest: Buffer; grant: RequestCompressionGrant }
>();

function tokenDigest(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

function digestUpstreamAuth(auth: UpstreamAuthHeader | null): string {
  if (!auth) return 'anon';
  return createHash('sha256')
    .update(`${auth.name}\0${auth.value}`, 'utf8')
    .digest('hex');
}

/**
 * Computes the exact upstream authentication header a third-party connection
 * uses, matching `buildClaudeEnvLines` in `src/runtime-config.ts`.
 */
export function resolveUpstreamAuthHeader(config: {
  anthropicBaseUrl: string;
  anthropicAuthToken: string;
  anthropicApiKey?: string;
  anthropicAuthMode?: ProviderAuthMode;
}): UpstreamAuthHeader | null {
  const rawAuthToken = config.anthropicAuthToken?.trim();
  if (rawAuthToken) {
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(rawAuthToken);
    const token = bearerMatch ? bearerMatch[1] : rawAuthToken;
    const sendAsApiKey = config.anthropicAuthMode
      ? config.anthropicAuthMode === 'x-api-key'
      : !!config.anthropicBaseUrl && !bearerMatch;
    return sendAsApiKey
      ? { name: 'x-api-key', value: token }
      : { name: 'authorization', value: `Bearer ${token}` };
  }
  const rawApiKey = config.anthropicApiKey?.trim();
  if (rawApiKey) {
    return { name: 'x-api-key', value: rawApiKey };
  }
  return null;
}

export function resolveRequestCompressionGatewayBaseUrl(
  mode: RequestCompressionExecutionMode,
): string {
  const port = process.env.WEB_PORT || '3000';
  const host = mode === 'container' ? 'host.docker.internal' : '127.0.0.1';
  return `http://${host}:${port}${REQUEST_COMPRESSION_GATEWAY_ROUTE}`;
}

export function issueRequestCompressionToken(params: {
  providerId: string | null;
  upstreamBaseUrl: string;
  upstreamAuth: UpstreamAuthHeader | null;
  owner: RequestCompressionRunnerOwner;
}): { token: string; grant: RequestCompressionGrant } {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const digest = tokenDigest(token);
  const grant: RequestCompressionGrant = {
    id: randomUUID(),
    providerId: params.providerId,
    upstreamBaseUrl: params.upstreamBaseUrl,
    upstreamAuth: params.upstreamAuth,
    authDigest: digestUpstreamAuth(params.upstreamAuth),
    owner: { ...params.owner },
    createdAt: Date.now(),
  };
  grants.set(digest.toString('hex'), { digest, grant });
  return { token, grant };
}

export function resolveRequestCompressionToken(
  token: string,
): RequestCompressionGrant | null {
  if (!TOKEN_PATTERN.test(token)) return null;
  const digest = tokenDigest(token);
  const entry = grants.get(digest.toString('hex'));
  if (!entry || !timingSafeEqual(entry.digest, digest)) return null;
  return entry.grant;
}

export function revokeRequestCompressionToken(token: string): void {
  if (!TOKEN_PATTERN.test(token)) return;
  grants.delete(tokenDigest(token).toString('hex'));
}

export function clearAllRequestCompressionTokensForTests(): void {
  grants.clear();
}

export class RequestCompressionRunnerLease {
  private readonly issued: string[] = [];
  private revoked = false;

  constructor(private readonly owner: RequestCompressionRunnerOwner) {}

  issue(params: {
    providerId?: string | null;
    upstreamBaseUrl: string;
    upstreamAuth: UpstreamAuthHeader | null;
  }): string {
    if (this.revoked) {
      throw new Error(
        'Cannot issue a request compression gateway token after the lease was revoked',
      );
    }
    const { token } = issueRequestCompressionToken({
      ...params,
      providerId: params.providerId ?? this.owner.providerId ?? null,
      owner: this.owner,
    });
    this.issued.push(token);
    return token;
  }

  get active(): boolean {
    return this.issued.length > 0 && !this.revoked;
  }

  revoke(): void {
    this.revoked = true;
    for (const token of this.issued.splice(0)) {
      revokeRequestCompressionToken(token);
    }
  }
}

export interface CompressionLaunchConfigShape {
  anthropicBaseUrl: string;
  anthropicAuthToken: string;
  anthropicApiKey: string;
  anthropicAuthMode?: ProviderAuthMode;
  requestCompression?: RequestCompressionSetting;
}

/**
 * Rewrites a third-party launch config to route through HappyClaw's local
 * request-body compression gateway when `requestCompression === 'auto'` and
 * the target URL is eligible. Returns the input unchanged otherwise.
 */
export function resolveRequestCompressionLaunchConfig<
  T extends CompressionLaunchConfigShape,
>(
  config: T,
  mode: RequestCompressionExecutionMode,
  lease: RequestCompressionRunnerLease | null | undefined,
  providerId: string | null = null,
): { config: T; active: boolean } {
  if (!lease) return { config, active: false };
  if (isCodexGatewayBaseUrl(config.anthropicBaseUrl)) {
    return { config, active: false };
  }
  if (
    !requestCompressionActive(
      config.requestCompression,
      config.anthropicBaseUrl,
    )
  ) {
    return { config, active: false };
  }
  const upstreamAuth = resolveUpstreamAuthHeader(config);
  const gatewayToken = lease.issue({
    providerId,
    upstreamBaseUrl: config.anthropicBaseUrl.trim(),
    upstreamAuth,
  });
  return {
    config: {
      ...config,
      anthropicBaseUrl: resolveRequestCompressionGatewayBaseUrl(mode),
      anthropicAuthToken: gatewayToken,
      anthropicAuthMode: 'x-api-key',
      anthropicApiKey: '',
    },
    active: true,
  };
}
