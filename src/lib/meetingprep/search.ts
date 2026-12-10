// Search across every meeting for something that was said or written down:
// the transcript, the notes, the typed debrief answers and follow-ups, plus
// the title, topic, attendees and Explain box so a name or subject finds the
// meeting too. Pure (no DOM), so scripts/check-search.ts can run it.

import type { MpMeeting } from "./types";

export type SearchField = "Transcript" | "Notes" | "Follow-ups" | "Meeting";

export interface SearchSnippet {
  field: SearchField;
  text: string;
}

export interface SearchHit {
  meeting: MpMeeting;
  snippets: SearchSnippet[];
  // Total matching lines, so the card can say "+4 more" past the snippets.
  lineCount: number;
  // Where to land when the hit is opened: Debrief for anything that was said.
  tab: "Notes" | "Debrief" | "Setup";
}

// Words, with "quoted phrases" kept whole. Every term has to appear somewhere
// in the meeting for it to count as a match.
export function parseTerms(query: string): string[] {
  const terms: string[] = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query))) {
    const t = fold((m[1] ?? m[2] ?? "").trim());
    if (t) terms.push(t);
  }
  return terms;
}

// Lower case, accents off, curly quotes straightened: "Pérez" finds "perez".
export function fold(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .toLowerCase();
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
};

// Rich-text notes to plain lines: each bullet, paragraph or break its own line.
export function htmlToLines(html: string): string[] {
  return (html || "")
    .replace(/<\s*(br|\/li|\/p|\/div|\/h[1-6]|\/tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#?\w+);/g, (all, name: string) => {
      if (ENTITIES[name] !== undefined) return ENTITIES[name];
      if (/^#\d+$/.test(name)) return String.fromCharCode(Number(name.slice(1)));
      return all;
    })
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function textLines(s: string | undefined): string[] {
  return (s || "")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function searchableLines(m: MpMeeting): { field: SearchField; line: string }[] {
  const d = m.debrief || {};
  const out: { field: SearchField; line: string }[] = [];
  const add = (field: SearchField, lines: string[]) => {
    for (const line of lines) out.push({ field, line });
  };
  add("Transcript", textLines(d.transcript));
  add("Notes", htmlToLines(d.notesHtml || ""));
  for (const s of d.sections || []) add("Notes", [s.title, ...htmlToLines(s.content)]);
  add("Notes", textLines(d.summary));
  add("Notes", Object.values(d.notes || {}).flatMap(textLines));
  add("Follow-ups", (d.actions || []).map((a) => a.text).filter(Boolean));
  add("Meeting", [
    m.title,
    m.topic,
    ...(m.attendees || []).map((a) => [a.name, a.role, a.org].filter(Boolean).join(", ")),
    ...textLines(m.explain),
  ].filter((l): l is string => Boolean(l && l.trim())));
  return out;
}

const SNIPPET = 220;

// A long transcript line cut down to the stretch around its first match.
export function clip(line: string, terms: string[]): string {
  if (line.length <= SNIPPET) return line;
  const folded = fold(line);
  let at = line.length;
  for (const t of terms) {
    const i = folded.indexOf(t);
    if (i >= 0 && i < at) at = i;
  }
  if (at === line.length) at = 0;
  const start = Math.max(0, at - 70);
  const end = Math.min(line.length, start + SNIPPET);
  return (start > 0 ? "…" : "") + line.slice(start, end).trim() + (end < line.length ? "…" : "");
}

const MAX_SNIPPETS = 3;

export function searchMeetings(meetings: MpMeeting[], query: string): SearchHit[] {
  const terms = parseTerms(query);
  if (!terms.length) return [];
  const hits: (SearchHit & { score: number; when: number })[] = [];
  for (const meeting of meetings) {
    const lines = searchableLines(meeting).map((l) => ({ ...l, folded: fold(l.line) }));
    // Every term somewhere in the meeting, not necessarily on one line.
    if (!terms.every((t) => lines.some((l) => l.folded.includes(t)))) continue;
    const matching = lines
      .map((l) => ({ ...l, n: terms.filter((t) => l.folded.includes(t)).length }))
      .filter((l) => l.n > 0);
    // Lines holding the most terms first; ties keep transcript/notes order.
    const ranked = matching
      .map((l, i) => ({ ...l, i }))
      .sort((a, b) => b.n - a.n || a.i - b.i);
    const seen = new Set<string>();
    const snippets: SearchSnippet[] = [];
    for (const l of ranked) {
      if (snippets.length >= MAX_SNIPPETS) break;
      const key = l.folded;
      if (seen.has(key)) continue;
      seen.add(key);
      snippets.push({ field: l.field, text: clip(l.line, terms) });
    }
    // Notes and follow-ups live on Notes; the transcript is shown on Debrief.
    const inNotes = matching.some((l) => l.field === "Notes" || l.field === "Follow-ups");
    const said = matching.some((l) => l.field !== "Meeting");
    hits.push({
      meeting,
      snippets,
      lineCount: new Set(matching.map((l) => l.folded)).size,
      tab: inNotes ? "Notes" : said ? "Debrief" : "Setup",
      score: Math.max(...matching.map((l) => l.n)),
      when: +new Date(meeting.held_at || meeting.date || meeting.updated_at || 0),
    });
  }
  // Lines that hold the whole query first, then the most recent meeting.
  hits.sort((a, b) => b.score - a.score || b.when - a.when);
  return hits.map(({ score: _s, when: _w, ...h }) => h);
}

// Split text into plain and matched runs, for highlighting in the UI.
export function highlightRuns(text: string, terms: string[]): { text: string; hit: boolean }[] {
  if (!terms.length) return [{ text, hit: false }];
  const folded = fold(text);
  // fold() can change length only through NFD on accented letters; mark by
  // index on a per-character fold so the runs line up with the original.
  const perChar = Array.from(text, (c) => fold(c));
  if (perChar.join("").length !== folded.length) return [{ text, hit: false }];
  const mask = new Array<boolean>(text.length).fill(false);
  const map: number[] = [];
  perChar.forEach((f, i) => {
    for (let k = 0; k < f.length; k++) map.push(i);
  });
  for (const t of terms) {
    let from = 0;
    for (;;) {
      const i = folded.indexOf(t, from);
      if (i < 0) break;
      for (let k = i; k < i + t.length; k++) mask[map[k]] = true;
      from = i + t.length;
    }
  }
  const runs: { text: string; hit: boolean }[] = [];
  const chars = Array.from(text);
  // Array.from splits surrogate pairs as one char; keep indexes consistent.
  chars.forEach((c, i) => {
    const hit = mask[i];
    const last = runs[runs.length - 1];
    if (last && last.hit === hit) last.text += c;
    else runs.push({ text: c, hit });
  });
  return runs;
}
