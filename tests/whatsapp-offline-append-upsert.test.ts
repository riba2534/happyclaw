import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WAMessageStubType } from 'baileys';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const harness = vi.hoisted(() => {
  type Listener = (value: any) => unknown;
  function createSocket() {
    const listeners = new Map<string, Listener[]>();
    return {
      listeners,
      ev: {
        on: vi.fn((event: string, listener: Listener) => {
          const entries = listeners.get(event) ?? [];
          entries.push(listener);
          listeners.set(event, entries);
        }),
      },
      ws: { on: vi.fn(), isConnecting: false },
      user: { id: '19990001111:7@s.whatsapp.net', name: 'Test bot' },
      sendMessage: vi.fn(async () => undefined),
      sendPresenceUpdate: vi.fn(async () => undefined),
      groupMetadata: vi.fn(async () => ({ subject: 'Test group' })),
      end: vi.fn(),
      logout: vi.fn(async () => undefined),
      updateMediaMessage: vi.fn(),
      async emit(event: string, value: unknown) {
        await Promise.all(
          (listeners.get(event) ?? []).map((listener) => listener(value)),
        );
      },
    };
  }
  return { sockets: [] as ReturnType<typeof createSocket>[], createSocket };
});

vi.mock('baileys', async (importOriginal) => {
  const original = (await importOriginal()) as Record<string, unknown>;
  return {
    ...original,
    makeWASocket: vi.fn(() => {
      const socket = harness.createSocket();
      harness.sockets.push(socket);
      return socket;
    }),
    useMultiFileAuthState: vi.fn(async () => ({
      state: { creds: {}, keys: {} },
      saveCreds: vi.fn(async () => undefined),
    })),
    fetchLatestBaileysVersion: vi.fn(async () => ({
      version: [2, 3000, 1],
      isLatest: true,
    })),
  };
});

const db = vi.hoisted(() => ({
  storeChatMetadata: vi.fn(),
  storeMessageDirect: vi.fn(),
  updateChatName: vi.fn(),
  getRegisteredGroup: vi.fn(),
  getDefaultChannelAccount: vi.fn(),
  getLegacyChannelAccount: vi.fn(),
  getChannelAccount: vi.fn(),
  getUserById: vi.fn(),
  isDatabaseInitialized: vi.fn(() => false),
}));
vi.mock('../src/db.js', () => db);

vi.mock('../src/web.js', () => ({ broadcastNewMessage: vi.fn() }));
vi.mock('../src/logger.js', () => {
  const noop = () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  });
  return { logger: { ...noop(), child: vi.fn(noop) } };
});
vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn(async () => 'data:image/png;base64,test') },
}));
vi.mock('proxy-agent', () => ({
  ProxyAgent: class {
    destroy() {}
  },
}));

const { createWhatsAppConnection } = await import('../src/whatsapp.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsapp-offline-append-'));

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const PEER = '15559876543@s.whatsapp.net';

function textMsg(
  id: string,
  text: string,
  opts: {
    fromMe?: boolean;
    remoteJid?: string;
    tsMs?: number;
    rawTimestamp?: unknown;
  } = {},
) {
  const messageTimestamp =
    'rawTimestamp' in opts
      ? opts.rawTimestamp
      : Math.floor((opts.tsMs ?? Date.now()) / 1000);
  return {
    key: {
      remoteJid: opts.remoteJid ?? PEER,
      id,
      fromMe: opts.fromMe ?? false,
    },
    message: { conversation: text },
    pushName: 'Ada',
    messageTimestamp,
  };
}

function storedContents(): string[] {
  return db.storeMessageDirect.mock.calls.map((c) => String(c[4]));
}

describe('WhatsApp offline-queued append upserts', () => {
  const activeConnections: Array<ReturnType<typeof createWhatsAppConnection>> =
    [];

  async function connect(ignoreMessagesBefore?: number) {
    const connection = createWhatsAppConnection({
      accountId: 'bot-append',
      authDir: path.join(root, `auth-${harness.sockets.length}`),
    });
    activeConnections.push(connection);
    await connection.connect({
      onNewChat: vi.fn(),
      isChatAuthorized: () => true,
      ...(ignoreMessagesBefore !== undefined ? { ignoreMessagesBefore } : {}),
    });
    return { connection, socket: harness.sockets.at(-1)! };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    harness.sockets.length = 0;
  });

  afterEach(async () => {
    while (activeConnections.length > 0) {
      await activeConnections.pop()!.disconnect();
    }
  });

  test('a recent append from a paired chat is stored once', async () => {
    const { socket } = await connect(Date.now() - 60_000);

    await socket.emit('messages.upsert', {
      type: 'append',
      messages: [textMsg('GAP-1', 'are you there? (sent during reconnect)')],
    });
    // Re-emit the same offline stanza (Baileys can flush twice at the boundary).
    await socket.emit('messages.upsert', {
      type: 'append',
      messages: [textMsg('GAP-1', 'are you there? (sent during reconnect)')],
    });

    expect(storedContents()).toEqual([
      'are you there? (sent during reconnect)',
    ]);
  });

  test('an append older than ignoreMessagesBefore is dropped while a newer one is admitted', async () => {
    const startedAt = Date.now() - 60_000;
    const { socket } = await connect(startedAt);

    await socket.emit('messages.upsert', {
      type: 'append',
      messages: [
        textMsg('GAP-2', 'please deploy the fix', {
          tsMs: startedAt + 30_000,
        }),
        textMsg('HIST-OLD', 'old history before startup', {
          tsMs: startedAt - 3_600_000,
        }),
      ],
    });

    expect(storedContents()).toEqual(['please deploy the fix']);
  });

  test('an append older than 30 minutes is dropped by isStale even without ignoreMessagesBefore', async () => {
    const { socket } = await connect();

    await socket.emit('messages.upsert', {
      type: 'append',
      messages: [
        textMsg('STALE-1', 'too old offline message', {
          tsMs: Date.now() - 31 * 60_000,
        }),
        textMsg('FRESH-1', 'recent offline message', {
          tsMs: Date.now() - 60_000,
        }),
      ],
    });

    expect(storedContents()).toEqual(['recent offline message']);
  });

  test('an append with missing or invalid timestamp fails closed under ignoreMessagesBefore', async () => {
    const startedAt = Date.now() - 60_000;
    const { socket } = await connect(startedAt);

    await socket.emit('messages.upsert', {
      type: 'append',
      messages: [
        textMsg('NO-TS-UNDEF', 'missing timestamp', {
          rawTimestamp: undefined,
        }),
        textMsg('NO-TS-NULL', 'null timestamp', { rawTimestamp: null }),
        textMsg('NO-TS-NAN', 'NaN timestamp', { rawTimestamp: Number.NaN }),
        textMsg('NO-TS-INF', 'Infinity timestamp', {
          rawTimestamp: Number.POSITIVE_INFINITY,
        }),
        textMsg('NO-TS-ZERO', 'zero timestamp', { rawTimestamp: 0 }),
        textMsg('VALID-TS', 'valid offline message', {
          tsMs: startedAt + 30_000,
        }),
      ],
    });

    expect(storedContents()).toEqual(['valid offline message']);
  });

  test('fromMe, status@broadcast, and @newsletter are dropped without evicting msgCache LRU', async () => {
    const { socket } = await connect(Date.now() - 60_000);
    const first = textMsg('LIVE-LRU-1', 'peer offline message');

    await socket.emit('messages.upsert', {
      type: 'append',
      messages: [first],
    });
    expect(storedContents()).toEqual(['peer offline message']);

    // Flood more than MSG_DEDUP_MAX (1000) ignored messages; none should enter
    // msgCache or evict LIVE-LRU-1.
    const ignoredBurst = [];
    for (let i = 0; i < 400; i++) {
      ignoredBurst.push(
        textMsg(`ECHO-${i}`, 'my own reply echo', { fromMe: true }),
        textMsg(`STATUS-${i}`, 'status update', {
          remoteJid: 'status@broadcast',
        }),
        textMsg(`NEWS-${i}`, 'newsletter post', {
          remoteJid: '120363000000@newsletter',
        }),
      );
    }
    await socket.emit('messages.upsert', {
      type: 'append',
      messages: ignoredBurst,
    });

    // Re-emitting LIVE-LRU-1 must still be deduped.
    await socket.emit('messages.upsert', {
      type: 'append',
      messages: [first],
    });

    expect(storedContents()).toEqual(['peer offline message']);
  });

  test('the same id delivered as notify then append is not double-stored', async () => {
    const { socket } = await connect(Date.now() - 60_000);
    const inbound = textMsg('LIVE-1', 'hello (live)');

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [inbound],
    });
    await socket.emit('messages.upsert', {
      type: 'append',
      messages: [inbound],
    });

    expect(storedContents()).toEqual(['hello (live)']);
  });

  test('CIPHERTEXT stub in append does not poison dedup for decrypted follow-up', async () => {
    const { socket } = await connect(Date.now() - 60_000);
    const id = 'OFFLINE-CIPHER-1';

    await socket.emit('messages.upsert', {
      type: 'append',
      messages: [
        {
          key: { remoteJid: PEER, id, fromMe: false },
          message: undefined,
          messageStubType: WAMessageStubType.CIPHERTEXT,
          messageStubParameters: ['Bad MAC'],
          messageTimestamp: Math.floor(Date.now() / 1000),
          pushName: 'Ada',
        },
      ],
    });
    expect(db.storeMessageDirect).not.toHaveBeenCalled();

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [textMsg(id, 'decrypted after offline stub')],
    });

    expect(storedContents()).toEqual(['decrypted after offline stub']);
  });
});
