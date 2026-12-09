"use client";

// Results for the Meeting Prep search box: one card per meeting, showing the
// lines where the words were said or written, with the words marked.

import { Search } from "lucide-react";
import {
  highlightRuns,
  parseTerms,
  type SearchHit,
} from "@/lib/meetingprep/search";

export function MeetingSearchResults({
  query,
  hits,
  onOpen,
}: {
  query: string;
  hits: SearchHit[];
  onOpen: (id: string, tab: SearchHit["tab"]) => void;
}) {
  const terms = parseTerms(query);
  if (hits.length === 0)
    return (
      <div className="rounded-xl border border-dashed border-border py-12 text-center text-sm text-muted">
        <Search size={18} className="mx-auto mb-2 opacity-60" />
        Nothing in any meeting&apos;s notes or transcript matches &ldquo;{query.trim()}&rdquo;.
      </div>
    );
  return (
    <section>
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-muted">
        Found in
        <span className="rounded-full bg-canvas px-2 py-0.5 text-[11px] font-semibold normal-case tracking-normal">
          {hits.length} meeting{hits.length === 1 ? "" : "s"}
        </span>
      </h2>
      <ul className="space-y-3">
        {hits.map((h) => {
          const m = h.meeting;
          const when = m.held_at || m.date;
          const more = h.lineCount - h.snippets.length;
          return (
            <li
              key={m.id}
              className="cursor-pointer rounded-xl border border-border bg-surface p-4 transition hover:border-[var(--accent)]/50 hover:shadow-md"
              onClick={() => onOpen(m.id, h.tab)}
            >
              <div className="flex flex-wrap items-baseline gap-x-2">
                <p className="text-sm font-semibold">{m.title || "Untitled meeting"}</p>
                {when && (
                  <p className="text-xs text-muted">
                    {new Date(when).toLocaleDateString(undefined, {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                    })}
                  </p>
                )}
              </div>
              <ul className="mt-2 space-y-1.5">
                {h.snippets.map((s, i) => (
                  <li key={i} className="flex gap-2 text-sm leading-snug">
                    <span className="mt-0.5 w-20 shrink-0 text-[10px] font-semibold uppercase tracking-wide text-muted">
                      {s.field}
                    </span>
                    <span className="min-w-0 flex-1 text-ink/90">
                      {highlightRuns(s.text, terms).map((r, j) =>
                        r.hit ? (
                          <mark key={j} className="rounded bg-amber-200/70 px-0.5 text-ink">
                            {r.text}
                          </mark>
                        ) : (
                          <span key={j}>{r.text}</span>
                        ),
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              {more > 0 && (
                <p className="mt-2 text-xs text-muted">
                  +{more} more line{more === 1 ? "" : "s"} in this meeting
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
