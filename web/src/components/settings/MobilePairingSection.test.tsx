// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const copyToClipboard = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../api/client', () => ({ api }));
vi.mock('../../utils/clipboard', () => ({ copyToClipboard }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { MobilePairingSection } = await import('./MobilePairingSection');
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const button = (text: string) =>
  [...document.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === text,
  )!;
const input = (id: string) => document.querySelector<HTMLInputElement>(id)!;

async function type(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const ISSUED = {
  code: 'abc',
  pair_url: 'happyclaw://pair?server=https%3A%2F%2Fclaw.example.com&code=abc',
  qr_data_url: 'data:image/png;base64,AAAA',
  // Another clock than this device's: the countdown must not use it.
  expires_at: '2020-01-01T00:00:00.000Z',
  ttl_seconds: 120,
};

describe('MobilePairingSection', () => {
  test('asks for the password before it shows a code that runs out', async () => {
    vi.useFakeTimers();
    api.get.mockResolvedValue({ enabled: false });
    api.post.mockResolvedValue(ISSUED);
    await act(async () => root.render(<MobilePairingSection />));
    await act(async () => button('生成二维码').click());
    expect(api.post).not.toHaveBeenCalled();
    expect(input('#pairing-code')).toBeNull();

    await type(input('#pairing-password'), 'secret-password');
    await act(async () => button('生成').click());
    expect(api.post).toHaveBeenCalledWith('/api/auth/pair-codes', {
      password: 'secret-password',
      base_path: '/',
    });
    expect(document.querySelector('img')?.src).toBe(ISSUED.qr_data_url);
    expect(container.textContent).toContain('剩余 120 秒');
    await act(async () => button('复制配对链接').click());
    expect(copyToClipboard).toHaveBeenCalledWith(ISSUED.pair_url);

    await act(async () => vi.advanceTimersByTime(121_000));
    expect(container.textContent).toContain('二维码已过期');
    expect(button('复制配对链接').disabled).toBe(true);
  });

  test('with two-factor on it asks for a code as well', async () => {
    api.get.mockResolvedValue({ enabled: true });
    api.post.mockRejectedValue({
      status: 400,
      message: 'Invalid verification code',
      body: { code: 'MFA_INVALID' },
    });
    await act(async () => root.render(<MobilePairingSection />));
    await act(async () => button('生成二维码').click());
    await type(input('#pairing-password'), 'secret-password');
    expect(button('生成').disabled).toBe(true);
    await type(input('#pairing-code'), '123456');
    await act(async () => button('生成').click());
    expect(api.post).toHaveBeenCalledWith('/api/auth/pair-codes', {
      password: 'secret-password',
      code: '123456',
      base_path: '/',
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      '验证码不正确',
    );
    expect(document.querySelector('img')).toBeNull();
  });

  test('a code only the server knew about is asked for', async () => {
    api.get.mockRejectedValue(new Error('offline'));
    api.post.mockRejectedValue({
      status: 400,
      message: 'A verification code is required',
      body: { code: 'MFA_REQUIRED' },
    });
    await act(async () => root.render(<MobilePairingSection />));
    await act(async () => button('生成二维码').click());
    await type(input('#pairing-password'), 'secret-password');
    await act(async () => button('生成').click());
    expect(input('#pairing-code')).not.toBeNull();
  });
});
