import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useUsersStore } from './users';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test.each([
  ['updateUser', () => useUsersStore.getState().updateUser('bob', {})],
  ['deleteUser', () => useUsersStore.getState().deleteUser('bob')],
])('%s waits for the runtimes of the account to stop', async (_name, call) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new Error()));
          setTimeout(
            () => resolve(new Response('{"success":true}', { status: 200 })),
            45_000,
          );
        }),
    ),
  );
  const done = expect(call()).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(45_000);
  await done;
});
