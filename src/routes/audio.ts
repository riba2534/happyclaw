/**
 * /api/audio — Authenticated OpenAI-compatible ASR transcription proxy.
 *
 * Allows HappyClaw native clients (iOS / iPadOS / macOS / Web) to transcribe
 * short voice dictations through a server-configured ASR endpoint (e.g., local
 * Qwen3-ASR / FunASR / SenseVoice / Whisper / SiliconFlow / Groq) without
 * storing upstream ASR credentials on mobile devices or exposing local ports.
 *
 * Environment configuration:
 * - HAPPYCLAW_ASR_URL: Full OpenAI-compatible transcription URL
 *   (e.g. `http://127.0.0.1:8765/v1/audio/transcriptions`)
 * - HAPPYCLAW_ASR_API_KEY: Optional Bearer token for the upstream ASR service
 * - HAPPYCLAW_ASR_MODEL: Optional default model name (default: `qwen3`)
 * - HAPPYCLAW_ASR_TIMEOUT_MS: Optional upstream timeout in ms (default: 45000)
 */
import { Hono } from 'hono';

import { authMiddleware } from '../middleware/auth.js';
import type { Variables } from '../web-context.js';
import type { AuthUser } from '../types.js';
import { logger } from '../logger.js';

const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MiB
const DEFAULT_ASR_TIMEOUT_MS = 45_000;

export interface AsrRuntimeConfig {
  url: string | null;
  apiKey: string | null;
  model: string;
  timeoutMs: number;
}

export function resolveAsrConfig(
  env: NodeJS.ProcessEnv = process.env,
): AsrRuntimeConfig {
  const rawUrl = (env.HAPPYCLAW_ASR_URL || '').trim();
  let validUrl: string | null = null;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        validUrl = parsed.toString();
      }
    } catch {
      validUrl = null;
    }
  }
  const rawKey = (env.HAPPYCLAW_ASR_API_KEY || '').trim();
  const rawModel = (env.HAPPYCLAW_ASR_MODEL || '').trim() || 'qwen3';
  const parsedTimeout = Number.parseInt(env.HAPPYCLAW_ASR_TIMEOUT_MS || '', 10);
  const timeoutMs =
    Number.isFinite(parsedTimeout) &&
    parsedTimeout >= 5_000 &&
    parsedTimeout <= 180_000
      ? parsedTimeout
      : DEFAULT_ASR_TIMEOUT_MS;

  return {
    url: validUrl,
    apiKey: rawKey || null,
    model: rawModel,
    timeoutMs,
  };
}

const audioRoutes = new Hono<{ Variables: Variables }>();

audioRoutes.use('*', authMiddleware);

audioRoutes.get('/transcribe/status', (c) => {
  const user = c.get('user') as AuthUser;
  if (user.role === 'guest') {
    return c.json({ error: 'Guests cannot use voice transcription' }, 403);
  }
  const cfg = resolveAsrConfig();
  return c.json({
    configured: cfg.url !== null,
    model: cfg.url ? cfg.model : null,
  });
});

audioRoutes.post('/transcribe', async (c) => {
  const user = c.get('user') as AuthUser;
  if (user.role === 'guest') {
    return c.json({ error: 'Guests cannot use voice transcription' }, 403);
  }

  const cfg = resolveAsrConfig();
  if (!cfg.url) {
    return c.json(
      {
        error:
          'Server voice transcription is not configured (set HAPPYCLAW_ASR_URL)',
        code: 'ASR_NOT_CONFIGURED',
      },
      503,
    );
  }

  let incoming: FormData;
  try {
    incoming = await c.req.formData();
  } catch {
    return c.json(
      { error: 'Expected multipart/form-data with audio file' },
      400,
    );
  }

  const file = incoming.get('file');
  if (!file || typeof file === 'string') {
    return c.json({ error: 'Missing audio file field' }, 400);
  }

  const audioBlob = file as File;
  if (audioBlob.size <= 0) {
    return c.json({ error: 'Audio file is empty' }, 400);
  }
  if (audioBlob.size > MAX_AUDIO_BYTES) {
    return c.json({ error: 'Audio file exceeds 25 MB limit' }, 413);
  }

  const requestedModel = String(incoming.get('model') || '').trim();
  const model = requestedModel || cfg.model;
  const language = String(incoming.get('language') || '').trim();
  const prompt = String(incoming.get('prompt') || '').trim();

  const upstreamForm = new FormData();
  const fileBytes = await audioBlob.arrayBuffer();
  const mimeType = audioBlob.type || 'audio/wav';
  const fileName = audioBlob.name || 'dictation.wav';
  upstreamForm.append(
    'file',
    new Blob([fileBytes], { type: mimeType }),
    fileName,
  );
  upstreamForm.append('model', model);
  upstreamForm.append('response_format', 'json');
  if (language) upstreamForm.append('language', language);
  if (prompt) upstreamForm.append('prompt', prompt);

  const headers: Record<string, string> = {};
  if (cfg.apiKey) {
    headers['Authorization'] = `Bearer ${cfg.apiKey}`;
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);

  try {
    const upstreamRes = await fetch(cfg.url, {
      method: 'POST',
      headers,
      body: upstreamForm,
      signal: controller.signal,
    });
    const rawBody = await upstreamRes.text();
    const durationMs = Date.now() - startedAt;

    if (!upstreamRes.ok) {
      logger.warn(
        { status: upstreamRes.status, durationMs, model, userId: user.id },
        'Upstream ASR transcription failed',
      );
      return c.json(
        {
          error: `Upstream ASR error (${upstreamRes.status})`,
          code: 'ASR_UPSTREAM_ERROR',
        },
        upstreamRes.status >= 500 ? 502 : (upstreamRes.status as 400),
      );
    }

    let text = '';
    try {
      const parsed = JSON.parse(rawBody) as { text?: unknown };
      if (typeof parsed.text === 'string') {
        text = parsed.text.trim();
      }
    } catch {
      text = rawBody.trim();
    }

    return c.json({
      text,
      model,
      duration_ms: durationMs,
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    logger.warn(
      { err, isAbort, model, userId: user.id },
      'Upstream ASR transcription request failed',
    );
    return c.json(
      {
        error: isAbort
          ? 'Voice transcription timed out'
          : 'Voice transcription service unavailable',
        code: isAbort ? 'ASR_TIMEOUT' : 'ASR_UNAVAILABLE',
      },
      isAbort ? 504 : 502,
    );
  } finally {
    clearTimeout(timer);
  }
});

export default audioRoutes;
