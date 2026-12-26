// The share-image dialog over one reply (no backend):
//   ?reply=short   fits the phone card
//          medium  fits the phone card, too tall to keep it
//          long    cut on the phone card, whole on the 720 card, taller
//                  there than one canvas holds at 2x
//          huge    cut on the 720 card too, in under 30,000 characters
//          images  cut on the 720 card within a run of dark pictures
//          picture a sent picture (an attachment) with a caption
import { createRoot } from 'react-dom/client';
import { ShareImageDialog } from '../../src/components/chat/ShareImageDialog';
import type { Message } from '../../src/stores/chat';
import '@fontsource-variable/inter';
import '../../src/styles/globals.css';

const SENTENCE =
  'The share card wraps this reply at its own width, so a narrow card runs taller than a wide one.';

/** Paragraphs that start at the left edge and fill whole lines. */
function paragraphs(count: number, sentences: number): string {
  return Array.from(
    { length: count },
    (_, i) =>
      `Paragraph ${i + 1}. ${Array(sentences).fill(SENTENCE).join(' ')}`,
  ).join('\n\n');
}

// A dark 600×400 picture, inline so the harness needs no server.
const PICTURE = `data:image/svg+xml,${encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='600' height='400'><rect width='600' height='400' fill='#334155'/></svg>",
)}`;

const replies: Record<string, string> = {
  short: paragraphs(4, 3),
  medium: paragraphs(60, 3),
  long: paragraphs(160, 3),
  // One line each: tall for its length.
  huge: paragraphs(800, 0),
  // One paragraph of pictures, one per line, running past the cut.
  picture: 'A caption.',
  images: `${paragraphs(20, 3)}\n\n${Array(70).fill(`![](${PICTURE})`).join(' ')}`,
};

const reply = new URLSearchParams(window.location.search).get('reply');
const content = replies[reply ?? 'short'] ?? replies.short;
document.documentElement.dataset.replyLength = String(content.length);

const message: Message = {
  id: 'share-reply',
  chat_jid: 'web:share-harness',
  sender: 'happyclaw-agent',
  sender_name: 'HappyClaw',
  content,
  timestamp: '2026-11-07T08:00:00.000Z',
  is_from_me: false,
};

createRoot(document.getElementById('root')!).render(
  <ShareImageDialog
    onClose={() => undefined}
    message={message}
    images={reply === 'picture' ? [PICTURE] : undefined}
  />,
);
