// @vitest-environment happy-dom

import hljs from 'highlight.js/lib/common';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { HighlightedCodeBlock } from './HighlightedCodeBlock';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const render = (content: string, language?: string) =>
  act(() =>
    root.render(<HighlightedCodeBlock content={content} language={language} />),
  );

describe('HighlightedCodeBlock', () => {
  test('highlights a language highlight.js has', () => {
    render('const a = 1;', 'typescript');
    expect(container.querySelector('.hljs-keyword')?.textContent).toBe('const');
  });

  test.each([undefined, 'protobuf', 'latex'])(
    'shows %s as plain text without guessing the language',
    (language) => {
      const guess = vi.spyOn(hljs, 'highlightAuto');
      render('message Foo { const a = 1; }', language);
      expect(guess).not.toHaveBeenCalled();
      expect(container.querySelector('[class*="hljs"]')).toBeNull();
      expect(container.querySelector('code')?.textContent).toBe(
        'message Foo { const a = 1; }',
      );
    },
  );

  test('numbers the lines in one element', () => {
    render('a\nb\n'.repeat(1_000), 'typescript');
    const numbers = container.querySelector('[aria-hidden="true"]')!;
    expect(numbers.children).toHaveLength(0);
    expect(numbers.textContent?.split('\n').at(-1)).toBe('2001');
  });
});
