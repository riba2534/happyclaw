/**
 * send_image puts the picture in the Web conversation and, when the input came
 * from an IM chat, in that chat too. What the tool reports must match what
 * happened: with no IM route the Web copy is the delivery, and a failed IM
 * copy must not read as "nothing arrived", or the model sends it again and
 * each try stores another picture.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { resolveInputChannelReplySource } from '../src/channel-reply-source.js';
import {
  MEDIA_ROUTE_UNAVAILABLE_ERROR,
  QUIET_RUN_MEDIA_HELD_ERROR,
  resolveHostIpcLogicalChatJid,
} from '../src/host-ipc-output-router.js';
import { resolveScopedIpcRoots } from '../src/ipc-watcher-manager.js';
import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

const FOLDER = 'pictures';
const WORKSPACE = 'web:pictures';
const SESSION = 'session-1';
const SESSION_CHAT = `${WORKSPACE}#agent:${SESSION}`;
const IM_CHAT = 'feishu:oc_pictures';
const PICTURE = Buffer.from('picture').toString('base64');

const ipcBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-image-'));
const sessionIpc = path.join(ipcBaseDir, FOLDER, 'agents', SESSION);

const sendTaskImageWithRetry = vi.fn(async () => true);
const storeMessageDirect = vi.fn((id: string, ..._rest: unknown[]) => id);
const broadcastNewMessage = vi.fn();
const broadcastToWebClients = vi.fn();
const recordDeliveredUtterance = vi.fn();
const recordProjectedUtterance = vi.fn();
/** How the input's turn was bound, and the source of its stored message. */
let turnSource: 'im' | 'web' | undefined;
let heldRoute: { routeJid: string; open: boolean } | undefined;
let messageSource: string | null = null;
let imRoute: string | null = null;
let outboxRef: object | null = null;

const globals: Record<string, any> = {
  Buffer,
  crypto,
  fs,
  fsp: fs.promises,
  path,
  process,
  ipcBaseDir,
  shuttingDown: false,
  ASSISTANT_NAME: 'HappyClaw',
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  registeredGroups: {
    [WORKSPACE]: { name: 'Pictures', folder: FOLDER, created_by: 'owner' },
  },
  getUserById: () => ({ id: 'owner', role: 'member' }),
  getAgent: () => ({ chat_jid: WORKSPACE, kind: 'conversation' }),
  getIpcDeliveryTargetGroup: () => globals.registeredGroups[WORKSPACE],
  canSendCrossGroupMessage: () => true,
  canDeliverTurnUtterance: () => true,
  resolveScopedIpcRoots,
  resolveHostIpcLogicalChatJid,
  resolveIpcOutputWorkspaceJid: () => WORKSPACE,
  resolveImRoute: () => imRoute,
  channelTurnScope: () => 'scope',
  channelOutboxRefForInput: vi.fn(() => outboxRef),
  resolveInputChannelReplySource,
  getAgentBuilderInputMessage: () => ({ source_jid: messageSource }),
  MEDIA_ROUTE_UNAVAILABLE_ERROR,
  QUIET_RUN_MEDIA_HELD_ERROR,
  activeTurnOutputs: {
    recordDeliveredUtterance,
    recordProjectedUtterance,
    sourceOf: () => turnSource,
    heldImRouteOf: () => heldRoute,
  },
  sendTaskImageWithRetry,
  ensureChatExists: vi.fn(),
  storeMessageDirect,
  broadcastNewMessage,
  broadcastToWebClients,
};
const harness = createRuntimeSourceHarness(globals);
harness.install('SAFE_REQUEST_ID_RE');
harness.install('writeIpcMessageResult');
harness.install('cleanupStaleIpcMessageResults');
harness.install('recordTurnUtterance');
harness.install('storeAgentAttachmentMessage');
harness.install('inputCameFromIm');
harness.install('resolveMediaTarget');
harness.install('processGroupIpc', 'startIpcWatcher');

/** Run one send_image request through the host and return the tool's result. */
async function sendImage(): Promise<{ success: boolean; error?: string }> {
  const messages = path.join(sessionIpc, 'messages');
  fs.mkdirSync(messages, { recursive: true });
  fs.writeFileSync(
    path.join(messages, '1.json'),
    JSON.stringify({
      type: 'image',
      chatJid: imRoute ?? WORKSPACE,
      imageBase64: PICTURE,
      mimeType: 'image/png',
      fileName: 'chart.png',
      requestId: 'req-1',
      inputTurnId: 'turn-1',
    }),
  );
  await globals.processGroupIpc(FOLDER, {
    all: false,
    namespaces: [{ agentId: SESSION }],
  });
  return JSON.parse(
    fs.readFileSync(
      path.join(
        sessionIpc,
        'message-results',
        'send_message_result_req-1.json',
      ),
      'utf8',
    ),
  );
}

beforeEach(() => {
  fs.rmSync(path.join(ipcBaseDir, FOLDER), { recursive: true, force: true });
  vi.clearAllMocks();
  sendTaskImageWithRetry.mockResolvedValue(true);
  storeMessageDirect.mockImplementation((id) => id);
  imRoute = null;
  outboxRef = null;
  turnSource = 'web';
  heldRoute = undefined;
  messageSource = null;
});

afterAll(() => {
  fs.rmSync(ipcBaseDir, { recursive: true, force: true });
});

const storedPicture = [{ type: 'image', data: PICTURE, mimeType: 'image/png' }];

describe('send_image', () => {
  test('without an IM route the Web copy is the delivery', async () => {
    expect(await sendImage()).toEqual({ success: true });

    expect(sendTaskImageWithRetry).not.toHaveBeenCalled();
    expect(storeMessageDirect).toHaveBeenCalledTimes(1);
    const [, chatJid, , , content, , , options] = storeMessageDirect.mock
      .calls[0] as any[];
    expect(chatJid).toBe(SESSION_CHAT);
    expect(content).toBe('[图片: chart.png]');
    expect(JSON.parse(options.attachments)).toEqual(storedPicture);
    expect(options.meta.turnId).toBe('turn-1');
    const [broadcastJid, message] = broadcastNewMessage.mock.calls[0];
    expect(broadcastJid).toBe(SESSION_CHAT);
    expect(JSON.parse(message.attachments)).toEqual(storedPicture);
    // Counted as the turn's output, so a later error does not replay it.
    expect(recordDeliveredUtterance).toHaveBeenCalledWith({
      scopeKey: 'scope',
      inputTurnId: 'turn-1',
    });
    // No "not sent to IM" notice.
    expect(broadcastToWebClients.mock.calls).toEqual([
      [SESSION_CHAT, '[图片: chart.png]'],
    ]);
  });

  test('without an IM route a failed Web write is a failure', async () => {
    storeMessageDirect.mockImplementation(() => {
      throw new Error('database is locked');
    });
    expect((await sendImage()).success).toBe(false);
    expect(recordDeliveredUtterance).not.toHaveBeenCalled();
  });

  test('an IM chat gets the picture, and so does the Web conversation', async () => {
    imRoute = IM_CHAT;
    expect(await sendImage()).toEqual({ success: true });
    expect(sendTaskImageWithRetry).toHaveBeenCalledTimes(1);
    expect(storeMessageDirect).toHaveBeenCalledTimes(1);
    expect(recordDeliveredUtterance).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['failed', null, /shown in the Web conversation.*IM chat failed/],
    ['uncertain', {}, /shown in the Web conversation.*IM chat is uncertain/],
  ])(
    'an IM copy that %s is reported apart from the Web copy',
    async (_outcome, ref, message) => {
      imRoute = IM_CHAT;
      outboxRef = ref;
      sendTaskImageWithRetry.mockResolvedValue(false);
      const result = await sendImage();
      expect(result.success).toBe(false);
      expect(result.error).toMatch(message);
      expect(result.error).toContain('Do not send it again');
      expect(storeMessageDirect).toHaveBeenCalledTimes(1);
      // The turn has said something (in the Web), so an automation run does
      // not end as a quiet one; its chat has acknowledged nothing.
      expect(recordProjectedUtterance).toHaveBeenCalledExactlyOnceWith({
        scopeKey: 'scope',
        inputTurnId: 'turn-1',
      });
      expect(recordDeliveredUtterance).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['its bound turn', () => (turnSource = 'im')],
    ['its stored message', () => (messageSource = IM_CHAT)],
  ])(
    'an IM input without a route (recalled) fails closed, told by %s',
    async (_by, arrange) => {
      arrange();
      expect(await sendImage()).toEqual({
        success: false,
        error: MEDIA_ROUTE_UNAVAILABLE_ERROR,
      });
      expect(storeMessageDirect).not.toHaveBeenCalled();
      expect(broadcastToWebClients).not.toHaveBeenCalled();
      expect(recordDeliveredUtterance).not.toHaveBeenCalled();
    },
  );

  test('a quiet run sends nothing until it escalates, then to the chat it held back', async () => {
    messageSource = IM_CHAT;
    heldRoute = { routeJid: IM_CHAT, open: false };
    expect(await sendImage()).toEqual({
      success: false,
      error: QUIET_RUN_MEDIA_HELD_ERROR,
    });
    expect(sendTaskImageWithRetry).not.toHaveBeenCalled();
    expect(storeMessageDirect).not.toHaveBeenCalled();

    fs.rmSync(path.join(sessionIpc, 'message-results'), { recursive: true });
    heldRoute = { routeJid: IM_CHAT, open: true };
    // No channel Turn stands behind a held route: an Outbox reference would
    // find no scope and refuse the send.
    outboxRef = { scopeToken: 'missing:turn-1' };
    expect(await sendImage()).toEqual({ success: true });
    expect(sendTaskImageWithRetry).toHaveBeenCalledExactlyOnceWith(
      IM_CHAT,
      expect.any(Buffer),
      'image/png',
      undefined,
      'chart.png',
      undefined,
    );
    expect(recordDeliveredUtterance).toHaveBeenCalledTimes(1);
  });

  test('a picture already in the IM chat is delivered even if the Web write fails', async () => {
    imRoute = IM_CHAT;
    storeMessageDirect.mockImplementation(() => {
      throw new Error('database is locked');
    });
    expect(await sendImage()).toEqual({ success: true });
    expect(recordDeliveredUtterance).toHaveBeenCalledTimes(1);
  });
});
