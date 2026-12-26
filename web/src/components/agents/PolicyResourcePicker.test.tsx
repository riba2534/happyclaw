// @vitest-environment happy-dom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';

import type { AgentProfile } from '@/types';
import {
  capabilityFormFromProfile,
  capabilityFormPolicy,
  sameCapabilityForm,
} from './AgentCapabilityForm';
import { PolicyResourcePicker } from './PolicyResourcePicker';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function render(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(node));
}

const options = [
  { id: 'user:github', name: 'github' },
  { id: 'user:phone', name: 'phone' },
];
const optionalBox = (name: string) =>
  container!.querySelector<HTMLElement>(`[aria-label="${name} 设为可选"]`);

test('only selected items can be marked optional, without changing the selection', () => {
  let state: { ids: string[]; optional: string[] } | null = null;
  function Harness() {
    const [ids, setIds] = useState(['user:phone']);
    const [optional, setOptional] = useState<string[]>([]);
    state = { ids, optional };
    return (
      <PolicyResourcePicker
        label="MCP"
        options={options}
        selectedIds={ids}
        onChange={setIds}
        optionalIds={optional}
        onOptionalChange={setOptional}
        emptyText="空"
      />
    );
  }
  render(<Harness />);
  expect(optionalBox('github')).toBeNull();
  act(() => optionalBox('phone')!.click());
  expect(state).toEqual({ ids: ['user:phone'], optional: ['user:phone'] });
  act(() => optionalBox('phone')!.click());
  expect(state).toEqual({ ids: ['user:phone'], optional: [] });
});

test('pickers without optional support show no such control', () => {
  render(
    <PolicyResourcePicker
      label="Skills"
      options={options}
      selectedIds={['user:phone']}
      onChange={() => {}}
      emptyText="空"
    />,
  );
  expect(optionalBox('phone')).toBeNull();
});

test('the form saves the marks of selected servers only, and [] to clear', () => {
  const saved = capabilityFormFromProfile({
    runtime_policy: {
      reasoning: { effort: 'inherit' },
      skills: { mode: 'inherit', ids: [] },
      mcp: {
        mode: 'custom',
        ids: ['github', 'user:phone'],
        optional_ids: ['github', 'user:phone'],
      },
    },
  } as unknown as AgentProfile);
  const mcp = (patch: Partial<typeof saved.mcp>) => ({
    ...saved,
    mcp: { ...saved.mcp, ...patch },
  });
  expect(
    capabilityFormPolicy(mcp({ ids: ['user:phone'] })).mcp.optional_ids,
  ).toEqual(['user:phone']);
  const cleared = mcp({ optionalIds: [] });
  expect(capabilityFormPolicy(cleared).mcp.optional_ids).toEqual([]);
  expect(sameCapabilityForm(saved, cleared)).toBe(false);
  expect(
    sameCapabilityForm(
      saved,
      mcp({ optionalIds: ['user:phone', 'user:github'] }),
    ),
  ).toBe(true);
});
