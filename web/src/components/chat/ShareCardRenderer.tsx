import { forwardRef } from 'react';
import { EmojiAvatar } from '../common/EmojiAvatar';
import { MarkdownRenderer } from './MarkdownRenderer';
import { SHARE_CARD_DEFAULT_WIDTH } from './share-card-layout';

interface ShareCardRendererProps {
  content: string;
  /** Pictures above the content, each as wide as the card at most. */
  images?: string[];
  senderName: string;
  timestamp: string;
  groupJid?: string;
  aiEmoji?: string | null;
  aiColor?: string | null;
  aiImageUrl?: string | null;
  /** The width the card never narrows below (default 720). */
  minWidth?: number;
  /** The reply runs past the content area: fade where it is cut. */
  clipped?: boolean;
}

const MAX_HEIGHT = 20000;

// The card is an exported image laid out at a fixed pixel width, so its
// header and footer use fixed pixel font sizes rather than the role tokens,
// which follow the app's root size; the colours come from .share-card-palette.

/**
 * Override styles for the share card content area.
 * Tables are allowed to expand the card width (up to MAX_WIDTH).
 * Non-table content wraps at whatever the current card width is.
 */
const CONTENT_OVERRIDE_STYLE = `
  .share-card-content {
    overflow-wrap: break-word !important;
    word-break: break-word !important;
  }
  .share-card-content th,
  .share-card-content td {
    white-space: normal !important;
    word-break: break-word !important;
  }
  .share-card-content pre {
    white-space: pre-wrap !important;
    word-break: break-all !important;
  }
  .share-card-content code {
    word-break: break-all !important;
  }
  .share-card-content .overflow-x-auto {
    overflow: visible !important;
  }
`;

export const ShareCardRenderer = forwardRef<
  HTMLDivElement,
  ShareCardRendererProps
>(function ShareCardRenderer(
  {
    content,
    images = [],
    senderName,
    timestamp,
    groupJid,
    aiEmoji,
    aiColor,
    aiImageUrl,
    minWidth = SHARE_CARD_DEFAULT_WIDTH,
    clipped = false,
  },
  ref,
) {
  return (
    <div
      ref={ref}
      // A fixed light palette from globals.css, whatever the current scheme.
      className="share-card-palette"
      style={{
        minWidth,
        fontFamily:
          "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        background: 'var(--background)',
        color: 'var(--foreground)',
        borderRadius: 16,
        WebkitFontSmoothing: 'antialiased',
      }}
    >
      <style>{CONTENT_OVERRIDE_STYLE}</style>

      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '16px 24px',
          borderBottom: '1px solid var(--share-card-bar-border)',
          background: 'var(--share-card-bar)',
          borderRadius: '16px 16px 0 0',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <EmojiAvatar
            imageUrl={aiImageUrl}
            emoji={aiEmoji}
            color={aiColor}
            fallbackChar={senderName[0]}
            size="md"
          />
          <span
            style={{
              fontSize: 15,
              fontWeight: 600,
              color: 'var(--foreground)',
            }}
          >
            {senderName}
          </span>
        </div>
        <span
          style={{
            fontSize: 13,
            color: 'var(--share-card-timestamp)',
            whiteSpace: 'nowrap',
            marginLeft: 16,
          }}
        >
          {timestamp}
        </span>
      </div>

      {/* Content: a reply taller than MAX_HEIGHT is cut here, never drawn
          over the footer. */}
      <div
        data-share-card-body=""
        style={{
          padding: '20px 24px',
          maxHeight: MAX_HEIGHT,
          overflow: 'hidden',
          position: 'relative',
        }}
      >
        {images.map((src, index) => (
          <img
            key={index}
            src={src}
            alt=""
            style={{
              display: 'block',
              maxWidth: '100%',
              marginBottom: content ? 16 : 0,
              borderRadius: 8,
            }}
          />
        ))}
        <div className="share-card-content max-w-none">
          <MarkdownRenderer
            content={content}
            groupJid={groupJid}
            variant="chat"
            eagerImages
          />
        </div>
        {/* Fade the cut end, measured by the dialog */}
        {clipped && (
          <div
            style={{
              position: 'absolute',
              bottom: 0,
              left: 0,
              right: 0,
              height: 80,
              background: 'linear-gradient(transparent, var(--background))',
              pointerEvents: 'none',
            }}
          />
        )}
      </div>

      {/* Footer */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '12px 24px',
          gap: '6px',
          borderTop: '1px solid var(--share-card-bar-border)',
          background: 'var(--share-card-bar)',
          borderRadius: '0 0 16px 16px',
        }}
      >
        <img
          src="/icons/icon-192.png"
          alt="HappyClaw"
          style={{ width: 16, height: 16, borderRadius: 3 }}
        />
        <span style={{ fontSize: 12, color: 'var(--share-card-credit)' }}>
          HappyClaw · github.com/riba2534/happyclaw
        </span>
      </div>
    </div>
  );
});
