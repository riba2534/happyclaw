import { EventEmitter } from 'node:events';
import https from 'node:https';
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('../src/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  DingTalkStreamingCardController,
  setDingTalkStreamingCardHttpsTimeoutMsForTests,
} from '../src/dingtalk-streaming-card.js';

interface RequestDescriptor {
  hostname: string;
  path: string;
  method: string;
}

/**
 * Intercepts https.request and blackholes any call matching `shouldHang`,
 * while returning valid JSON for earlier stages in the card lifecycle.
 * Properly tracks and clears mock timers on `req.destroy()` and normal end.
 */
function installSelectiveBlackholeHttps(
  shouldHang: (req: RequestDescriptor) => boolean,
) {
  const activeTimers = new Set<NodeJS.Timeout>();
  let destroyedCount = 0;

  const spy = vi
    .spyOn(https, 'request')
    .mockImplementation((options: any, cb?: any) => {
      const desc: RequestDescriptor = {
        hostname: String(options?.hostname ?? ''),
        path: String(options?.path ?? ''),
        method: String(options?.method ?? 'GET').toUpperCase(),
      };
      let reqTimer: NodeJS.Timeout | null = null;
      const clearReqTimer = () => {
        if (reqTimer) {
          clearTimeout(reqTimer);
          activeTimers.delete(reqTimer);
          reqTimer = null;
        }
      };

      const req = new EventEmitter() as EventEmitter & {
        write: () => void;
        end: () => void;
        setTimeout: (ms: number, onTimeout?: () => void) => void;
        destroy: () => void;
      };
      req.write = () => undefined;
      req.destroy = () => {
        destroyedCount += 1;
        clearReqTimer();
      };
      req.setTimeout = (ms: number, onTimeout?: () => void) => {
        clearReqTimer();
        if (typeof onTimeout === 'function') {
          reqTimer = setTimeout(() => {
            if (reqTimer) activeTimers.delete(reqTimer);
            reqTimer = null;
            onTimeout();
          }, ms);
          activeTimers.add(reqTimer);
        }
      };
      req.end = () => {
        if (shouldHang(desc)) {
          // Blackhole: never invoke response callback
          return;
        }
        queueMicrotask(() => {
          clearReqTimer();
          const res = new EventEmitter() as EventEmitter & {
            statusCode: number;
            destroy: () => void;
          };
          res.statusCode = 200;
          res.destroy = () => undefined;
          if (typeof cb === 'function') cb(res);
          let payload: Record<string, unknown> = { success: true };
          if (desc.hostname.includes('oapi.dingtalk.com')) {
            payload = {
              errcode: 0,
              access_token: 'tok-ok',
              expires_in: 7200,
            };
          } else if (desc.path.includes('/v1.0/card/instances/deliver')) {
            payload = {
              success: true,
              result: [
                {
                  spaceId: 'cidXXXX',
                  spaceType: 'IM_GROUP',
                  success: true,
                },
              ],
            };
          }
          res.emit('data', Buffer.from(JSON.stringify(payload)));
          res.emit('end');
        });
      };
      return req as any;
    });

  return {
    spy,
    getActiveTimerCount: () => activeTimers.size,
    getDestroyedCount: () => destroyedCount,
  };
}

function errorChain(err: unknown): string {
  const parts: string[] = [];
  let cur: any = err;
  for (let i = 0; i < 4 && cur; i += 1) {
    if (cur.message) parts.push(String(cur.message));
    cur = cur.cause;
  }
  return parts.join(' | ');
}

describe('DingTalk streaming-card HTTPS timeout against blackhole peer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setDingTalkStreamingCardHttpsTimeoutMsForTests(undefined);
  });

  test.each([
    [
      'gettoken',
      'cid-hang-token',
      (r: RequestDescriptor) => r.hostname.includes('oapi.dingtalk.com'),
    ],
    [
      'card-create',
      'cid-hang-create',
      (r: RequestDescriptor) =>
        r.method === 'POST' && r.path === '/v1.0/card/instances',
    ],
    [
      'card-deliver',
      'cid-hang-deliver',
      (r: RequestDescriptor) =>
        r.method === 'POST' && r.path === '/v1.0/card/instances/deliver',
    ],
    [
      'card-streaming',
      'cid-hang-stream',
      (r: RequestDescriptor) =>
        r.method === 'PUT' && r.path === '/v1.0/card/streaming',
    ],
  ])(
    '%s rejects with timeout instead of hanging and cleans up mock timers on destroy',
    async (_stage, clientId, shouldHang) => {
      const mock = installSelectiveBlackholeHttps(shouldHang);
      setDingTalkStreamingCardHttpsTimeoutMsForTests(120);
      const ctrl = new DingTalkStreamingCardController(
        { clientId, clientSecret: 'sec-hang' },
        { type: 'group', openConversationId: 'cidXXXX' },
        { fallbackSend: async () => {} },
      );

      const started = Date.now();
      let caught: unknown;
      try {
        await ctrl.complete('hello');
      } catch (err) {
        caught = err;
      }

      expect(caught, 'must reject on blackhole peer').toBeTruthy();
      expect(errorChain(caught)).toMatch(/timed out/i);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(mock.getDestroyedCount()).toBeGreaterThanOrEqual(1);
      expect(mock.getActiveTimerCount()).toBe(0);
    },
  );
});
