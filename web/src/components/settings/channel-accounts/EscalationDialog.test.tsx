// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ saveEscalation: vi.fn() }));

vi.mock('../../../stores/channel-accounts', () => ({
  useChannelAccountsStore: (
    selector: (state: {
      saveEscalation: typeof mocks.saveEscalation;
    }) => unknown,
  ) => selector({ saveEscalation: mocks.saveEscalation }),
}));
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

const { EscalationDialog, generateEscalationSecret, parseChatIdInput } =
  await import('./EscalationDialog');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const account = {
  id: 'feishu-a',
  owner_user_id: 'user-a',
  provider: 'feishu' as const,
  name: 'Feishu A',
  enabled: true,
  is_default: true,
  status: 'connected' as const,
  default_workspace_jid: null,
  last_error: null,
  connected_at: null,
  created_at: '2026-11-06T00:00:00.000Z',
  updated_at: '2026-11-06T00:00:00.000Z',
  has_credentials: true,
  options: {
    escalation: {
      enabled: true,
      chatIds: ['oc_a', 'oc_b'],
      endpoint: 'https://example.com/hook',
      secretConfigured: true,
    },
  },
};

describe('escalation helpers', () => {
  test('chat ids may be separated by lines, commas and spaces', () => {
    expect(parseChatIdInput('oc_a\n oc_b ,oc_c，oc_d\n\n')).toEqual([
      'oc_a',
      'oc_b',
      'oc_c',
      'oc_d',
    ]);
    expect(parseChatIdInput('   ')).toEqual([]);
  });

  test('a generated secret is long, hex and different each time', () => {
    const first = generateEscalationSecret();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(generateEscalationSecret()).not.toBe(first);
  });
});

describe('EscalationDialog', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    mocks.saveEscalation.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = '';
  });

  function render(onClose = vi.fn()) {
    act(() => {
      root.render(<EscalationDialog account={account} onClose={onClose} />);
    });
    return onClose;
  }

  function buttonByText(text: string) {
    return Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(text),
    ) as HTMLButtonElement;
  }

  test('shows the stored settings and never the secret', () => {
    render();
    const chats = document.getElementById(
      'escalation-chats',
    ) as HTMLTextAreaElement;
    expect(chats.value).toBe('oc_a\noc_b');
    expect(
      (document.getElementById('escalation-endpoint') as HTMLInputElement)
        .value,
    ).toBe('https://example.com/hook');
    expect(
      (document.getElementById('escalation-secret') as HTMLInputElement).value,
    ).toBe('');
    expect(document.body.textContent).toContain('已设置');
  });

  test('saving without a new secret leaves the secret out of the request', async () => {
    mocks.saveEscalation.mockResolvedValue(account.options.escalation);
    const onClose = render();
    await act(async () => {
      buttonByText('保存').click();
    });
    expect(mocks.saveEscalation).toHaveBeenCalledTimes(1);
    const [id, input] = mocks.saveEscalation.mock.calls[0];
    expect(id).toBe('feishu-a');
    expect(input).toMatchObject({
      enabled: true,
      chatIds: ['oc_a', 'oc_b'],
      endpoint: 'https://example.com/hook',
    });
    expect(input).not.toHaveProperty('secret');
    expect(onClose).toHaveBeenCalled();
  });

  test('a rejected save keeps the dialog open with the reason', async () => {
    mocks.saveEscalation.mockRejectedValue(
      new Error('Webhook 地址必须使用 https'),
    );
    const onClose = render();
    await act(async () => {
      buttonByText('保存').click();
    });
    expect(document.body.textContent).toContain('Webhook 地址必须使用 https');
    expect(onClose).not.toHaveBeenCalled();
  });
});
