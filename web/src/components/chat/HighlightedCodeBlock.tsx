import { useEffect, useMemo, useState } from 'react';
import hljs from 'highlight.js/lib/common';
import 'highlight.js/styles/github.css';

const SYNC_HIGHLIGHT_MAX_CHARS = 30_000;
const MAX_HIGHLIGHT_CHARS = 200_000;

function buildLineNumbers(content: string): string {
  let count = 1;
  for (
    let idx = content.indexOf('\n');
    idx !== -1;
    idx = content.indexOf('\n', idx + 1)
  ) {
    count += 1;
  }
  const lines = new Array<string>(count);
  for (let i = 0; i < count; i += 1) {
    lines[i] = String(i + 1);
  }
  return lines.join('\n');
}

function highlightCode(content: string, language: string): string | null {
  try {
    return hljs.highlight(content, { language, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
}

/**
 * Lazy-loaded syntax-highlighted code viewer with non-selectable line numbers.
 * Small files highlight synchronously; larger files paint plain text on the
 * first frame and apply syntax colors right after paint so opening the preview
 * never stalls the main thread. Plain text above MAX_HIGHLIGHT_CHARS, and for
 * a language highlight.js does not have here: guessing one tries every grammar
 * and takes seconds. The caller limits how much it passes (clipSource).
 */
export function HighlightedCodeBlock({
  content,
  language,
}: {
  content: string;
  language?: string;
}) {
  const lineNumbers = useMemo(() => buildLineNumbers(content), [content]);
  const canHighlight =
    content.length <= MAX_HIGHLIGHT_CHARS &&
    Boolean(language && hljs.getLanguage(language));
  const shouldDefer = canHighlight && content.length > SYNC_HIGHLIGHT_MAX_CHARS;

  const syncHighlighted = useMemo(() => {
    if (!canHighlight || shouldDefer || !language) return null;
    return highlightCode(content, language);
  }, [canHighlight, shouldDefer, content, language]);

  const [asyncHighlight, setAsyncHighlight] = useState<{
    content: string;
    language: string;
    html: string | null;
  } | null>(null);

  useEffect(() => {
    if (!shouldDefer || !language) return;
    let cancelled = false;
    let timerId: number | undefined;
    const frameId = requestAnimationFrame(() => {
      timerId = window.setTimeout(() => {
        if (cancelled) return;
        const html = highlightCode(content, language);
        if (!cancelled) {
          setAsyncHighlight({ content, language, html });
        }
      }, 0);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frameId);
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [shouldDefer, content, language]);

  const highlighted = shouldDefer
    ? asyncHighlight &&
      asyncHighlight.content === content &&
      asyncHighlight.language === language
      ? asyncHighlight.html
      : null
    : syncHighlighted;

  return (
    <div
      data-preview-select-root
      data-hc-code-preview=""
      className="flex min-w-0 font-mono text-label"
    >
      <pre
        aria-hidden="true"
        className="shrink-0 border-r border-surface-border pr-3 text-right text-faint-foreground select-none"
      >
        {lineNumbers}
      </pre>
      {highlighted !== null ? (
        <pre className="min-w-0 flex-1 overflow-x-auto pl-3.5 text-foreground">
          <code
            className={`hljs language-${language}`}
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        </pre>
      ) : (
        <pre className="min-w-0 flex-1 overflow-x-auto pl-3.5 whitespace-pre text-foreground">
          <code>{content}</code>
        </pre>
      )}
    </div>
  );
}
