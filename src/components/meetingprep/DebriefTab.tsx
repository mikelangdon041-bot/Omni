"use client";

// Meeting Prep — Debrief: after the meeting, capture what happened by typing
// answers to structured questions AND/OR recording/uploading/pasting the
// meeting itself. The AI turns all of it into a summary + follow-ups, which
// can be pushed to the to-do list and — when a KOL is linked — logged into
// Territory Planning.

import { useLayoutEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Copy,
  FileAudio,
  ListTodo,
  MapPin,
  Mail,
  MessageSquareText,
  Minimize2,
  NotebookPen,
  Replace,
  RotateCcw,
  Undo2,
  Wand2,
  Sparkles,
  Trash2,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { SendToOneNote } from "@/components/meetingprep/SendToOneNote";
import { Button } from "@/components/ui/Button";
import { Input, Select, Textarea } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { ReplaceModal } from "./ReplaceModal";
import { RichText } from "@/components/ui/RichText";
import {
  cleanNotesHtml,
  debriefNotesHtml,
  exportHeaderHtml,
  tidyNotesHtml,
} from "@/lib/meetingprep/notes";
import {
  applyNameMap,
  countMatchesInHtml,
  isFirstPerson,
} from "@/lib/meetingprep/rename";
import { speakersRenamer, writerRenamer, type Renamer } from "@/lib/meetingprep/asWriter";
import { useConfirm, useToast } from "@/components/ui/Feedback";
import { useSessionProfile } from "@/lib/session";
import { TranscriptCapture } from "@/components/studio/TranscriptCapture";
import { useKolLite } from "./KolLink";
import { MentionedPeople } from "./MentionedPeople";
import { WhoIsWho, speakerClues } from "./WhoIsWho";
import {
  relabelTranscript,
  transcriptLabel,
  unnamedLabels,
  type SpeakerAssignment,
} from "@/lib/meetingprep/speakers";
import { logMeetingToTerritory } from "@/lib/meetingprep/territoryLog";
import { useSpellings } from "@/lib/meetingprep/hooks";
import {
  DEBRIEF_QUESTIONS,
  meetingContextText,
  type DebriefAction,
  type MpMeeting,
} from "@/lib/meetingprep/types";
import { htmlToPlain } from "@/lib/writer/types";
import { plainToHtml, toEmailHtml, toEmailText } from "@/lib/writer/clipboard";
import type { DueDatePreset } from "@/lib/territory/types";

const supabase = createClient();

function toLocalInput(iso: string | null): string {
  const d = iso ? new Date(iso) : new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

// Pull the speaker labels out of a stored transcript ("Speaker A:", "Dr. Chen:").
// A label is a short prefix before a colon that opens several lines — one line
// starting "Note:" is not a speaker.

function detectSpeakers(transcript: string): string[] {
  const counts = new Map<string, number>();
  for (const line of (transcript || "").split("\n")) {
    const m = line.match(/^([^:]{1,40}):\s/);
    if (!m) continue;
    const label = m[1].trim();
    if (!label || /[.!?]$/.test(label)) continue;
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts.entries()]
    .filter(([label, n]) => n >= 2 || /^Speaker /i.test(label))
    .map(([label]) => label)
    .sort();
}

// A follow-up you can edit where it sits. A textarea rather than an input so a
// long one wraps instead of scrolling sideways out of sight, grown to fit its
// text so it still reads as a line in a list rather than a form.
function GrowingText(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [props.value]);
  return <textarea ref={ref} rows={1} {...props} />;
}

// The words picked out of a text field. A selection inside a textarea is not
// part of the page's selection, so it has to be read off the field itself.
/**
 * A fingerprint of what a recap is written from: the notes' words and the
 * ticked follow-ups. Taken from the text, so tidying or bolding the notes is
 * not a change.
 */
function recapSource(notesHtml: string, actions: DebriefAction[]): string {
  const text = [
    htmlToPlain(notesHtml).replace(/\s+/g, " ").trim(),
    ...actions.filter((a) => a.selected !== false).map((a) => a.text.trim()),
  ].join("\n");
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

/** The current page selection, when it is short enough to be a name. */
function selectedInPage(): string {
  const text = (window.getSelection()?.toString() || "").trim();
  return text.length > 0 && text.length <= 60 && !text.includes("\n") ? text : "";
}

function selectedInField(el: HTMLTextAreaElement | HTMLInputElement): string {
  const text = el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0).trim();
  return text.length > 0 && text.length <= 60 ? text : "";
}

// One component behind two tabs. "capture" is how-did-it-go and the
// recording; "notes" is what came out of it. Notes used to sit under the
// capture form, so a finished upload opened on the questions and the notes
// had to be scrolled for. The parent renders this in one place for both tabs,
// so it is the same instance and a summary running when you switch keeps its
// progress.
export function DebriefTab({
  m,
  save,
  userId,
  view,
  onShowNotes,
  onShowCapture,
}: {
  m: MpMeeting;
  save: (p: Partial<MpMeeting>) => void;
  userId: string | null;
  view: "capture" | "notes";
  onShowNotes: () => void;
  onShowCapture: () => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const { profile } = useSessionProfile();
  const kol = useKolLite(m.kol_id);
  const [busy, setBusy] = useState(false);
  const [redoOpen, setRedoOpen] = useState(false);
  const [renames, setRenames] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);
  const [oneNoteOpen, setOneNoteOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findWhat, setFindWhat] = useState("");
  // Words picked out of a follow-up or the drafted email, offered for replacing
  // the same way a selection in the notes is.
  const [fieldPick, setFieldPick] = useState<{ text: string; top: number; left: number } | null>(
    null,
  );
  const [mailPick, setMailPick] = useState("");
  const [mailGuide, setMailGuide] = useState("");
  const followUpsRef = useRef<HTMLDivElement>(null);
  const { spellings, remember, forget } = useSpellings(userId);
  // Where in the notes the user last selected something, so the rename button
  // can appear next to it.
  const [pick, setPick] = useState<{ text: string; top: number; left: number } | null>(null);
  const [emphasizeNotes, setEmphasizeNotes] = useState(true);
  const [pct, setPct] = useState(0);
  const [pickLi, setPickLi] = useState<HTMLLIElement | null>(null);
  const [simplifying, setSimplifying] = useState(false);
  const [undoNotes, setUndoNotes] = useState<string | null>(null);
  const [mailOpen, setMailOpen] = useState(false);
  const [mailBusy, setMailBusy] = useState(false);
  const [mailSubject, setMailSubject] = useState("");
  const [mailHtml, setMailHtml] = useState("");
  const [mailCopied, setMailCopied] = useState(false);
  const [filling, setFilling] = useState(false);
  const [audioUrl, setAudioUrl] = useState("");
  const [picking, setPicking] = useState(false);
  const [chosen, setChosen] = useState<Set<number>>(new Set());
  const notesRef = useRef<HTMLDivElement>(null);

  const debrief = m.debrief || {};
  const notes = debrief.notes || {};
  const actions: DebriefAction[] = debrief.actions || [];
  // Folds the two older shapes (sections, outline summary) into the one
  // document, so meetings saved before this still open with their notes.
  const notesHtml = debriefNotesHtml(debrief);
  const debriefRef = useRef(debrief);
  useLayoutEffect(() => {
    debriefRef.current = debrief;
  });

  /**
   * The notes as they should leave here — which is to say, saying which meeting
   * they are. A page pasted into OneNote loses every bit of that the moment it
   * leaves: the meeting it belongs to is only obvious while you are still
   * looking at the meeting, and it is the thing you most want two months later,
   * scrolling a section for the one where they said yes.
   *
   * Shared by the clipboard and the OneNote hand-off so a note that arrives one
   * way is not missing something a note that arrives the other way has.
   */
  function notesForExport() {
    // The editable node itself, not the wrapper around it: the wrapper also
    // holds the toolbar and the floating rename popup, and serialising those
    // is what made the paste land one level indented with stray markup.
    const el = notesRef.current?.querySelector<HTMLElement>('[contenteditable="true"]');
    if (!el) return null;

    const when = m.date
      ? new Date(m.date).toLocaleDateString("en-US", {
          weekday: "long",
          year: "numeric",
          month: "long",
          day: "numeric",
        })
      : "";
    const title = (m.title || "Meeting notes").trim();
    // The same builder the recorder's automatic hand-off uses, so notes that
    // arrive in OneNote by themselves look exactly like notes you carried.
    const header = exportHeaderHtml(title, m.date || null);
    const plainHeader = when ? `${title}\n${when}\n\n` : `${title}\n\n`;

    return {
      title,
      html: header + el.innerHTML,
      plain: plainHeader + el.innerText,
    };
  }

  // Copy as rich text so the bullet nesting survives the paste into OneNote
  // or Word; the plain-text flavour keeps indentation for anywhere else.
  async function copyNotes() {
    const out = notesForExport();
    if (!out) return;
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([out.html], { type: "text/html" }),
          "text/plain": new Blob([out.plain], { type: "text/plain" }),
        }),
      ]);
    } catch {
      await navigator.clipboard.writeText(out.plain).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }
  // Follow-ups not already on the to-do list.
  const pendingIndexes = actions
    .map((a, i) => (a.taskId ? -1 : i))
    .filter((i) => i >= 0);
  const pendingCount = pendingIndexes.length;

  // Everything here rides the meeting's existing debounced autosave, so
  // typing in a section behaves like every other field in the module.
  const notesText = DEBRIEF_QUESTIONS.map((q) =>
    (notes[q.key] || "").trim() ? `${q.label}\n${notes[q.key].trim()}` : "",
  )
    .filter(Boolean)
    .join("\n\n");
  const hasMaterial = Boolean(notesText || (debrief.transcript || "").trim());

  const setNote = (key: string, value: string) =>
    save({ debrief: { ...debrief, notes: { ...notes, [key]: value } } });

  async function analyze(transcriptOverride?: string, speakersOverride?: SpeakerAssignment[]) {
    const whoIsWho = speakersOverride ?? debrief.speakers ?? [];
    const source = (transcriptOverride ?? debrief.transcript ?? "").trim();
    // Anything typed into the debrief questions is the writer's own notes —
    // it goes in as such, so it gets the priority weighting, rather than
    // being glued onto the front of the transcript as more transcript.
    if (!source && !notesText) return;
    setBusy(true);
    setPct(0);
    // Straight to where the result will be; the progress shows there.
    onShowNotes();
    // The model reports no progress, so this is an estimate paced off how much
    // text it has to read. It eases toward 95% and only reaches 100 when the
    // notes actually land — it never claims to be done before it is.
    const expectedMs = Math.min(120_000, 15_000 + (source.length + notesText.length) * 3);
    const startedAt = Date.now();
    const ticker = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      setPct(Math.min(95, Math.round((1 - Math.exp(-elapsed / (expectedMs / 2.5))) * 95)));
    }, 250);
    try {
      const res = await fetch("/api/meeting/ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        // Same action the recorder uses, so a typed debrief and a recorded
        // one both come back as editable sections rather than one blob.
        body: JSON.stringify({
          action: "capture",
          transcript: source || notesText,
          hint: meetingContextText(m),
          ownNotes: source ? notesText : "",
          emphasizeNotes,
          // Whoever was marked "This was me" comes back first person.
          writer: Object.entries(debrief.nameMap || {}).find(([, v]) => isFirstPerson(v))?.[0] || "",
          // Who's who, by the labels the stored transcript now carries.
          speakers: whoIsWho.map((a) => ({ ...a, label: transcriptLabel(a) })),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Debrief failed");
      save({
        debrief: {
          ...debrief,
          // Persist the relabelled transcript too, so the names stick.
          ...(transcriptOverride !== undefined
            ? { transcript: transcriptOverride }
            : {}),
          ...(speakersOverride ? { speakers: speakersOverride } : {}),
          notesHtml: applyNameMap(
            tidyNotesHtml(json.notes || ""),
            debrief.nameMap,
            true,
          ),
          // A re-analysis replaces the notes; the two older shapes would
          // otherwise linger underneath the new document.
          sections: [],
          summary: "",
          actions: (json.actions || []).map((text: string) => ({
            text: applyNameMap(text, debrief.nameMap),
            done: false,
            selected: true,
          })),
        },
      });
      setPct(100);
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      clearInterval(ticker);
      setBusy(false);
    }
  }

  const detected = detectSpeakers(debrief.transcript || "");
  // The meeting already knows who was in the room — offer those rather than
  // making the same names get retyped (and mistyped) here.
  const attendeeNames = (m.attendees || [])
    .map((a) => (a.name || "").trim())
    .filter(Boolean);

  // The first thing each voice says, so a label can be recognised without
  // going back to the audio.
  function sampleFor(label: string): string {
    const line = (debrief.transcript || "")
      .split("\n")
      .find((l) => l.startsWith(`${label}:`));
    return line ? line.slice(label.length + 1).trim().slice(0, 90) : "";
  }

  // Re-run the notes, optionally relabelling speakers first. Renaming happens
  // here rather than in the model because the person who was in the room is
  // the only reliable source for who is who.
  async function redo() {
    const pairs = Object.entries(renames).filter(([, v]) => v.trim());
    let text = debrief.transcript || "";
    if (pairs.length) {
      text = text
        .split("\n")
        .map((line) => {
          for (const [label, name] of pairs) {
            if (line.startsWith(`${label}:`)) {
              return `${name.trim()}:${line.slice(label.length + 1)}`;
            }
          }
          return line;
        })
        .join("\n");
    }
    // Keep the roster in step with what was just applied.
    if (pairs.length) {
      const existing = new Set(attendeeNames);
      const added = pairs
        .map(([, name]) => name.trim())
        .filter((name) => name && !existing.has(name))
        .map((name) => ({ name, role: "", org: "", notes: "" }));
      if (added.length) save({ attendees: [...(m.attendees || []), ...added] });
    }
    setRedoOpen(false);
    setRenames({});
    await analyze(pairs.length ? text : undefined);
  }

  // A selection inside the notes is the natural way to say "this name" —
  // clicking a word or dragging over a phrase both land here.
  function onNotesSelect() {
    const sel = window.getSelection();
    const el = notesRef.current;
    // Deliberately requires a non-empty selection. Firing on a plain click
    // put this in the way constantly while reading or editing.
    if (!sel || sel.isCollapsed || !el || !sel.rangeCount || !el.contains(sel.anchorNode)) {
      setPick(null);
      setPickLi(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text || text.length > 60) {
      setPick(null);
      setPickLi(null);
      return;
    }
    setPickLi(enclosingLi());
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    const box = el.getBoundingClientRect();
    setPick({ text, top: rect.top - box.top - 38, left: Math.max(0, rect.left - box.left) });
  }

  // The <li> the caret or selection currently sits in, plus its nesting depth.
  // Simplifying works on a whole bullet and everything under it, which is the
  // unit people actually think in.
  function enclosingLi(): HTMLLIElement | null {
    const sel = window.getSelection();
    const root = notesRef.current;
    if (!sel?.anchorNode || !root || !root.contains(sel.anchorNode)) return null;
    let node: Node | null = sel.anchorNode;
    while (node && node !== root) {
      if (node instanceof HTMLLIElement) return node;
      node = node.parentNode;
    }
    return null;
  }

  // Condense one bullet in place. The rest of the notes are untouched, and the
  // previous version is kept so a too-aggressive trim can be put back.
  async function simplifyBullet() {
    const li = pickLi;
    const editable = notesRef.current?.querySelector<HTMLElement>('[contenteditable="true"]');
    if (!li || !editable) return;
    setPick(null);
    setSimplifying(true);
    try {
      const res = await fetch("/api/meeting/ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ action: "simplify", fragment: li.outerHTML }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not simplify that point");
      const fragment = String(json.fragment || "").trim();
      if (!/^<li[\s>]/i.test(fragment)) throw new Error("Could not simplify that point");

      setUndoNotes(notesHtml);
      li.outerHTML = fragment;
      save({ debrief: { ...debrief, notesHtml: editable.innerHTML } });
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setSimplifying(false);
      setPickLi(null);
    }
  }

  function openRenameFor(text: string) {
    setFindWhat(text);
    setPick(null);
    setFieldPick(null);
    setMailPick("");
    setFindOpen(true);
  }

  // A selection inside one follow-up's text, offered for replacing everywhere.
  // Before this, a word that appeared in nothing but a follow-up could not be
  // selected for replacing at all.
  function onFollowUpSelect(el: HTMLTextAreaElement) {
    const text = selectedInField(el);
    const box = followUpsRef.current;
    if (!text || !box) return setFieldPick(null);
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    setFieldPick({ text, top: r.top - b.top - 34, left: Math.max(0, r.left - b.left) });
  }

  function patchAction(i: number, text: string) {
    save({
      debrief: { ...debrief, actions: actions.map((a, j) => (j === i ? { ...a, text } : a)) },
    });
  }

  function removeAction(i: number) {
    save({ debrief: { ...debrief, actions: actions.filter((_, j) => j !== i) } });
  }

  // A follow-up already on the to-do list keeps the list's copy in step with
  // the wording here, so fixing it once fixes it in both places.
  function syncTaskTitles(next: DebriefAction[], before: DebriefAction[]) {
    for (let i = 0; i < next.length; i++) {
      const a = next[i];
      if (!a.taskId || !a.text.trim() || a.text === before[i]?.text) continue;
      void supabase.from("tasks").update({ title: a.text.trim() }).eq("id", a.taskId);
    }
  }

  // Replace a name (or any wording) everywhere at once — notes, follow-ups
  // and the stored transcript. A name that came out wrong is usually wrong in
  // every place it appears, so fixing them one at a time is the wrong shape.
  // The model gives no progress, so a rewrite shows the same estimated bar
  // the notes do. Without it the notes sat unchanged for half a minute after
  // the dialog closed and the rename looked like it had done nothing.
  async function withProgress<T>(expectedMs: number, work: () => Promise<T>): Promise<T> {
    setBusy(true);
    setPct(0);
    const startedAt = Date.now();
    const ticker = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      setPct(Math.min(95, Math.round((1 - Math.exp(-elapsed / (expectedMs / 2.5))) * 95)));
    }, 250);
    try {
      const out = await work();
      setPct(100);
      return out;
    } finally {
      clearInterval(ticker);
      setBusy(false);
    }
  }

  // The prose pieces of a meeting, keyed, for a rewrite.
  function prosePieces(): Record<string, string> {
    return {
      notes: notesHtml,
      ...(debrief.recap ? { recap: debrief.recap.html } : {}),
      ...(m.objectives ? { objectives: m.objectives } : {}),
      ...(m.background ? { background: m.background } : {}),
      ...(m.concerns ? { concerns: m.concerns } : {}),
      ...Object.fromEntries(actions.map((a, i) => [`action${i}`, a.text])),
      ...Object.fromEntries(Object.entries(notes).map(([k, v]) => [`typed_${k}`, String(v || "")])),
    };
  }

  async function replaceEverywhere(what: string, to: string, rememberIt: boolean) {
    if (!what || !to) return;
    setFindOpen(false);
    setFindWhat("");
    // "This was me" is a rewrite, not a word swap: the model puts the prose
    // into the first person (my, mine, me, the verbs, every "he" that meant
    // them). Everything else, and any failure, gets the swap.
    const R = isFirstPerson(to)
      ? await withProgress(30_000, () => writerRenamer(what, to, prosePieces()))
      : await writerRenamer(what, to, {});
    applyRewrite(R, { [what]: to });
    if (rememberIt) {
      remember(what, to).then(
        () => toast("success", `"${what}" is now "${to}" here, and new notes will spell it that way.`),
        (e: Error) => toast("error", `Replaced here, but not remembered: ${e.message}`),
      );
    } else {
      toast("success", `"${what}" is now "${to}" throughout.`);
    }
  }

  // Who's who applied. With the transcript still here, the notes are written
  // again from it, relabelled, so every point is attributed knowing who is
  // who. Without it, the notes there are rewritten with it.
  async function assignSpeakers(assignments: SpeakerAssignment[]) {
    const transcript = debrief.transcript || "";
    const inTranscript = assignments.some((a) => transcript.split("\n").some((l) => l.startsWith(`${a.label}:`)));
    const named = assignments.filter((a) => !a.me && a.name.trim()).map((a) => a.name.trim());
    const existing = new Set(attendeeNames);
    const added = named.filter((n) => !existing.has(n)).map((name) => ({ name, role: "", org: "", notes: "" }));
    if (added.length) save({ attendees: [...(m.attendees || []), ...added] });
    if (inTranscript) {
      await analyze(relabelTranscript(transcript, assignments), [...(debrief.speakers || []), ...assignments]);
      return;
    }
    const R = await withProgress(30_000, () => speakersRenamer(assignments, prosePieces()));
    applyRewrite(
      R,
      Object.fromEntries(assignments.map((a) => [a.label, a.me ? "I" : a.name.trim()])),
      assignments,
    );
    toast("success", "Speakers named throughout.");
  }

  // Every place a name lives, not just the notes. Missing one leaves the
  // meeting half-renamed, which reads worse than not renaming at all.
  function applyRewrite(R: Renamer, mapAdd: Record<string, string>, speakersAdd?: SpeakerAssignment[]) {
    const typedNotes: Record<string, string> = {};
    for (const [k, v] of Object.entries(notes)) {
      typedNotes[k] = R(String(v || ""));
    }

    const renamedActions = actions.map((a) => ({ ...a, text: R(a.text) }));
    save({
      title: R(m.title || ""),
      topic: R(m.topic || ""),
      location: R(m.location || ""),
      objectives: R(m.objectives || "", true),
      background: R(m.background || "", true),
      concerns: R(m.concerns || "", true),
      attendees: (m.attendees || []).map((a) => ({
        ...a,
        name: R(a.name || ""),
        role: R(a.role || ""),
        notes: R(a.notes || ""),
      })),
      debrief: {
        ...debrief,
        notesHtml: R(notesHtml, true),
        notes: typedNotes,
        actions: renamedActions,
        ...(debrief.transcript
          ? { transcript: R(debrief.transcript) }
          : {}),
        // Remembered, so re-running the notes doesn't undo it.
        nameMap: { ...(debrief.nameMap || {}), ...mapAdd },
        ...(speakersAdd ? { speakers: [...(debrief.speakers || []), ...speakersAdd] } : {}),
        ...(debrief.recap
          ? {
              recap: {
                subject: R(debrief.recap.subject),
                html: R(debrief.recap.html, true),
                // The email was renamed along with the notes, so it is still
                // up to date with them.
                source:
                  debrief.recap.source &&
                  recapSource(R(notesHtml, true), renamedActions),
              },
            }
          : {}),
      },
    });

    // The email on screen is local state as well as saved, so both copies
    // are renamed or the box keeps showing the old name.
    setMailSubject((v) => R(v));
    setMailHtml((v) => R(v, true));

    syncTaskTitles(renamedActions, actions);

  }

  // A kept recording is fetched behind a short-lived signed link rather than
  // a stored URL, so a saved meeting never carries a link that outlives access.
  async function loadAudio() {
    if (!debrief.audioPath || audioUrl) return;
    const res = await fetch("/api/meeting/transcribe-upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ action: "audio-url", path: debrief.audioPath }),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.url) setAudioUrl(json.url);
    else toast("error", json.error || "Could not open the recording");
  }

  async function deleteAudio() {
    if (!debrief.audioPath) return;
    if (
      !(await confirm({
        title: "Delete the recording?",
        message: "The audio is removed for good. The transcript and notes stay.",
        confirmLabel: "Delete recording",
        danger: true,
      }))
    )
      return;
    await fetch("/api/meeting/transcribe-upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ action: "delete-audio", path: debrief.audioPath }),
    }).catch(() => {});
    setAudioUrl("");
    save({ debrief: { ...debrief, audioPath: "" } });
  }

  // Pull the meeting's own details out of the transcript: who was there, what
  // it was for, when, how long. Saves retyping what the recording already
  // says, and only fills fields that are currently empty so it can't
  // overwrite something you typed yourself.
  async function fillSetup() {
    const source = (debrief.transcript || "").trim();
    if (!source) return;
    setFilling(true);
    try {
      const res = await fetch("/api/meeting/ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          action: "autofill",
          meeting: { title: m.title, priorTranscript: source },
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not read the setup");

      const patch: Partial<MpMeeting> = {};
      if (!m.title?.trim() && json.title) patch.title = json.title;
      if (!m.location?.trim() && json.location) patch.location = json.location;
      if (!m.date && json.date && !Number.isNaN(Date.parse(json.date))) {
        patch.date = new Date(json.date).toISOString();
      }
      if (json.durationMin > 0 && !m.duration_min) patch.duration_min = json.durationMin;
      if (!htmlToPlain(m.objectives || "").trim() && json.objectives) {
        patch.objectives = `<p>${json.objectives}</p>`;
      }
      if (!htmlToPlain(m.concerns || "").trim() && json.concerns) {
        patch.concerns = `<p>${json.concerns}</p>`;
      }
      const known = new Set((m.attendees || []).map((a) => a.name.toLowerCase()));
      const extra = (json.attendees || []).filter(
        (a: { name?: string }) => a.name && !known.has(a.name.toLowerCase()),
      );
      if (extra.length) patch.attendees = [...(m.attendees || []), ...extra];

      const n = Object.keys(patch).length;
      if (n === 0) {
        toast("success", "Setup already has everything the transcript mentions.");
      } else {
        save(patch);
        toast("success", `Filled in ${n} setup field${n === 1 ? "" : "s"} from the transcript.`);
      }
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setFilling(false);
    }
  }

  // --- recap email --------------------------------------------------------
  // Drafted from the notes that already exist, so it stays consistent with
  // what was agreed rather than being a second, divergent summary.
  async function draftRecap(guidance = "", previous = "") {
    setMailBusy(true);
    setMailPick("");
    // Taken before the request, so notes edited while it runs still count
    // as a change next time.
    const source = recapSource(notesHtml, actions);
    try {
      const res = await fetch("/api/meeting/ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          action: "recap_email",
          notes: notesHtml,
          actions: actions.filter((a) => a.selected !== false).map((a) => a.text),
          title: m.title,
          when: m.date ? new Date(m.date).toLocaleDateString() : "",
          sender: profile?.displayName || "",
          recipients: await recapRecipients(),
          guidance,
          previous,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not draft the email");
      const subject = json.subject || m.title || "Meeting recap";
      const html = json.html || plainToHtml(json.body || "");
      setMailSubject(subject);
      setMailHtml(html);
      saveRecap(subject, html, source);
    } catch (e) {
      toast("error", (e as Error).message);
      // A failed redo keeps the draft that was there; only a failed first
      // draft has nothing to show.
      if (!previous) setMailOpen(false);
    } finally {
      setMailBusy(false);
    }
  }

  // Every edit is saved with the meeting, so the draft is still there, as
  // edited, the next time the box opens.
  // `source` is set only when a draft is written, and records which notes it
  // was written from; an edit keeps the one already there.
  function saveRecap(subject: string, html: string, source?: string) {
    const d = debriefRef.current;
    save({
      debrief: { ...d, recap: { subject, html, source: source ?? d.recap?.source } },
    });
  }

  // Reopening shows the draft as you left it. Only when the notes or the
  // follow-ups have changed since it was written does it offer a new one,
  // and saying no keeps yours.
  async function openRecap() {
    setMailGuide("");
    const saved = debrief.recap;
    if (!saved?.html) {
      setMailOpen(true);
      void draftRecap();
      return;
    }
    setMailSubject(saved.subject);
    setMailHtml(saved.html);
    const stale = !!saved.source && saved.source !== recapSource(notesHtml, actions);
    if (
      stale &&
      (await confirm({
        title: "The notes changed",
        message:
          "The notes or follow-ups have changed since this email was written. Write a new draft from them? Your edited email is replaced if you do.",
        confirmLabel: "New draft",
        cancelLabel: "Keep my email",
      }))
    ) {
      setMailOpen(true);
      void draftRecap();
      return;
    }
    setMailOpen(true);
  }

  async function freshRecap() {
    const ok = await confirm({
      title: "Write a new draft?",
      message: "This one, and any changes you made to it, are replaced by a fresh draft from the notes.",
      confirmLabel: "New draft",
    });
    if (ok) void draftRecap();
  }

  /**
   * Plain text for a compose link and for redo. Same as the clipboard's plain
   * flavour, but a label sits directly on its bullets rather than a blank line
   * above them.
   */
  function mailPlain(html: string) {
    return toEmailText(html).replace(/\n\n(?=• )/g, "\n");
  }

  // Rich text first, so the bold labels and real bullet lists land in
  // Outlook or Gmail as formatting rather than typed characters.
  // Who the recap greets. Attendees when the setup lists them; otherwise the
  // person folder the meeting is filed under ("Ryan"), then the linked KOL,
  // so a one-to-one opens "Hi Ryan," instead of a bare "Hi,". The folder is
  // read here, not loaded on mount: "Email recap" is often the first thing
  // pressed, before a background load would have landed.
  async function recapRecipients(): Promise<string[]> {
    const named = (m.attendees || []).map((a) => a.name?.trim()).filter(Boolean) as string[];
    if (named.length) return named;
    if (m.person_folder_id) {
      const { data } = await supabase
        .from("mp_folders")
        .select("name")
        .eq("id", m.person_folder_id)
        .maybeSingle();
      const folder = String(data?.name || "").trim();
      if (folder) return [folder];
    }
    const kolName = kol ? `${kol.first_name || ""} ${kol.last_name || ""}`.trim() : "";
    return kolName ? [kolName] : [];
  }

  async function copyMail() {
    const html = toEmailHtml(mailHtml, "", mailSubject);
    const plain = `Subject: ${mailSubject}\n\n${mailPlain(mailHtml)}`;
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([plain], { type: "text/plain" }),
        }),
      ]);
    } catch {
      await navigator.clipboard.writeText(plain).catch(() => {});
    }
    setMailCopied(true);
    setTimeout(() => setMailCopied(false), 1800);
  }

  function openMail(where: "outlook" | "gmail" | "default") {
    // Attendees are stored by name only, so the recipient line is left for
    // the user to fill in wherever they compose.
    const to = "";
    const s = encodeURIComponent(mailSubject);
    // A compose link only carries plain text.
    const b = encodeURIComponent(mailPlain(mailHtml));
    const url =
      where === "gmail"
        ? `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to)}&su=${s}&body=${b}`
        : where === "outlook"
          ? `https://outlook.office.com/mail/deeplink/compose?to=${encodeURIComponent(to)}&subject=${s}&body=${b}`
          : `mailto:${to}?subject=${s}&body=${b}`;
    window.open(url, where === "default" ? "_self" : "_blank", "noopener");
  }

  // Adds the follow-ups at `indexes` to the global to-do list, skipping any
  // already there. Used by both the per-item button and "add all".
  async function pushActionsToTasks(indexes?: number[]) {
    if (!userId) return;
    const targets = indexes ?? actions.map((_, i) => i);
    let n = 0;
    const next = [...actions];
    for (const i of targets) {
      if (!next[i] || next[i].taskId) continue;
      const { data } = await supabase
        .from("tasks")
        .insert({
          user_id: userId,
          title: next[i].text,
          app: "meeting-prep",
          link: `/meeting-prep/${m.id}`,
          entity_label: m.title || "Meeting",
        })
        .select("id")
        .single();
      if (data) {
        next[i] = { ...next[i], taskId: data.id };
        n++;
      }
    }
    save({ debrief: { ...debrief, actions: next } });
    setPicking(false);
    setChosen(new Set());
    toast("success", n ? `${n} follow-up${n === 1 ? "" : "s"} added to your to-do list` : "Already added.");
  }

  return (
    <div className="space-y-5">
      {/* Notes are ready: say so at the top of the capture view, so nobody
          retypes a debrief that has already been written up. */}
      {view === "capture" && notesHtml.trim() !== "" && (
        <button
          type="button"
          onClick={onShowNotes}
          className="flex w-full items-center gap-3 rounded-xl border border-[var(--accent)]/40 bg-[var(--accent-soft)]/40 px-4 py-3 text-left transition hover:border-[var(--accent)]"
        >
          <CheckCircle2 size={18} className="shrink-0 text-[var(--accent)]" />
          <span className="min-w-0 flex-1 text-sm">
            <span className="font-medium text-ink">Your notes are written.</span>{" "}
            <span className="text-muted">
              {actions.length} follow-up{actions.length === 1 ? "" : "s"} pulled out.
            </span>
          </span>
          <span className="shrink-0 text-sm font-semibold text-[var(--accent)]">
            Open notes →
          </span>
        </button>
      )}

      {/* Capture: typed answers to the questions that matter + audio/paste. */}
      {view === "capture" && (
      <section className="rounded-xl border border-border bg-surface p-4 shadow-sm">
        <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold tracking-tight">
          <span className="grid h-7 w-7 place-items-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
            <MessageSquareText size={15} />
          </span>
          How did it go?
        </h2>
        <p className="mb-4 text-sm text-muted">
          Type what you remember below — a few honest sentences per box is
          plenty — and/or attach the meeting recording. I&apos;ll turn all of it
          into notes and pull out every follow-up, on the Notes tab, and
          remember it for next time you meet these people. Everything autosaves.
        </p>

        <div className="grid gap-3 sm:grid-cols-2">
          {DEBRIEF_QUESTIONS.map((q) => (
            <Textarea
              key={q.key}
              label={q.label}
              value={notes[q.key] || ""}
              onChange={(e) => setNote(q.key, e.target.value)}
              placeholder={q.placeholder}
              className="min-h-20"
            />
          ))}
        </div>

        {debrief.audioPath && (
          <div className="mt-4 rounded-lg border border-border bg-canvas/40 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 text-sm font-medium">
                <FileAudio size={14} className="text-[var(--accent)]" />
                Recording kept
              </p>
              <div className="flex gap-2">
                {!audioUrl && (
                  <Button size="sm" variant="secondary" onClick={() => void loadAudio()}>
                    Play
                  </Button>
                )}
                <button
                  onClick={() => void deleteAudio()}
                  className="rounded p-1 text-muted transition hover:text-red-600"
                  aria-label="Delete the recording"
                  title="Delete the recording"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
            {audioUrl && (
              <audio controls src={audioUrl} className="mt-2 w-full" preload="none" />
            )}
          </div>
        )}

        <div className="mt-4 rounded-lg border border-border bg-canvas/40 p-3">
          <p className="mb-2 flex items-center gap-1.5 text-sm font-medium text-ink">
            <FileAudio size={14} className="text-[var(--accent)]" />
            Recording or raw notes (optional)
          </p>
          {(debrief.transcript || "").trim() ? (
            <div className="flex items-center gap-2">
              <details className="min-w-0 flex-1">
                <summary className="cursor-pointer text-xs font-medium text-[var(--accent)]">
                  Transcript attached ({(debrief.transcript || "").length.toLocaleString()} chars) — view
                </summary>
                <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap text-xs text-muted">
                  {debrief.transcript}
                </p>
              </details>
              <button
                className="shrink-0 rounded p-1 text-muted hover:text-red-600"
                aria-label="Remove transcript"
                onClick={async () => {
                  if (
                    await confirm({
                      title: "Delete the transcript?",
                      message:
                        "The recording it came from was already deleted, so this cannot be recovered. You will also lose the ability to redo the notes from it.",
                      confirmLabel: "Delete transcript",
                      danger: true,
                    })
                  ) {
                    save({ debrief: { ...debrief, transcript: "" } });
                  }
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ) : (
            <TranscriptCapture
              onTranscript={(text) => save({ debrief: { ...debrief, transcript: text } })}
            />
          )}
        </div>

        <div className="mt-4 flex items-center justify-end gap-3">
          {!hasMaterial && (
            <p className="text-xs text-muted">
              Answer at least one question or attach a recording first.
            </p>
          )}
          <Button
            disabled={!hasMaterial || busy}
            onClick={() =>
              (debrief.transcript || "").trim()
                ? setRedoOpen(true)
                : void analyze()
            }
          >
            <Sparkles size={15} />
            {busy
              ? "Writing the notes…"
              : notesHtml
                ? "Redo the notes"
                : "Write up the notes"}
          </Button>
        </div>
      </section>
      )}

      {/* Asked for the notes before there are any. */}
      {view === "notes" && !busy && notesHtml.trim() === "" && (
        <section className="rounded-xl border border-dashed border-border bg-surface p-8 text-center">
          <p className="text-sm font-medium text-ink">No notes yet</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-muted">
            Answer a question or two about how it went, or attach the
            recording, and the notes get written here.
          </p>
          <Button className="mt-4" onClick={onShowCapture}>
            Go to Debrief
          </Button>
        </section>
      )}

      {/* The first write-up: nothing to show yet but the progress. */}
      {view === "notes" && busy && notesHtml.trim() === "" && (
        <section className="rounded-xl border border-border bg-surface p-5 shadow-sm">
          <div className="flex items-center gap-3">
            <p className="flex flex-1 items-center gap-2 text-sm font-medium">
              <Sparkles size={15} className="animate-pulse text-[var(--accent)]" />
              Writing up your notes and follow-ups
            </p>
            <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-[var(--accent)]">
              {pct}%
            </span>
          </div>
          <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-canvas">
            <div
              className="h-full rounded-full bg-[var(--accent)] transition-all duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>
        </section>
      )}

      {view === "notes" && notesHtml.trim() !== "" && (
        <>
          <section className="rounded-xl border border-border bg-surface p-4 shadow-sm">
            {/* Two kinds of button, kept apart: taking the notes somewhere
                (filled), and changing them (plain text). All eight used to sit
                in one undifferentiated row of identical grey buttons. */}
            <div className="mb-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold tracking-tight text-ink">Notes</h2>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" onClick={() => void copyNotes()}>
                    <Copy size={14} /> {copied ? "Copied" : "Copy all"}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setOneNoteOpen(true)}
                    title="Put these notes at the top of a OneNote page"
                  >
                    <NotebookPen size={14} /> To OneNote
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => void openRecap()}>
                    <Mail size={14} /> Email recap
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-x-1 gap-y-1 text-xs">
                <span className="mr-1 text-muted">Edits save as you type.</span>
                <button
                  type="button"
                  onClick={() => openRenameFor("")}
                  className="flex items-center gap-1 rounded px-1.5 py-1 font-medium text-[var(--accent)] transition hover:bg-canvas"
                  title="Change a word or phrase everywhere in this meeting"
                >
                  <Replace size={12} /> Replace a word
                </button>
                {(debrief.transcript || "").trim() && (
                  <button
                    type="button"
                    disabled={filling}
                    onClick={() => void fillSetup()}
                    className="flex items-center gap-1 rounded px-1.5 py-1 font-medium text-[var(--accent)] transition hover:bg-canvas disabled:opacity-60"
                    title="Read attendees, date, objectives and concerns out of the transcript"
                  >
                    <Wand2 size={12} /> {filling ? "Reading…" : "Fill in Setup from this"}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    (debrief.transcript || "").trim() ? setRedoOpen(true) : void analyze()
                  }
                  className="flex items-center gap-1 rounded px-1.5 py-1 font-medium text-[var(--accent)] transition hover:bg-canvas disabled:opacity-60"
                >
                  <Sparkles size={12} /> {busy ? "Working…" : "Redo the notes"}
                </button>
                {undoNotes !== null && (
                  <button
                    type="button"
                    onClick={() => {
                      save({ debrief: { ...debrief, notesHtml: undoNotes } });
                      setUndoNotes(null);
                    }}
                    className="flex items-center gap-1 rounded px-1.5 py-1 font-medium text-[var(--accent)] transition hover:bg-canvas"
                  >
                    <Undo2 size={12} /> Undo shorten
                  </button>
                )}
              </div>
              <p className="text-[11px] text-muted">
                Select any words to replace them everywhere, or select inside a
                bullet to shorten it.
              </p>
            </div>

            {/* One document, not a stack of cards: these get pasted whole
                into OneNote, and separate blocks can't be. Top-level bullets
                are the topics; everything nests beneath them. */}
            {!busy && (
              <WhoIsWho
                labels={unnamedLabels(notesHtml, ...actions.map((a) => a.text))}
                targetRef={notesRef}
                watch={notesHtml}
                clues={(label) =>
                  speakerClues(label, {
                    transcript: debrief.transcript,
                    notesHtml,
                    actions: actions.map((a) => a.text),
                  })
                }
                people={attendeeNames}
                onApply={(a) => void assignSpeakers(a)}
              />
            )}
            {busy && (
              <div className="mb-3 rounded-lg border border-border bg-canvas p-4">
                <div className="flex items-center gap-3">
                  <p className="flex flex-1 items-center gap-2 text-sm font-medium">
                    <Sparkles size={15} className="animate-pulse text-[var(--accent)]" />
                    Rewriting your notes
                  </p>
                  <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-[var(--accent)]">
                    {pct}%
                  </span>
                </div>
                <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-surface">
                  <div
                    className="h-full rounded-full bg-[var(--accent)] transition-all duration-300"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            )}

            <div
              ref={notesRef}
              className="relative"
              onMouseUp={onNotesSelect}
              onKeyUp={onNotesSelect}
            >
              {pick && (pick.text || pickLi) && (
                <div
                  onMouseDown={(e) => e.preventDefault()}
                  style={{ top: pick.top, left: pick.left }}
                  className="absolute z-20 flex items-center gap-1 rounded-lg border border-border bg-surface p-1 shadow-lg"
                >
                  {pick.text && (
                    <button
                      type="button"
                      onClick={() => openRenameFor(pick.text)}
                      className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition hover:bg-canvas"
                    >
                      <Replace size={12} /> Replace &ldquo;{pick.text.slice(0, 20)}
                      {pick.text.length > 20 ? "…" : ""}&rdquo;
                    </button>
                  )}
                  {pickLi && (
                    <button
                      type="button"
                      disabled={simplifying}
                      onClick={() => void simplifyBullet()}
                      className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition hover:bg-canvas disabled:opacity-60"
                      title="Shorten this bullet and everything under it"
                    >
                      <Minimize2 size={12} /> {simplifying ? "Shortening…" : "Too detailed"}
                    </button>
                  )}
                </div>
              )}
              <div
                onBlur={() => {
                  // Tidy on blur, never mid-keystroke: collapsing an empty
                  // bullet while the caret is in it would move the caret.
                  const cleaned = cleanNotesHtml(notesHtml);
                  if (cleaned !== notesHtml) {
                    save({ debrief: { ...debrief, notesHtml: cleaned } });
                  }
                }}
              >
                <RichText
                  value={notesHtml}
                  onChange={(html) =>
                    save({ debrief: { ...debrief, notesHtml: html } })
                  }
                  minHeight="min-h-64"
                />
              </div>
            </div>
          </section>

          <MentionedPeople
            notesHtml={notesHtml}
            userId={userId}
            linkedKolId={m.kol_id}
            onLinkKol={(kolId) => save({ kol_id: kolId })}
          />

          <section className="rounded-xl border border-border bg-surface p-4 shadow-sm">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold tracking-tight text-ink">
                Follow-ups <span className="font-normal text-muted">({actions.length})</span>
              </h2>
              {/* Default is one Add per item plus Add all. Tick boxes only
                  appear if you ask for them, because most of the time you
                  either want one or you want the lot. */}
              <div className="flex flex-wrap gap-2">
                {pendingCount > 0 &&
                  (picking ? (
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setPicking(false);
                          setChosen(new Set());
                        }}
                      >
                        Cancel
                      </Button>
                      <Button
                        size="sm"
                        disabled={chosen.size === 0}
                        onClick={() => void pushActionsToTasks([...chosen])}
                      >
                        <ListTodo size={14} /> Add {chosen.size} selected
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setPicking(true);
                          setChosen(new Set(pendingIndexes));
                        }}
                      >
                        Choose some
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void pushActionsToTasks(pendingIndexes)}
                      >
                        <ListTodo size={14} /> Add all to to-do list
                      </Button>
                    </>
                  ))}
              </div>
            </div>
            {actions.length === 0 ? (
              <p className="text-sm text-muted">No follow-ups detected.</p>
            ) : (
              <div ref={followUpsRef} className="relative">
              {fieldPick && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => openRenameFor(fieldPick.text)}
                  style={{ top: fieldPick.top, left: fieldPick.left }}
                  className="absolute z-20 flex items-center gap-1 rounded-lg border border-border bg-surface px-2 py-1 text-xs font-medium shadow-lg transition hover:bg-canvas"
                >
                  <Replace size={12} /> Replace &ldquo;{fieldPick.text.slice(0, 20)}
                  {fieldPick.text.length > 20 ? "…" : ""}&rdquo;
                </button>
              )}
              <ul className="mt-2 space-y-1">
                {actions.map((a, i) => (
                  <li key={i} className="flex items-start gap-2">
                    {picking && !a.taskId && (
                      <input
                        type="checkbox"
                        checked={chosen.has(i)}
                        onChange={(e) =>
                          setChosen((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(i);
                            else next.delete(i);
                            return next;
                          })
                        }
                        className="mt-1 h-4 w-4 shrink-0 accent-[var(--accent)]"
                        aria-label={`Include: ${a.text}`}
                      />
                    )}
                    <GrowingText
                      value={a.text}
                      onChange={(e) => patchAction(i, e.target.value)}
                      onSelect={(e) => onFollowUpSelect(e.currentTarget)}
                      onBlur={(e) => {
                        setFieldPick(null);
                        const text = e.currentTarget.value.trim();
                        // Emptied is deleted, the way clearing a bullet in the
                        // notes removes it.
                        if (!text) removeAction(i);
                        else if (a.taskId)
                          void supabase.from("tasks").update({ title: text }).eq("id", a.taskId);
                      }}
                      aria-label="Follow-up wording"
                      className="min-w-0 flex-1 resize-none overflow-hidden rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-sm leading-relaxed outline-none transition hover:border-border focus:border-[var(--accent)] focus:bg-canvas"
                    />
                    {a.taskId ? (
                      <span className="mt-1 flex shrink-0 items-center gap-1 text-[11px] font-medium text-emerald-700">
                        <CheckCircle2 size={12} /> On your list
                      </span>
                    ) : (
                      !picking && (
                        <button
                          onClick={() => void pushActionsToTasks([i])}
                          className="mt-1 flex shrink-0 items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-[11px] font-medium text-muted transition hover:border-[var(--accent)] hover:text-[var(--accent)]"
                          title="Add this one to your to-do list"
                        >
                          <ListTodo size={11} /> Add
                        </button>
                      )
                    )}
                    {!picking && (
                      <button
                        onClick={() => removeAction(i)}
                        className="mt-1 shrink-0 rounded p-0.5 text-muted transition hover:text-red-600"
                        aria-label={`Delete ${a.text}`}
                        title="Remove this follow-up"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              </div>
            )}
          </section>
        </>
      )}

      <Modal
        open={mailOpen}
        onClose={() => setMailOpen(false)}
        title="Email recap"
        size="lg"
      >
        <div className="space-y-3">
          {mailBusy ? (
            <p className="flex items-center gap-2 py-8 text-sm text-muted">
              <Sparkles size={15} className="animate-pulse text-[var(--accent)]" />
              Drafting the recap…
            </p>
          ) : (
            <>
              <p className="text-sm text-muted">
                A friendly follow-up from you to the people you met. Edit it
                here, or tell it what to change below. Changes save as you type.
              </p>
              <Input
                label="Subject"
                value={mailSubject}
                onChange={(e) => {
                  setMailSubject(e.target.value);
                  saveRecap(e.target.value, mailHtml);
                }}
              />
              <div>
                <p className="mb-1 text-sm font-medium text-ink">Message</p>
                <div
                  onMouseUp={() => setMailPick(selectedInPage())}
                  onKeyUp={() => setMailPick(selectedInPage())}
                >
                  <RichText
                    value={mailHtml}
                    onChange={(html) => {
                      setMailHtml(html);
                      saveRecap(mailSubject, html);
                    }}
                    minHeight="min-h-72"
                    onCopy={(e) => {
                      // Ctrl+C on a selection goes through the same mail
                      // formatting as the Copy button.
                      const selection = window.getSelection();
                      if (!selection || selection.rangeCount === 0 || selection.isCollapsed)
                        return;
                      const container = document.createElement("div");
                      container.appendChild(selection.getRangeAt(0).cloneContents());
                      e.preventDefault();
                      e.clipboardData.setData("text/html", toEmailHtml(container.innerHTML));
                      e.clipboardData.setData("text/plain", mailPlain(container.innerHTML));
                    }}
                  />
                </div>
              </div>
              {mailPick && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => openRenameFor(mailPick)}
                  className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs font-medium transition hover:bg-canvas"
                >
                  <Replace size={12} /> Replace &ldquo;{mailPick.slice(0, 24)}
                  {mailPick.length > 24 ? "…" : ""}&rdquo; everywhere
                </button>
              )}
              <form
                className="flex items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (mailGuide.trim()) void draftRecap(mailGuide.trim(), mailPlain(mailHtml));
                }}
              >
                <div className="min-w-0 flex-1">
                  <Input
                    label="What should change?"
                    value={mailGuide}
                    onChange={(e) => setMailGuide(e.target.value)}
                    placeholder="Only the Utah trip and next steps, keep it short"
                  />
                </div>
                <Button type="submit" variant="secondary" disabled={!mailGuide.trim()}>
                  <Sparkles size={14} /> Redo
                </Button>
              </form>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" size="sm" onClick={() => void copyMail()}>
                    <Copy size={14} /> {mailCopied ? "Copied" : "Copy"}
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => void freshRecap()}>
                    <RotateCcw size={14} /> New draft
                  </Button>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" size="sm" onClick={() => openMail("outlook")}>
                    Open in Outlook
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => openMail("gmail")}>
                    Open in Gmail
                  </Button>
                  <Button size="sm" onClick={() => openMail("default")}>
                    <Mail size={14} /> Mail app
                  </Button>
                </div>
              </div>
              <p className="text-[11px] text-muted">
                Copy keeps the bold and bullet lists. The Outlook, Gmail and
                Mail app buttons can only carry plain text, and a long recap can
                arrive cut short, so for the formatted version use Copy and
                paste it into the message.
              </p>
            </>
          )}
        </div>
      </Modal>

      {/* Handed a reader rather than the text: the notes are edited right up to
          the moment this is pressed, so anything captured earlier is a snapshot
          of the wrong version — and reading them here, during render, would
          mean touching the editor ref mid-render. */}
      <SendToOneNote
        open={oneNoteOpen}
        onClose={() => setOneNoteOpen(false)}
        getNotes={notesForExport}
      />

      <ReplaceModal
        open={findOpen}
        onClose={() => setFindOpen(false)}
        initialWhat={findWhat}
        where="this meeting: the notes, the follow-ups, the title and setup, the saved transcript and any email drafted here"
        describeMatches={(w) =>
          `${countMatchesInHtml(notesHtml, w)} in the notes, ${
            actions.filter((a) => countMatchesInHtml(a.text, w)).length
          } follow-up(s). Whole words only, so replacing “Zach” leaves “Zachary” alone.`
        }
        spellings={spellings}
        onApply={replaceEverywhere}
        onForget={(w) => {
          forget(w).catch((e: Error) => toast("error", e.message));
        }}
      />

      <Modal
        open={redoOpen}
        onClose={() => setRedoOpen(false)}
        title="Redo the notes"
        size="md"
      >
        <div className="space-y-3">
          <p className="text-sm text-muted">
            Re-runs the notes and follow-ups from the saved transcript — no
            need to upload anything again. It always uses the current version,
            so this is how you pick up any improvement to how notes are
            written. The existing notes and follow-ups are replaced. Words you
            replaced are put back, and so are spellings you have taught it.
          </p>

          {notesText && (
            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg bg-canvas p-3 text-xs">
              <input
                type="checkbox"
                checked={emphasizeNotes}
                onChange={(e) => setEmphasizeNotes(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 accent-[var(--accent)]"
              />
              <span>
                <span className="font-medium">
                  Treat my typed answers as the priority
                </span>
                <span className="mt-0.5 block text-muted">
                  What you wrote in the questions above leads its topic and is
                  never dropped. Untick to weigh it the same as the transcript.
                </span>
              </span>
            </label>
          )}

          {detected.length <= 1 && (
            <p className="rounded-lg bg-canvas p-3 text-xs text-muted">
              This transcript has no speaker labels, so there is nobody to name
              here — it was transcribed as one stream and the notes will stay
              impersonal rather than guess who said what. Recordings made from
              now on separate the voices. To put a real name on something like
              &ldquo;the manager&rdquo;, select it in the notes and use Replace.
            </p>
          )}

          {detected.length > 1 && (
            <div className="rounded-lg border border-border p-3">
              <p className="text-sm font-medium">Who is who?</p>
              <p className="mt-0.5 text-xs text-muted">
                These labels appear in the transcript. Correcting them here
                fixes attribution for good — the names are written into the
                transcript, not guessed from context.
              </p>
              <datalist id="omni-attendees">
                {attendeeNames.map((n) => (
                  <option key={n} value={n} />
                ))}
              </datalist>
              <div className="mt-3 space-y-2">
                {detected.map((label) => (
                  <div key={label} className="flex items-start gap-2">
                    <span className="mt-2 w-24 shrink-0 truncate text-xs font-semibold" title={label}>
                      {label}
                    </span>
                    <div className="min-w-0 flex-1">
                      <input
                        value={renames[label] ?? ""}
                        onChange={(e) =>
                          setRenames((r) => ({ ...r, [label]: e.target.value }))
                        }
                        list="omni-attendees"
                        placeholder={
                          attendeeNames.length
                            ? "Pick or type a name"
                            : "Correct name (leave blank to keep)"
                        }
                        className="w-full rounded-md border border-border bg-canvas px-2 py-1.5 text-sm outline-none transition focus:border-[var(--accent)]"
                      />
                      {sampleFor(label) && (
                        <p className="mt-1 truncate text-[11px] italic text-muted">
                          &ldquo;{sampleFor(label)}…&rdquo;
                        </p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setRedoOpen(false)}>
              Cancel
            </Button>
            <Button disabled={busy} onClick={() => void redo()}>
              <Sparkles size={15} /> {busy ? "Working…" : "Redo notes"}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Territory logging: once there is something to log. */}
      {view === "notes" && notesHtml.trim() !== "" && m.kol_id && kol && (
        <TerritoryLogCard m={m} save={save} userId={userId} kolName={`${kol.first_name} ${kol.last_name}`} />
      )}
    </div>
  );
}

function TerritoryLogCard({
  m,
  save,
  userId,
  kolName,
}: {
  m: MpMeeting;
  save: (p: Partial<MpMeeting>) => void;
  userId: string | null;
  kolName: string;
}) {
  const toast = useToast();
  const [date, setDate] = useState(() => toLocalInput(m.date));
  const [method, setMethod] = useState(
    m.format === "video_call" ? "video_call" : m.format === "phone" ? "phone" : "in_person",
  );
  // Prefill from the debrief so the territory record starts complete.
  const [discussed, setDiscussed] = useState(() =>
    m.debrief?.summary
      ? `<p>${m.debrief.summary.replace(/\n/g, "<br>")}</p>`
      : "",
  );
  const [missed, setMissed] = useState("");
  const [followUps, setFollowUps] = useState(() =>
    m.debrief?.actions?.length
      ? `<ul>${m.debrief.actions.map((a) => `<li>${a.text}</li>`).join("")}</ul>`
      : "",
  );
  const [reminder, setReminder] = useState<DueDatePreset | "none">("1_month");
  const [logging, setLogging] = useState(false);

  if (m.territory_logged) {
    return (
      <section className="flex items-center gap-3 rounded-xl border border-teal-200 bg-teal-50 p-4">
        <CheckCircle2 size={18} className="text-teal-600" />
        <p className="text-sm text-teal-800">
          Logged to Territory Planning as a completed meeting with {kolName}.
        </p>
      </section>
    );
  }

  return (
    <section className="rounded-xl border border-teal-300/60 bg-surface p-4 shadow-sm">
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-teal-700">
        <MapPin size={14} /> Log to Territory Planning
      </h2>
      <p className="mb-3 text-sm text-muted">
        Records this as a completed meeting with <b>{kolName}</b> — cycle,
        meeting history, and future AI prep all pick it up. Same fields
        Territory asks for.
      </p>
      <div className="mb-3 grid grid-cols-2 gap-3">
        <Input
          label="Date & time"
          type="datetime-local"
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
        <Select label="Method" value={method} onChange={(e) => setMethod(e.target.value)}>
          <option value="in_person">In person</option>
          <option value="video_call">Video call</option>
          <option value="phone">Phone</option>
        </Select>
      </div>
      <div className="space-y-3">
        <div>
          <p className="mb-1.5 text-sm font-medium text-ink">Topics discussed</p>
          <RichText value={discussed} onChange={setDiscussed} minHeight="min-h-20" />
        </div>
        <div>
          <p className="mb-1.5 text-sm font-medium text-ink">Topics missed / to revisit</p>
          <RichText value={missed} onChange={setMissed} minHeight="min-h-16" />
        </div>
        <div>
          <p className="mb-1.5 text-sm font-medium text-ink">Follow-up actions</p>
          <RichText value={followUps} onChange={setFollowUps} minHeight="min-h-16" />
        </div>
        <Select
          label="Create a follow-up reminder?"
          value={reminder}
          onChange={(e) => setReminder(e.target.value as DueDatePreset | "none")}
        >
          <option value="none">No reminder</option>
          <option value="1_week">In 1 week</option>
          <option value="1_month">In 1 month</option>
          <option value="3_months">In 3 months</option>
        </Select>
      </div>
      <div className="mt-4 flex justify-end">
        <Button
          disabled={logging || !userId || !date}
          onClick={async () => {
            if (!userId || !m.kol_id) return;
            setLogging(true);
            try {
              await logMeetingToTerritory({
                kolId: m.kol_id,
                userId,
                dateISO: new Date(date).toISOString(),
                method,
                topicsDiscussed: discussed,
                topicsMissed: missed,
                followUpActions: followUps,
                reminder,
              });
              save({ territory_logged: true });
              toast("success", "Meeting logged to Territory Planning");
            } catch (e) {
              toast("error", (e as Error).message);
            } finally {
              setLogging(false);
            }
          }}
        >
          {logging ? "Logging…" : "Complete & log meeting"}
        </Button>
      </div>
    </section>
  );
}
