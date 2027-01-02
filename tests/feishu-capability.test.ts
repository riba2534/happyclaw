import type { Client } from '@larksuiteoapi/node-sdk';
import { describe, expect, it, vi } from 'vitest';

import {
  definitiveFeishuPreAcceptanceFailure,
  DefinitiveFeishuCapabilityError,
  executeFeishuCapability,
  normalizeFeishuCardForSend,
  withFeishuPreAcceptanceRetry,
} from '../src/feishu-capability.js';
import type { ChannelTurnContext } from '../src/types.js';

function context(overrides?: Partial<ChannelTurnContext>): ChannelTurnContext {
  return {
    schemaVersion: 1,
    provider: 'feishu',
    channelAccountId: 'account-a',
    sourceJid:
      'feishu:oc_chat#account:account-a#thread:omt_thread#root:om_root',
    bot: { appId: 'cli_a', openId: 'ou_bot', name: 'Bot A' },
    chat: { id: 'oc_chat', type: 'group', isTopicStyle: true },
    message: {
      id: 'om_incoming',
      rootId: 'om_root',
      threadId: 'omt_thread',
    },
    sender: {
      openId: 'ou_sender',
      userId: 'u_sender',
      unionId: 'on_sender',
      name: 'Sender',
    },
    ...overrides,
  };
}

function mockClient() {
  const client = {
    im: {
      v1: {
        chat: { get: vi.fn() },
        chatMembers: { get: vi.fn() },
        message: {
          get: vi.fn(),
          list: vi.fn(),
          reply: vi.fn(),
          update: vi.fn(),
          patch: vi.fn(),
          delete: vi.fn(),
        },
        messageReaction: { create: vi.fn(), delete: vi.fn() },
      },
    },
    contact: { v3: { user: { get: vi.fn() } } },
    request: vi.fn(),
  };
  return client as unknown as Client & typeof client;
}

function ownCard(overrides: Record<string, unknown> = {}) {
  return {
    message_id: 'om_card',
    chat_id: 'oc_chat',
    root_id: 'om_root',
    thread_id: 'omt_thread',
    msg_type: 'interactive',
    sender: { id: 'ou_bot', sender_type: 'app' },
    body: { content: '{"schema":"2.0","body":{"elements":[]}}' },
    ...overrides,
  };
}

describe('Feishu pre-acceptance delivery recovery', () => {
  it('retries a TLS pre-connect reset and returns the later acknowledgement', async () => {
    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(
        Object.assign(
          new Error(
            'Client network socket disconnected before secure TLS connection was established',
          ),
          { code: 'ECONNRESET' },
        ),
      )
      .mockResolvedValueOnce('om_recovered');
    const sleep = vi.fn(async () => undefined);

    await expect(
      withFeishuPreAcceptanceRetry(operation, {
        retryDelaysMs: [2_000],
        sleep,
      }),
    ).resolves.toBe('om_recovered');
    expect(operation).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2_000);
  });

  it('does not retry an ambiguous reset after the request may have been sent', async () => {
    const error = Object.assign(new Error('socket hang up'), {
      code: 'ECONNRESET',
    });
    const operation = vi.fn(async () => {
      throw error;
    });
    const sleep = vi.fn(async () => undefined);

    expect(definitiveFeishuPreAcceptanceFailure(error)).toBeNull();
    await expect(
      withFeishuPreAcceptanceRetry(operation, { sleep }),
    ).rejects.toBe(error);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not retry an authoritative provider rejection', async () => {
    const error = new DefinitiveFeishuCapabilityError(
      'send_card failed (code=230028, msg=content audit rejected)',
    );
    const operation = vi.fn(async () => {
      throw error;
    });
    const sleep = vi.fn(async () => undefined);

    await expect(
      withFeishuPreAcceptanceRetry(operation, { sleep }),
    ).rejects.toBe(error);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('Feishu Capability Broker executor', () => {
  it('returns display text for interactive history without callback data or raw JSON', async () => {
    const client = mockClient();
    client.im.v1.message.list.mockResolvedValue({
      code: 0,
      data: {
        items: [
          ownCard({
            body: {
              content: JSON.stringify({
                schema: '2.0',
                header: { title: { tag: 'plain_text', content: 'Analysis' } },
                body: {
                  elements: [
                    { tag: 'markdown', content: '**Ready**' },
                    {
                      tag: 'button',
                      text: { tag: 'plain_text', content: 'Confirm' },
                      value: { nonce: 'private-nonce', token: 'private-token' },
                      behaviors: [
                        {
                          type: 'callback',
                          value: { authorization: 'private-authorization' },
                        },
                      ],
                      url: 'https://example.test/confirm?nonce=private-url',
                    },
                  ],
                },
              }),
            },
          }),
          ownCard({
            message_id: 'om_broken',
            body: { content: '{"nonce":"private-broken"' },
          }),
          ownCard({
            message_id: 'om_string',
            body: { content: '"private-string"' },
          }),
        ],
      },
    });

    const result = await executeFeishuCapability(client, context(), {
      operation: 'get_history',
    });
    const serialized = JSON.stringify(result);
    expect(serialized).toContain('Analysis');
    expect(serialized).toContain('Ready');
    expect(serialized).toContain('Confirm');
    expect(serialized).not.toContain('private-');
    expect(serialized).not.toContain('behaviors');
    expect(serialized).not.toContain('schema');
  });

  it('reads only the current thread and returns sanitized message fields', async () => {
    const client = mockClient();
    client.im.v1.message.list.mockResolvedValue({
      code: 0,
      data: {
        has_more: false,
        items: [
          {
            message_id: 'om_1',
            chat_id: 'oc_chat',
            thread_id: 'omt_thread',
            msg_type: 'text',
            create_time: '123',
            sender: {
              id: 'ou_sender',
              id_type: 'open_id',
              sender_type: 'user',
              sender_name: 'Sender',
              tenant_key: 'tenant-a',
              access_token: 'must-not-leak',
            },
            body: { content: '{"text":"hello"}' },
            authorization: 'must-not-leak',
          },
        ],
      },
    });

    const result = await executeFeishuCapability(client, context(), {
      operation: 'get_history',
      params: { pageSize: 20 },
    });

    expect(client.im.v1.message.list).toHaveBeenCalledWith({
      params: expect.objectContaining({
        container_id_type: 'thread',
        container_id: 'omt_thread',
        page_size: 20,
        with_sender_name: true,
      }),
    });
    expect(JSON.stringify(result)).toContain('hello');
    expect(JSON.stringify(result)).not.toContain('must-not-leak');
  });

  it('falls back to root-scoped filtering when no thread id is available', async () => {
    const client = mockClient();
    client.im.v1.message.list.mockResolvedValue({
      code: 0,
      data: {
        items: [
          { message_id: 'om_root', chat_id: 'oc_chat', body: { content: 'r' } },
          {
            message_id: 'om_child',
            root_id: 'om_root',
            chat_id: 'oc_chat',
            body: { content: 'c' },
          },
          {
            message_id: 'om_other',
            chat_id: 'oc_chat',
            body: { content: 'x' },
          },
        ],
      },
    });

    const result = await executeFeishuCapability(
      client,
      context({ message: { id: 'om_incoming', rootId: 'om_root' } }),
      { operation: 'get_history' },
    );

    expect(result.data).toMatchObject({ scope: 'root' });
    expect(JSON.stringify(result)).toContain('om_child');
    expect(JSON.stringify(result)).not.toContain('om_other');
  });

  it('sends a card as a threaded reply to the trusted current root', async () => {
    const client = mockClient();
    client.im.v1.message.reply.mockResolvedValue({
      code: 0,
      data: {
        message_id: 'om_card',
        root_id: 'om_root',
        thread_id: 'omt_thread',
      },
    });
    const card = { schema: '2.0', body: { elements: [] } };

    const result = await executeFeishuCapability(client, context(), {
      operation: 'send_card',
      params: { card },
    });

    expect(client.im.v1.message.reply).toHaveBeenCalledWith({
      path: { message_id: 'om_root' },
      data: {
        msg_type: 'interactive',
        content: JSON.stringify(card),
        reply_in_thread: true,
        // Idempotent Feishu uuid (≤50 chars) so an ambiguous send can be
        // replayed without a second visible reply.
        uuid: expect.stringMatching(/^hc[a-f0-9]{40}$/),
      },
    });
    expect(result.data).toMatchObject({ messageId: 'om_card' });
  });

  it('leaves a send without a message ID uncertain', async () => {
    const client = mockClient();
    client.im.v1.message.reply.mockResolvedValue({ code: 0, data: {} });
    const promise = executeFeishuCapability(client, context(), {
      operation: 'send_card',
      params: { card: { schema: '2.0', body: { elements: [] } } },
    });
    await expect(promise).rejects.toThrow('no message acknowledgement');
    await expect(promise).rejects.not.toBeInstanceOf(
      DefinitiveFeishuCapabilityError,
    );
    expect(client.im.v1.message.reply).toHaveBeenCalledTimes(1);
  });

  it('rejects an explicit reply target from another topic in the same chat', async () => {
    const client = mockClient();
    client.im.v1.message.get.mockResolvedValue({
      code: 0,
      data: {
        items: [ownCard({ root_id: 'om_other', thread_id: 'omt_other' })],
      },
    });
    await expect(
      executeFeishuCapability(client, context(), {
        operation: 'send_card',
        params: { replyToMessageId: 'om_card', card: { schema: '2.0' } },
      }),
    ).rejects.toThrow('current Feishu thread');
    expect(client.im.v1.message.reply).not.toHaveBeenCalled();
  });

  it('accepts an explicit reply to the trusted root when its thread ID is absent', async () => {
    const client = mockClient();
    client.im.v1.message.get.mockResolvedValue({
      code: 0,
      data: {
        items: [
          ownCard({
            message_id: 'om_root',
            root_id: undefined,
            thread_id: undefined,
          }),
        ],
      },
    });
    client.im.v1.message.reply.mockResolvedValue({
      code: 0,
      data: { message_id: 'om_reply' },
    });
    await executeFeishuCapability(client, context(), {
      operation: 'send_card',
      params: { replyToMessageId: 'om_root', card: { schema: '2.0' } },
    });
    expect(client.im.v1.message.reply).toHaveBeenCalledTimes(1);
  });

  it('normalizes lossless legacy components embedded in a Schema 2.0 card', async () => {
    const client = mockClient();
    client.im.v1.message.reply.mockResolvedValue({
      code: 0,
      data: { message_id: 'om_normalized' },
    });
    const card = {
      schema: '2.0',
      header: {
        theme: { color_style: 'green' },
        title: { tag: 'plain_text', content: 'Report ready' },
      },
      body: {
        elements: [
          { tag: 'hr' },
          {
            tag: 'action',
            actions: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: 'Open report' },
                url: 'https://example.com/report',
              },
            ],
          },
          {
            tag: 'note',
            elements: [
              { tag: 'plain_text', content: 'Generated by HappyClaw' },
            ],
          },
        ],
      },
    };

    await executeFeishuCapability(client, context(), {
      operation: 'send_card',
      params: { card },
    });

    const request = client.im.v1.message.reply.mock.calls[0]?.[0];
    const sent = JSON.parse(request.data.content);
    expect(sent.header).toMatchObject({ template: 'green' });
    expect(sent.header).not.toHaveProperty('theme');
    expect(sent.body.elements).toEqual([
      { tag: 'hr' },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: 'Open report' },
        url: 'https://example.com/report',
      },
      {
        tag: 'markdown',
        content: 'Generated by HappyClaw',
        text_size: 'notation',
      },
    ]);
  });

  it('preserves legacy card components when conversion would lose content', () => {
    const unsafeCard = {
      schema: '2.0',
      header: {
        theme: { color_style: 'green', custom: 'keep-me' },
      },
      body: {
        elements: [
          {
            tag: 'action',
            layout: 'bisected',
            actions: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: 'Keep layout' },
              },
            ],
          },
          {
            tag: 'note',
            elements: [
              {
                tag: 'img',
                img_key: 'img_keep_me',
                alt: { tag: 'plain_text', content: 'Keep image' },
              },
            ],
          },
        ],
      },
    };

    expect(normalizeFeishuCardForSend(unsafeCard)).toEqual(unsafeCard);
  });

  it('queries only the sender bound to the current turn', async () => {
    const client = mockClient();
    client.contact.v3.user.get.mockResolvedValue({
      code: 0,
      data: { user: { open_id: 'ou_sender', name: 'Sender' } },
    });

    await executeFeishuCapability(client, context(), {
      operation: 'get_user',
      params: { userId: 'ou_attacker', userIdType: 'open_id' },
    });

    expect(client.contact.v3.user.get).toHaveBeenCalledWith({
      path: { user_id: 'ou_sender' },
      params: { user_id_type: 'open_id' },
    });
  });

  it('falls back to trusted turn identity when Contact permission is unavailable', async () => {
    const client = mockClient();
    client.contact.v3.user.get.mockRejectedValue({
      response: { data: { code: 99991672 } },
    });

    const result = await executeFeishuCapability(client, context(), {
      operation: 'get_user',
      params: { userId: 'ou_attacker' },
    });

    expect(result.data).toMatchObject({
      openId: 'ou_sender',
      userId: 'u_sender',
      unionId: 'on_sender',
      name: 'Sender',
      source: 'turn_context',
      enrichmentStatus: 'unavailable',
      enrichmentErrorCode: 99991672,
    });
  });

  it('patches a normalized card in place and returns only its message ID', async () => {
    const client = mockClient();
    client.im.v1.message.get.mockResolvedValue({
      code: 0,
      data: { items: [ownCard()] },
    });
    client.im.v1.message.patch.mockResolvedValue({ code: 0, data: {} });
    const card = {
      schema: '2.0',
      header: { theme: { color_style: 'green' } },
      body: {
        elements: [
          {
            tag: 'action',
            actions: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: 'Completed' },
                value: { nonce: 'private-card-nonce' },
              },
            ],
          },
        ],
      },
    };
    const result = await executeFeishuCapability(client, context(), {
      operation: 'edit_message',
      params: { messageId: 'om_card', card },
    });
    expect(client.im.v1.message.patch).toHaveBeenCalledWith({
      path: { message_id: 'om_card' },
      data: { content: JSON.stringify(normalizeFeishuCardForSend(card)) },
    });
    expect(result).toEqual({
      operation: 'edit_message',
      data: { messageId: 'om_card' },
    });
    expect(client.im.v1.message.reply).not.toHaveBeenCalled();
    expect(client.im.v1.message.update).not.toHaveBeenCalled();
  });

  it.each([
    ['another chat', { chat_id: 'oc_other' }, 'current Feishu chat'],
    [
      'another bot',
      { sender: { id: 'ou_other_bot', sender_type: 'app' } },
      'current bound Feishu Bot',
    ],
    [
      'a user',
      { sender: { id: 'ou_sender', sender_type: 'user' } },
      'current bound Feishu Bot',
    ],
    ['another thread', { thread_id: 'omt_other' }, 'current Feishu thread'],
    ['another root', { root_id: 'om_other' }, 'current Feishu thread'],
    [
      'an unverified thread',
      { thread_id: undefined, root_id: undefined },
      'current Feishu thread',
    ],
    ['a text message', { msg_type: 'text' }, 'interactive Feishu message'],
  ])('rejects a card edit targeting %s', async (_name, fields, error) => {
    const client = mockClient();
    client.im.v1.message.get.mockResolvedValue({
      code: 0,
      data: { items: [ownCard(fields as Record<string, unknown>)] },
    });
    await expect(
      executeFeishuCapability(client, context(), {
        operation: 'edit_message',
        params: {
          messageId: 'om_card',
          card: { schema: '2.0', body: { elements: [] } },
        },
      }),
    ).rejects.toThrow(error as string);
    expect(client.im.v1.message.patch).not.toHaveBeenCalled();
  });

  it.each(['group', 'p2p'] as const)(
    'supports card edits in an unthreaded %s conversation',
    async (type) => {
      const client = mockClient();
      client.im.v1.message.get.mockResolvedValue({
        code: 0,
        data: {
          items: [ownCard({ root_id: 'om_quoted', thread_id: undefined })],
        },
      });
      client.im.v1.message.patch.mockResolvedValue({ code: 0 });
      await executeFeishuCapability(
        client,
        context({
          chat: { id: 'oc_chat', type },
          message: { id: 'om_incoming' },
        }),
        {
          operation: 'edit_message',
          params: { messageId: 'om_card', card: { schema: '2.0' } },
        },
      );
      expect(client.im.v1.message.patch).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects editing a threaded card from an unthreaded turn', async () => {
    const client = mockClient();
    client.im.v1.message.get.mockResolvedValue({
      code: 0,
      data: { items: [ownCard()] },
    });
    await expect(
      executeFeishuCapability(
        client,
        context({
          chat: { id: 'oc_chat', type: 'group' },
          message: { id: 'om_incoming' },
        }),
        {
          operation: 'edit_message',
          params: { messageId: 'om_card', card: { schema: '2.0' } },
        },
      ),
    ).rejects.toThrow('current Feishu thread');
    expect(client.im.v1.message.patch).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { card: null },
    { card: [] },
    { card: {} },
    { text: 42 },
    { text: 'hello', card: { schema: '2.0' } },
    {
      card: {
        body: { elements: [{ tag: 'markdown', content: '大'.repeat(11_000) }] },
      },
    },
  ])(
    'rejects invalid edit input before any provider call (%j)',
    async (params) => {
      const client = mockClient();
      await expect(
        executeFeishuCapability(client, context(), {
          operation: 'edit_message',
          params: { messageId: 'om_card', ...params },
        }),
      ).rejects.toBeInstanceOf(DefinitiveFeishuCapabilityError);
      expect(client.im.v1.message.get).not.toHaveBeenCalled();
      expect(client.im.v1.message.patch).not.toHaveBeenCalled();
      expect(client.im.v1.message.update).not.toHaveBeenCalled();
    },
  );

  it('distinguishes card patch rejection from an uncertain acknowledgement', async () => {
    const client = mockClient();
    client.im.v1.message.get.mockResolvedValue({
      code: 0,
      data: { items: [ownCard()] },
    });
    const request = {
      operation: 'edit_message' as const,
      params: { messageId: 'om_card', card: { schema: '2.0' } },
    };
    client.im.v1.message.patch.mockResolvedValueOnce({
      code: 230099,
      msg: 'invalid card',
    });
    await expect(
      executeFeishuCapability(client, context(), request),
    ).rejects.toBeInstanceOf(DefinitiveFeishuCapabilityError);

    client.im.v1.message.patch.mockResolvedValueOnce({});
    const missingAck = executeFeishuCapability(client, context(), request);
    await expect(missingAck).rejects.toThrow('no provider acknowledgement');
    await expect(missingAck).rejects.not.toBeInstanceOf(
      DefinitiveFeishuCapabilityError,
    );

    const timeout = new Error('socket timed out');
    client.im.v1.message.patch.mockRejectedValueOnce(timeout);
    await expect(
      executeFeishuCapability(client, context(), request),
    ).rejects.toBe(timeout);
    expect(client.im.v1.message.patch).toHaveBeenCalledTimes(3);
  });

  it('verifies message ownership before edit and recall', async () => {
    const client = mockClient();
    client.im.v1.message.get.mockResolvedValue({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_bot',
            chat_id: 'oc_chat',
            sender: {
              id: 'ou_bot',
              id_type: 'open_id',
              sender_type: 'app',
            },
          },
        ],
      },
    });
    client.im.v1.message.update.mockResolvedValue({
      code: 0,
      data: { message_id: 'om_bot' },
    });
    client.im.v1.message.delete.mockResolvedValue({ code: 0, data: {} });

    await executeFeishuCapability(client, context(), {
      operation: 'edit_message',
      params: { messageId: 'om_bot', text: 'updated' },
    });
    await executeFeishuCapability(client, context(), {
      operation: 'recall_message',
      params: { messageId: 'om_bot' },
    });

    expect(client.im.v1.message.get).toHaveBeenCalledTimes(2);
    expect(client.im.v1.message.update).toHaveBeenCalledWith({
      path: { message_id: 'om_bot' },
      data: { msg_type: 'text', content: '{"text":"updated"}' },
    });
    expect(client.im.v1.message.delete).toHaveBeenCalledWith({
      path: { message_id: 'om_bot' },
    });
  });

  it('rejects mutation of a message from another chat', async () => {
    const client = mockClient();
    client.im.v1.message.get.mockResolvedValue({
      code: 0,
      data: { items: [{ message_id: 'om_other', chat_id: 'oc_other' }] },
    });

    await expect(
      executeFeishuCapability(client, context(), {
        operation: 'recall_message',
        params: { messageId: 'om_other' },
      }),
    ).rejects.toThrow('does not belong');
    expect(client.im.v1.message.delete).not.toHaveBeenCalled();
  });

  it('rejects edit or recall of a user or another Bot message in the same chat', async () => {
    const client = mockClient();
    client.im.v1.message.get
      .mockResolvedValueOnce({
        code: 0,
        data: {
          items: [
            {
              message_id: 'om_user',
              chat_id: 'oc_chat',
              sender: { id: 'ou_sender', sender_type: 'user' },
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: {
          items: [
            {
              message_id: 'om_other_bot',
              chat_id: 'oc_chat',
              sender: { id: 'ou_other_bot', sender_type: 'app' },
            },
          ],
        },
      });

    await expect(
      executeFeishuCapability(client, context(), {
        operation: 'edit_message',
        params: { messageId: 'om_user', text: 'tamper' },
      }),
    ).rejects.toThrow('current bound Feishu Bot');
    await expect(
      executeFeishuCapability(client, context(), {
        operation: 'recall_message',
        params: { messageId: 'om_other_bot' },
      }),
    ).rejects.toThrow('current bound Feishu Bot');
    expect(client.im.v1.message.update).not.toHaveBeenCalled();
    expect(client.im.v1.message.delete).not.toHaveBeenCalled();
  });

  it('allowlists generic APIs and strips credentials from responses', async () => {
    const client = mockClient();
    client.request.mockResolvedValue({
      code: 0,
      data: { document_id: 'doc_1', tenant_access_token: 'secret' },
      headers: { authorization: 'Bearer secret' },
    });

    const result = await executeFeishuCapability(client, context(), {
      operation: 'api_request',
      params: {
        method: 'GET',
        path: '/open-apis/docx/v1/documents/doc_1/raw_content',
      },
    });

    expect(client.request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        url: '/open-apis/docx/v1/documents/doc_1/raw_content',
      }),
    );
    expect(JSON.stringify(result)).toContain('doc_1');
    expect(JSON.stringify(result)).not.toContain('secret');

    await expect(
      executeFeishuCapability(client, context(), {
        operation: 'api_request',
        params: {
          method: 'POST',
          path: '/open-apis/auth/v3/tenant_access_token/internal',
        },
      }),
    ).rejects.toThrow('not broker-allowlisted');
  });
});
