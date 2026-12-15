import { useMemo } from 'react';
import hljs from 'highlight.js/lib/common';
import 'highlight.js/styles/github.css';

const MAX_HIGHLIGHT_CHARS = 200_000;

/**
 * Lazy-loaded syntax-highlighted code viewer with non-selectable line numbers.
 * Falls back to plain text above MAX_HIGHLIGHT_CHARS so huge logs stay instant.
 */
export function HighlightedCodeBlock({
  content,
  language,
}: {
  content: string;
  language?: string;
}) {
  const { lines, highlighted } = useMemo(() => {
    const rawLines = content.split('\n');
    if (content.length > MAX_HIGHLIGHT_CHARS) {
      return { lines: rawLines, highlighted: null as string | null };
    }
    try {
      const html =
        language && hljs.getLanguage(language)
          ? hljs.highlight(content, { language, ignoreIllegals: true }).value
          : hljs.highlightAuto(content).value;
      return { lines: rawLines, highlighted: html };
    } catch {
      return { lines: rawLines, highlighted: null as string | null };
    }
  }, [content, language]);

  return (
    <div
      data-preview-select-root
      data-hc-code-preview=""
      className="flex min-w-0 font-mono text-[13px] leading-5"
    >
      <div
        aria-hidden="true"
        className="shrink-0 border-r border-surface-border pr-3 text-right text-faint-foreground select-none"
      >
        {lines.map((_, index) => (
          <div key={index}>{index + 1}</div>
        ))}
      </div>
      {highlighted !== null ? (
        <pre className="min-w-0 flex-1 overflow-x-auto pl-3.5 text-foreground">
          <code
            className={language ? `hljs language-${language}` : 'hljs'}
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
