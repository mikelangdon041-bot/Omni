// Where "your part" of a draft is, in Outlook's own HTML, so "Add to email"
// can REPLACE it with the finished piece instead of dropping the piece in at
// the cursor. Inserting at the cursor left the old draft sitting there with
// the rewrite pasted into the middle of it.
//
// Your part runs from the top of the message to whichever comes first: the
// signature Outlook put in, or the quoted thread. Each Outlook marks those
// differently, so all the known shapes are listed. When none is found the
// whole message is yours.

const STOPS: RegExp[] = [
  // Signature blocks: new Outlook / OWA, and classic Outlook's bookmark.
  /<div\b[^>]*\bid\s*=\s*["']?(?:x_)?Signature\b/i,
  // Quoted thread: OWA / new Outlook / classic headers, generic quotes.
  /<div\b[^>]*\bid\s*=\s*["']?(?:x_)?(?:divRplyFwdMsg|appendonsend|mail-editor-reference-message-container)\b/i,
  /<div\b[^>]*\bstyle\s*=\s*["'][^"']*border-top\s*:\s*solid\s+#(?:E1E1E1|B5C4DF)/i,
  /<div\b[^>]*\bclass\s*=\s*["']?(?:gmail_quote|OutlookMessageHeader)\b/i,
  /<hr\b/i,
  /<blockquote\b/i,
];

// Classic Outlook marks its signature with a bookmark inside the first
// paragraph of it; the signature starts at that paragraph.
const AUTO_SIG = /<a\b[^>]*\bname\s*=\s*["']?_MailAutoSig/i;

const VOID = /^(br|img|hr|meta|link|input|col|area|base|wbr|o:p)$/i;

export interface OwnPart {
  start: number;
  end: number;
  /** Wrapper tags opened inside your part and closed after it: re-opened in front of the piece so the HTML still balances. */
  reopen: string;
}

export function findOwnPart(html: string): OwnPart {
  const word = html.match(/<div\b[^>]*\bclass\s*=\s*["']?WordSection1\b[^>]*>/i);
  const body = html.match(/<body\b[^>]*>/i);
  const open = word || body;
  const start = open && open.index !== undefined ? open.index + open[0].length : 0;
  const rest = html.slice(start);

  let end = -1;
  for (const re of STOPS) {
    const m = rest.match(re);
    if (m && m.index !== undefined && (end < 0 || m.index < end)) end = m.index;
  }
  const sig = rest.match(AUTO_SIG);
  if (sig && sig.index !== undefined) {
    const p = rest.lastIndexOf("<p", sig.index);
    const at = p >= 0 ? p : sig.index;
    if (end < 0 || at < end) end = at;
  }

  // Track what is still open at each point, to find where the container
  // closes when nothing marks the end, and what to re-open when something does.
  const stack: { name: string; tag: string }[] = [];
  const tags = /<(\/?)([a-zA-Z][\w:-]*)\b[^>]*?(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tags.exec(rest))) {
    if (end >= 0 && m.index >= end) break;
    const [tag, closing, name, selfClosing] = m;
    if (selfClosing || VOID.test(name)) continue;
    if (!closing) {
      stack.push({ name: name.toLowerCase(), tag });
      continue;
    }
    const lower = name.toLowerCase();
    if (!stack.length) {
      // The container itself closing (WordSection1's </div>, or </body>).
      if (end < 0) end = m.index;
      break;
    }
    // Close back to the matching tag; stray closers are ignored.
    const at = stack.map((s) => s.name).lastIndexOf(lower);
    if (at >= 0) stack.length = at;
  }
  if (end < 0) end = rest.length;
  return {
    start,
    end: start + end,
    reopen: stack.map((s) => s.tag).join(""),
  };
}

/** The draft with your part swapped for `piece`. */
export function replaceOwnPart(html: string, piece: string): { html: string; replaced: string } {
  const part = findOwnPart(html);
  return {
    html: html.slice(0, part.start) + part.reopen + piece + html.slice(part.end),
    replaced: html.slice(part.start, part.end),
  };
}
