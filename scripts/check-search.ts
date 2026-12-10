// Meeting Prep search (src/lib/meetingprep/search.ts): finds what was said in a
// transcript or written in the notes, needs every word, ignores case/accents,
// and marks the matched words. No network.
//
//   npx -y tsx scripts/check-search.ts

import { highlightRuns, htmlToLines, parseTerms, searchMeetings } from "../src/lib/meetingprep/search";
import type { MpMeeting } from "../src/lib/meetingprep/types";

let failed = 0;
const ok = (cond: boolean, what: string) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${what}`);
  if (!cond) failed++;
};

const mk = (id: string, p: Partial<MpMeeting>): MpMeeting =>
  ({ id, title: id, topic: "", attendees: [], explain: "", debrief: {}, updated_at: "2026-01-01", ...p }) as MpMeeting;

const meetings = [
  mk("a", {
    title: "Dr. Pérez check-in",
    debrief: {
      transcript: "Speaker A: Formulary review is in March.\nSpeaker B: We need the prior auth data.\nSpeaker A: " + "filler ".repeat(60) + "the budget freeze ends in Q3 " + "filler ".repeat(40),
    },
  }),
  mk("b", {
    title: "Exec review",
    held_at: "2026-11-01",
    debrief: {
      notesHtml: "<ul><li>Budget &amp; headcount<ul><li>Freeze lifted for <b>Q3</b></li></ul></li></ul>",
      actions: [{ text: "Send formulary deck", done: false }],
    },
  }),
  mk("c", { title: "Unrelated", debrief: { transcript: "Nothing here." } }),
];

ok(JSON.stringify(parseTerms('budget "prior auth"')) === '["budget","prior auth"]', "quoted phrase stays one term");
ok(JSON.stringify(htmlToLines("<ul><li>A &amp; B</li><li>C<br>D</li></ul>")) === '["A & B","C","D"]', "notes HTML to lines");

let hits = searchMeetings(meetings, "formulary");
ok(hits.map((h) => h.meeting.id).sort().join() === "a,b", "word found in transcript and in follow-ups");
ok(hits.find((h) => h.meeting.id === "b")?.snippets[0].field === "Follow-ups", "follow-up labelled");

hits = searchMeetings(meetings, "budget freeze");
ok(hits.length === 2, "words on different lines of one meeting still match");
const long = hits.find((h) => h.meeting.id === "a")!.snippets[0].text;
ok(long.length < 240 && long.includes("budget freeze") && long.startsWith("…"), "long transcript line clipped around the match");

ok(searchMeetings(meetings, '"prior auth"').map((h) => h.meeting.id).join() === "a", "phrase search");
ok(searchMeetings(meetings, "perez")[0]?.meeting.id === "a" && searchMeetings(meetings, "perez")[0].tab === "Setup", "accent-insensitive title match opens Setup");
{
  const q3 = searchMeetings(meetings, "q3");
  ok(q3.find((h) => h.meeting.id === "b")?.tab === "Notes", "match in the notes opens Notes");
  ok(q3.find((h) => h.meeting.id === "a")?.tab === "Debrief", "match only in the transcript opens Debrief");
  ok(searchMeetings(meetings, "formulary").find((h) => h.meeting.id === "b")?.tab === "Notes", "match in a follow-up opens Notes");
}
ok(searchMeetings(meetings, "budget zebra").length === 0, "every word required");
ok(searchMeetings(meetings, "   ").length === 0, "blank query finds nothing");

const runs = highlightRuns("Dr. Pérez said budget", parseTerms("perez BUDGET"));
ok(runs.filter((r) => r.hit).map((r) => r.text).join("|") === "Pérez|budget", "highlights keep original text");

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
