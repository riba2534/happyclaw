import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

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

/**
 * Baileys upserts CIPHERTEXT/unavailable stubs (no decryptable body, or
 * WAMessageStubType.CIPHERTEXT) and may later re-emit the same key.id with
 * real content via PDO placeholder resend or decrypt retry. Skipping these
 * placeholders before runMessage prevents markSeen from poisoning dedup and
 * permanently dropping the recovered follow-up.
 */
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

const downloadMediaMessage = vi.hoisted(() => vi.fn());

function serveMedia(bytes: string) {
  downloadMediaMessage.mockImplementation(async (_message, type) =>
    type === 'stream'
      ? Readable.from([Buffer.from(bytes)])
      : Buffer.from(bytes),
  );
}

vi.mock('baileys', async (importOriginal) => {
  const original = (await importOriginal()) as Record<string, unknown>;
  return {
    ...original,
    downloadMediaMessage,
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

const mockLogger = vi.hoisted(() => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(() => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  })),
}));

vi.mock('../src/web.js', () => ({ broadcastNewMessage: vi.fn() }));
vi.mock('../src/logger.js', () => ({ logger: mockLogger }));
vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn(async () => 'data:image/png;base64,test') },
}));
vi.mock('proxy-agent', () => ({
  ProxyAgent: class {
    destroy() {}
  },
}));

const { createWhatsAppConnection } = await import('../src/whatsapp.js');

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'whatsapp-ciphertext-placeholder-'),
);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const PEER = '15551234567@s.whatsapp.net';

function ciphertextStub(
  id: string,
  params?: string[],
  message?: Record<string, unknown>,
) {
  return {
    key: { remoteJid: PEER, id, fromMe: false },
    message,
    messageStubType: WAMessageStubType.CIPHERTEXT,
    messageStubParameters: params ?? ['Message absent from node'],
    messageTimestamp: Math.floor(Date.now() / 1000),
    pushName: 'Alice',
  };
}

function missingMessageStub(id: string) {
  return {
    key: { remoteJid: PEER, id, fromMe: false },
    message: undefined,
    messageTimestamp: Math.floor(Date.now() / 1000),
    pushName: 'Alice',
  };
}

function conversationUpsert(id: string, text: string) {
  return {
    key: { remoteJid: PEER, id, fromMe: false },
    message: { conversation: text },
    messageTimestamp: Math.floor(Date.now() / 1000),
    pushName: 'Alice',
  };
}

function storedTexts(): string[] {
  return db.storeMessageDirect.mock.calls.map((call) => String(call[4]));
}

describe('WhatsApp CIPHERTEXT / placeholder-resend dedup', () => {
  const activeConnections: Array<ReturnType<typeof createWhatsAppConnection>> =
    [];

  async function connect(authorized: boolean) {
    const connection = createWhatsAppConnection({
      accountId: authorized ? 'bot-ok' : 'bot-deny',
      authDir: path.join(root, authorized ? 'bot-ok' : 'bot-deny'),
    });
    activeConnections.push(connection);
    await connection.connect({
      onNewChat: vi.fn(),
      isChatAuthorized: () => authorized,
    });
    const socket = harness.sockets.at(-1)!;
    return { connection, socket };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    harness.sockets.length = 0;
    serveMedia('media-bytes');
  });

  afterEach(async () => {
    while (activeConnections.length > 0) {
      await activeConnections.pop()!.disconnect();
    }
  });

  test('CIPHERTEXT stub then same-id PDO resend persists real content', async () => {
    const { socket } = await connect(true);
    const id = 'MSG-PLACEHOLDER-1';

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [ciphertextStub(id)],
    });
    expect(db.storeMessageDirect).not.toHaveBeenCalled();
    expect(mockLogger.debug).toHaveBeenCalledWith(
      expect.objectContaining({
        msgId: id,
        remoteJid: PEER,
        stubType: WAMessageStubType.CIPHERTEXT,
      }),
      expect.any(String),
    );

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [conversationUpsert(id, 'hello after placeholder resend')],
    });

    expect(db.storeMessageDirect).toHaveBeenCalledOnce();
    expect(storedTexts()).toEqual(['hello after placeholder resend']);
  });

  test('CIPHERTEXT decrypt-fail stub then same-id retry persists', async () => {
    const { socket } = await connect(true);
    const id = 'MSG-RETRY-3';

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [ciphertextStub(id, ['Bad MAC'])],
    });
    expect(db.storeMessageDirect).not.toHaveBeenCalled();

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [conversationUpsert(id, 'hello after decrypt retry')],
    });

    expect(db.storeMessageDirect).toHaveBeenCalledOnce();
    expect(storedTexts()).toEqual(['hello after decrypt retry']);
  });

  test('CIPHERTEXT stub carrying a non-empty placeholder object still skips dedup', async () => {
    const { socket } = await connect(true);
    const id = 'MSG-STUB-BODY-6';

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [ciphertextStub(id, ['Bad MAC'], {})],
    });
    expect(db.storeMessageDirect).not.toHaveBeenCalled();

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [conversationUpsert(id, 'recovered after stub body')],
    });

    expect(db.storeMessageDirect).toHaveBeenCalledOnce();
    expect(storedTexts()).toEqual(['recovered after stub body']);
  });

  test('normal notify with real msg.message still runs', async () => {
    const { socket } = await connect(true);

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [conversationUpsert('MSG-LIVE-2', 'plain live message')],
    });

    expect(db.storeMessageDirect).toHaveBeenCalledOnce();
    expect(storedTexts()).toEqual(['plain live message']);
  });

  test('missing-message stub without CIPHERTEXT stubType also skips before dedup', async () => {
    const { socket } = await connect(true);
    const id = 'MSG-UNAVAILABLE-4';

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [missingMessageStub(id)],
    });
    expect(db.storeMessageDirect).not.toHaveBeenCalled();

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [conversationUpsert(id, 'hello after unavailable stub')],
    });

    expect(db.storeMessageDirect).toHaveBeenCalledOnce();
    expect(storedTexts()).toEqual(['hello after unavailable stub']);
  });

  test('batch: stub + same-id real in one notify persists real content', async () => {
    const { socket } = await connect(true);
    const id = 'MSG-BATCH-5';

    await socket.emit('messages.upsert', {
      type: 'notify',
      messages: [
        ciphertextStub(id),
        conversationUpsert(id, 'hello same-batch after stub'),
      ],
    });

    expect(db.storeMessageDirect).toHaveBeenCalledOnce();
    expect(storedTexts()).toEqual(['hello same-batch after stub']);
  });
});
