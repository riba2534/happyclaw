// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { UserPublic } from '../../stores/auth';

const mocks = vi.hoisted(() => ({
  store: {
    users: [] as unknown[],
    totalUsers: 0,
    page: 1,
    pageSize: 20,
    loading: false,
    permissions: [] as string[],
    templates: [] as unknown[],
    fetchPermissionMeta: vi.fn(async () => undefined),
    fetchUsers: vi.fn(async () => undefined),
    updateUser: vi.fn(),
    deleteUser: vi.fn(),
    restoreUser: vi.fn(),
    revokeUserSessions: vi.fn(),
    resetUserTwoFactor: vi.fn(),
    revokeUserPasskeys: vi.fn(async () => undefined),
  },
  confirmDialog: vi.fn(async () => true),
}));
vi.mock('../../stores/users', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/users')>()),
  useUsersStore: (select?: (store: typeof mocks.store) => unknown) =>
    select ? select(mocks.store) : mocks.store,
}));
vi.mock('@/stores/confirm', () => ({ confirmDialog: mocks.confirmDialog }));

const { UserListTab } = await import('./UserListTab');
const { emulatePointer } = await import('../ui/overlay-test-utils');
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const admin = {
  id: 'owner',
  username: 'owner',
  display_name: 'Owner',
  role: 'admin',
  status: 'active',
  permissions: [],
  must_change_password: false,
} as unknown as UserPublic;

const bob = {
  ...admin,
  id: 'bob',
  username: 'bob',
  display_name: 'Bob',
  role: 'member',
  two_factor_enabled: true,
  passkey_count: 2,
} as UserPublic;

let root: Root;
let container: HTMLDivElement;
const setNotice = vi.fn();
const setError = vi.fn();

beforeEach(async () => {
  emulatePointer('desktop');
  mocks.store.users = [bob];
  mocks.store.totalUsers = 1;
  mocks.store.revokeUserPasskeys.mockClear();
  mocks.confirmDialog.mockClear();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () =>
    root.render(
      <UserListTab
        currentUser={admin}
        setNotice={setNotice}
        setError={setError}
      />,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

async function openMenu(label: string) {
  const trigger = container.querySelector<HTMLElement>(
    `button[aria-label="${label}"]`,
  )!;
  await act(async () => {
    trigger.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        pointerType: 'mouse',
        button: 0,
      }),
    );
  });
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('UserListTab login factors', () => {
  test('shows two-factor and passkeys, and revokes the passkeys', async () => {
    expect(container.textContent).toContain('二次验证');
    expect(container.textContent).toContain('通行密钥 2');

    await openMenu('Bob 的操作');
    const item = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((element) => element.textContent === '撤销通行密钥')!;
    expect(item).toBeDefined();
    await act(async () => item.click());
    expect(mocks.confirmDialog).toHaveBeenCalled();
    expect(mocks.store.revokeUserPasskeys).toHaveBeenCalledWith('bob');
    expect(setNotice).toHaveBeenCalledWith('已撤销 bob 的通行密钥');
  });
});

describe('an account change that fails', () => {
  test.each([
    ['禁用', 503, true],
    ['禁用', 408, true],
    ['禁用', 400, false],
    ['删除', 503, true],
    ['删除', 403, false],
  ])('%s answering %i reloads the list: %s', async (label, status, reloads) => {
    const failure = { status, message: '账号已停用，但容器还没停下，可重试' };
    mocks.store.updateUser.mockRejectedValueOnce(failure);
    mocks.store.deleteUser.mockRejectedValueOnce(failure);
    mocks.store.fetchUsers.mockClear();
    setError.mockClear();
    await openMenu('Bob 的操作');
    const item = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((element) => element.textContent === label)!;
    await act(async () => item.click());
    expect(setError).toHaveBeenCalledWith(failure.message);
    expect(mocks.store.fetchUsers).toHaveBeenCalledTimes(reloads ? 1 : 0);
    mocks.store.updateUser.mockReset();
    mocks.store.deleteUser.mockReset();
  });
});

describe('retrying after a runtime did not stop', () => {
  const menuItem = (label: string) =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (element) => element.textContent === label,
    );

  test('a disabled user whose stop failed can be disabled again', async () => {
    mocks.store.updateUser.mockRejectedValueOnce({ status: 503, message: '' });
    mocks.store.fetchUsers.mockImplementationOnce(async () => {
      mocks.store.users = [{ ...bob, status: 'disabled' }];
      return undefined;
    });
    await openMenu('Bob 的操作');
    await act(async () => menuItem('禁用')!.click());

    mocks.store.updateUser.mockReset();
    await openMenu('Bob 的操作');
    expect(menuItem('启用')).toBeDefined();
    await act(async () => menuItem('重试停用')!.click());
    expect(mocks.store.updateUser).toHaveBeenCalledWith(
      'bob',
      expect.objectContaining({ status: 'disabled' }),
    );

    // It worked: nothing left to retry.
    await openMenu('Bob 的操作');
    expect(menuItem('启用')).toBeDefined();
    expect(menuItem('重试停用')).toBeUndefined();
  });

  test.each([
    [503, 1],
    [408, 1],
    [400, 0],
  ])(
    'an edit answering %i reloads the list %i times',
    async (status, times) => {
      await openMenu('Bob 的操作');
      await act(async () => menuItem('编辑')!.click());
      const name = [...document.querySelectorAll('input')].find(
        (input) => input.value === 'Bob',
      )!;
      await type(name, 'Bobby');
      mocks.store.updateUser.mockRejectedValueOnce({ status, message: '' });
      mocks.store.fetchUsers.mockClear();
      await act(async () =>
        document
          .querySelector('form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          ),
      );
      expect(mocks.store.updateUser).toHaveBeenCalledWith('bob', {
        display_name: 'Bobby',
      });
      expect(mocks.store.fetchUsers).toHaveBeenCalledTimes(times);
      mocks.store.updateUser.mockReset();
    },
  );
});

describe('changing your own password from user management', () => {
  test('asks for the current password too', async () => {
    mocks.store.users = [admin, bob];
    await act(async () =>
      root.render(
        <UserListTab
          currentUser={admin}
          setNotice={setNotice}
          setError={setError}
        />,
      ),
    );
    await openMenu('Owner 的操作');
    const item = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((element) => element.textContent === '修改密码')!;
    await act(async () => item.click());
    await type(
      document.querySelector<HTMLInputElement>('input[aria-label="当前密码"]')!,
      'old-password-1',
    );
    await type(
      document.querySelector<HTMLInputElement>('input[aria-label="新密码"]')!,
      'new-password-1',
    );
    const confirm = [...document.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === '确认',
    )!;
    await act(async () => confirm.click());
    expect(mocks.store.updateUser).toHaveBeenCalledWith('owner', {
      password: 'new-password-1',
      current_password: 'old-password-1',
    });
  });
});
