import { useMemo } from 'react';
import hljs from 'highlight.js/lib/common';
import 'highlight.js/styles/github.css';

const MAX_HIGHLIGHT_CHARS = 200_000;

/**
 * Lazy-loaded syntax-highlighted code viewer with non-selectable line numbers.
 * Plain text above MAX_HIGHLIGHT_CHARS, and for a language highlight.js does
 * not have here: guessing one tries every grammar and takes seconds. The
 * caller limits how much it passes (clipSource).
 */
export function HighlightedCodeBlock({
  content,
  language,
}: {
  content: string;
  language?: string;
}) {
  const lineNumbers = useMemo(
    () => Array.from(content.split('\n'), (_, index) => index + 1).join('\n'),
    [content],
  );
  const highlighted = useMemo(() => {
    if (
      content.length > MAX_HIGHLIGHT_CHARS ||
      !language ||
      !hljs.getLanguage(language)
    ) {
      return null;
    }
    try {
      return hljs.highlight(content, { language, ignoreIllegals: true }).value;
    } catch {
      return null;
    }
  }, [content, language]);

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
