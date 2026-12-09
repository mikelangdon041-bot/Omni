// The PC route for the Outlook tools. SERVER ONLY.
//
// Each tool call becomes a row in mcp_pc_jobs. The Omni bridge on the user's
// PC (public/outlook/omni-bridge.ps1) polls for it, does the work in classic
// Outlook, and writes the answer back. This side validates the arguments,
// turns every time into UTC, waits for the answer, deletes the row, and writes
// the plain-text reply.
//
// Why: Outlook on the PC is already signed in to the work mailbox, so nothing
// here needs Microsoft Graph or an Entra app, and nothing needs tenant consent.
//
// Rules shared with the Graph route: plain text out, an id on every item, no
// message content in logs, and send_mail sends existing drafts only. One
// difference: classic Outlook has no per-item web links, so items carry their
// Outlook id instead.

import { createAdminClient } from "@/lib/supabase/admin";
import { after } from "next/server";
import { findGmail, restoreGmail, sweepAll, type Found } from "@/lib/gmail";
import { sha256 } from "./crypto";
import { ToolError } from "./errors";
import { checkTimeZone, fmtDateTime, fmtDay, fmtTime, parseWhen } from "./time";
import { bodyHtml, bool, recipients, str, tidyText, type Recipient } from "./tools";

type Args = Record<string, unknown>;
type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

/** How recent the bridge's last check-in must be to count as online. It polls every ~1.5 s. */
const ONLINE_MS = 20_000;
/** The bridge expires queued jobs at 40 s (mcp_bridge_poll), so give up a little later. */
const QUEUE_WAIT_MS = 42_000;
/** Once the PC has claimed a job, how long to wait for it to finish. */
const RUN_WAIT_MS = 52_000;

const addr = (list?: Recipient[]) => (list || []).map((r) => r.emailAddress);

// -------------------------------------------------------- argument shaping

function shape(name: string, args: Args): Args {
  switch (name) {
    case "list_events": {
      const tz = checkTimeZone(str(args, "timezone"));
      const startIn = str(args, "start");
      const endIn = str(args, "end");
      if (!startIn || !endIn) throw new ToolError("start and end are required (ISO 8601)");
      const start = parseWhen(startIn, tz);
      const end = parseWhen(endIn, tz, true);
      if (end <= start) throw new ToolError("end must be after start");
      if (end.getTime() - start.getTime() > 62 * 86400_000) throw new ToolError("Ask for at most 62 days at a time");
      return { start_utc: start.toISOString(), end_utc: end.toISOString() };
    }
    case "search_mail": {
      const tz = checkTimeZone(str(args, "timezone"));
      const since = str(args, "since");
      const limitRaw = args.limit === undefined ? 25 : Number(args.limit);
      if (!Number.isFinite(limitRaw) || limitRaw < 1) throw new ToolError("limit must be a positive number");
      return {
        query: str(args, "query") || "",
        since_utc: since ? parseWhen(since, tz).toISOString() : "",
        folder: str(args, "folder") || "",
        unread_only: bool(args, "unread_only") ?? false,
        limit: Math.min(50, Math.floor(limitRaw)),
      };
    }
    case "get_thread": {
      const id = str(args, "id");
      if (!id) throw new ToolError("id is required (a message id from search_mail)");
      return { id };
    }
    case "create_draft": {
      const replyTo = str(args, "reply_to_id") || "";
      const to = recipients(args, "to");
      if (!replyTo && !to?.length) throw new ToolError("to is required for a new email (or pass reply_to_id to reply)");
      return {
        to: addr(to),
        cc: addr(recipients(args, "cc")),
        to_set: !!to,
        cc_set: !!recipients(args, "cc"),
        subject: str(args, "subject") || "",
        html: bodyHtml(args) ?? "",
        reply_to_id: replyTo,
        reply_all: bool(args, "reply_all") ?? true,
      };
    }
    case "send_mail": {
      const id = str(args, "draft_id");
      if (!id) throw new ToolError("draft_id is required — make one with create_draft first");
      return { draft_id: id };
    }
    case "create_event": {
      const tz = checkTimeZone(str(args, "timezone"));
      const subject = str(args, "subject");
      const startIn = str(args, "start");
      const endIn = str(args, "end");
      if (!subject) throw new ToolError("subject is required");
      if (!startIn || !endIn) throw new ToolError("start and end are required (ISO 8601)");
      const start = parseWhen(startIn, tz);
      const end = parseWhen(endIn, tz);
      if (end <= start) throw new ToolError("end must be after start");
      const body = typeof args.body === "string" ? args.body : "";
      const isHtml = str(args, "body_type") === "html";
      return {
        subject,
        start_utc: start.toISOString(),
        end_utc: end.toISOString(),
        attendees: addr(recipients(args, "attendees")),
        location: str(args, "location") || "",
        // Appointment bodies are plain text in Outlook's object model.
        body: isHtml ? body.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<[^>]+>/g, "").trim() : body,
        teams_meeting: bool(args, "teams_meeting") ?? false,
      };
    }
    default:
      throw new ToolError(`Unknown tool: ${name}`);
  }
}

// ------------------------------------------------------------- the relay

function ago(ms: number): string {
  const m = Math.round(ms / 60000);
  if (m < 1) return "under a minute ago";
  if (m < 120) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}

export async function relay(userId: string, tool: string, args: Args): Promise<Record<string, unknown>> {
  const admin = createAdminClient();

  const { data: bridge } = await admin
    .from("outlook_bridges")
    .select("last_seen,last_note")
    .eq("user_id", userId)
    .maybeSingle();
  if (!bridge) {
    throw new ToolError("No PC is set up to answer for Outlook yet. Install the Omni bridge on the PC where Outlook runs.");
  }
  const seen = bridge.last_seen ? Date.now() - new Date(bridge.last_seen).getTime() : Infinity;
  if (seen > ONLINE_MS) {
    throw new ToolError(
      `The PC with Outlook isn't answering (last check-in ${bridge.last_seen ? ago(seen) : "never"}). It needs to be on and signed in to Windows; the Omni bridge starts on its own at sign-in.`,
    );
  }
  if (bridge.last_note && bridge.last_note !== "ok") {
    // e.g. "Outlook isn't open and couldn't be started". Still try: the job may start it.
  }

  // Sweep leftovers (a crashed wait, an answer nobody read).
  await admin.from("mcp_pc_jobs").delete().lt("created_at", new Date(Date.now() - 10 * 60_000).toISOString());

  const { data: job, error } = await admin
    .from("mcp_pc_jobs")
    .insert({ user_id: userId, tool, args })
    .select("id")
    .single();
  if (error || !job) throw new Error(`queue insert failed: ${error?.code || "unknown"}`);

  const started = Date.now();
  let claimed = false;
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, 350));
      const { data: row } = await admin
        .from("mcp_pc_jobs")
        .select("status,result")
        .eq("id", job.id)
        .maybeSingle();
      if (!row) throw new ToolError("The request disappeared before the PC answered. Try again.");
      if (row.status === "done") return (row.result as Record<string, unknown>) || {};
      if (row.status === "error") {
        const msg = (row.result as { error?: string } | null)?.error || "Outlook reported an error";
        throw new ToolError(`Outlook on the PC said: ${msg}`);
      }
      if (row.status === "expired") throw new ToolError("The PC didn't pick the request up in time. Try again.");
      if (row.status === "running") claimed = true;
      const waited = Date.now() - started;
      if (!claimed && waited > QUEUE_WAIT_MS) {
        // Only expire it if the PC still hasn't taken it, so a send can't run after we've said it failed.
        const { data: gone } = await admin
          .from("mcp_pc_jobs")
          .update({ status: "expired" })
          .eq("id", job.id)
          .eq("status", "queued")
          .select("id");
        if (gone?.length) throw new ToolError("The PC didn't pick the request up in time. Try again.");
        claimed = true;
      }
      if (claimed && waited > RUN_WAIT_MS) {
        throw new ToolError(
          tool === "send_mail"
            ? "Outlook is still working on it. It may still send: check Sent Items before trying again."
            : "Outlook on the PC is taking too long. Try again, or narrow the request.",
        );
      }
    }
  } finally {
    // The answer has been read (or abandoned); the content should not linger.
    if (!claimed || Date.now() - started <= RUN_WAIT_MS) await admin.from("mcp_pc_jobs").delete().eq("id", job.id);
  }
}

// ------------------------------------------------------------- formatting

interface PcEvent {
  id: string;
  subject?: string;
  start_utc: string;
  end_utc: string;
  all_day?: boolean;
  location?: string;
  organizer?: string;
  is_organizer?: boolean;
  attendees?: number;
  response?: string;
  busy?: string;
  cancelled?: boolean;
  teams_url?: string;
}

function fmtEvents(data: { events?: PcEvent[]; truncated?: boolean }, args: Args, tz: string): string {
  const start = new Date(String(args.start_utc));
  const end = new Date(String(args.end_utc));
  const events = data.events || [];
  const range = `${fmtDay(start, tz)} – ${fmtDay(new Date(end.getTime() - 1), tz)} (${tz})`;
  if (!events.length) return `No events ${range}.`;
  const lines = [`${events.length} event${events.length === 1 ? "" : "s"}, ${range}${data.truncated ? " — more exist; narrow the range" : ""}`, ""];
  let lastDay = "";
  for (const e of events) {
    const s = new Date(e.start_utc);
    const en = new Date(e.end_utc);
    const day = fmtDay(s, tz);
    if (day !== lastDay) {
      lines.push(`## ${day}`);
      lastDay = day;
    }
    const when = e.all_day ? "All day" : `${fmtTime(s, tz)} – ${fmtTime(en, tz)}`;
    const flags = [e.cancelled ? "CANCELLED" : "", e.busy && e.busy !== "busy" ? e.busy : ""].filter(Boolean);
    lines.push(`${when}  ${e.subject || "(no subject)"}${flags.length ? `  [${flags.join(", ")}]` : ""}`);
    const detail: string[] = [];
    if (e.location) detail.push(`Where: ${e.location}`);
    if (e.is_organizer) detail.push("You organize");
    else if (e.organizer) detail.push(`Organizer: ${e.organizer}`);
    if (e.attendees) detail.push(`${e.attendees} attendee${e.attendees === 1 ? "" : "s"}`);
    if (e.response && !["none", "organizer"].includes(e.response)) detail.push(`You: ${e.response}`);
    if (detail.length) lines.push(`  ${detail.join(" · ")}`);
    if (e.teams_url) lines.push(`  Teams: ${e.teams_url}`);
    lines.push(`  id: ${e.id}`);
  }
  return lines.join("\n");
}

interface PcMail {
  id: string;
  subject?: string;
  from_name?: string;
  from_email?: string;
  received_utc?: string;
  unread?: boolean;
  draft?: boolean;
  attachments?: number;
  importance?: string;
  preview?: string;
  folder?: string;
  /** "replied" | "replied all" | "forwarded": what the user already did with it. */
  replied?: string;
  replied_utc?: string;
}

const who = (name?: string, email?: string) =>
  name && email && name !== email ? `${name} <${email}>` : email || name || "(unknown)";

function fmtMail(data: { messages?: PcMail[]; folders?: string[] }, args: Args, tz: string): string {
  const msgs = data.messages || [];
  const what = [
    args.query ? `matching "${args.query}"` : "",
    data.folders?.length ? `in ${data.folders.join(", ")}` : "",
    args.since_utc ? `since ${fmtDateTime(new Date(String(args.since_utc)), tz)}` : "",
    args.unread_only ? "unread only" : "",
  ]
    .filter(Boolean)
    .join(", ");
  if (!msgs.length) return `No messages${what ? ` ${what}` : ""}.`;
  const lines = [`${msgs.length} message${msgs.length === 1 ? "" : "s"}${what ? ` ${what}` : ""} — times in ${tz}`, ""];
  msgs.forEach((m, i) => {
    const flags = [
      m.unread ? "UNREAD" : "",
      m.draft ? "DRAFT" : "",
      m.attachments ? "attachments" : "",
      m.importance === "high" ? "high importance" : "",
      m.replied
        ? `YOU ${m.replied.toUpperCase()}${m.replied_utc ? ` ${fmtDateTime(new Date(m.replied_utc), tz)}` : ""}`
        : "",
    ].filter(Boolean);
    const when = m.received_utc ? fmtDateTime(new Date(m.received_utc), tz) : "";
    lines.push(`${i + 1}. ${when}${flags.length ? `  [${flags.join(", ")}]` : ""}${m.folder ? `  (${m.folder})` : ""}`);
    lines.push(`   From: ${who(m.from_name, m.from_email)}`);
    lines.push(`   Subject: ${m.subject || "(no subject)"}`);
    if (m.preview) lines.push(`   Preview: ${m.preview.replace(/\s+/g, " ").trim().slice(0, 240)}`);
    lines.push(`   id: ${m.id}`);
    lines.push("");
  });
  if (msgs.some((m) => m.replied)) {
    lines.push("YOU REPLIED / YOU FORWARDED means the user has already answered that message; it does not need a reply unless a newer message arrived after it.");
  }
  lines.push("Use get_thread with an id to read the whole conversation.");
  return lines.join("\n");
}

interface PcThreadMsg {
  id: string;
  from_name?: string;
  from_email?: string;
  /** Sent by the mailbox owner (the user). */
  from_you?: boolean;
  to?: string;
  cc?: string;
  sent_utc?: string;
  attachments?: string[];
  draft?: boolean;
  body?: string;
}

function fmtThread(data: { subject?: string; messages?: PcThreadMsg[] }, tz: string): string {
  const msgs = data.messages || [];
  if (!msgs.length) throw new ToolError("No message with that id");
  const per = Math.max(1500, Math.floor(40000 / msgs.length));
  const lines = [`Thread: ${data.subject || "(no subject)"}`, `${msgs.length} message${msgs.length === 1 ? "" : "s"}, oldest first — times in ${tz}`, ""];
  msgs.forEach((m, i) => {
    lines.push(`--- ${i + 1}/${msgs.length}${m.draft ? "  [DRAFT]" : ""}`);
    lines.push(`From: ${m.from_you ? "YOU (the user), " : ""}${who(m.from_name, m.from_email)}`);
    if (m.to) lines.push(`To: ${m.to}`);
    if (m.cc) lines.push(`Cc: ${m.cc}`);
    if (m.sent_utc) lines.push(`Date: ${fmtDateTime(new Date(m.sent_utc), tz)}`);
    if (m.attachments?.length) lines.push(`Attachments: ${m.attachments.join(", ")}`);
    lines.push(`id: ${m.id}`);
    lines.push("");
    lines.push(tidyText(m.body || "", per) || "(no text)");
    lines.push("");
  });
  const sent = msgs.filter((m) => !m.draft);
  const last = sent[sent.length - 1];
  if (last?.from_you) {
    lines.push(`The latest message in this thread is the user's own reply (${last.sent_utc ? fmtDateTime(new Date(last.sent_utc), tz) : "date unknown"}). Nothing here is waiting on the user unless they asked to follow up.`);
  } else if (sent.some((m) => m.from_you)) {
    lines.push("The user has replied earlier in this thread, but the latest message is from someone else.");
  } else if (last) {
    lines.push("The user has not replied in this thread.");
  }
  lines.push("To reply, call create_draft with reply_to_id set to the id of the message you are answering.");
  return lines.join("\n");
}

function format(tool: string, data: Record<string, unknown>, args: Args, tz: string): string {
  const d = data as Record<string, string & string[] & boolean>;
  switch (tool) {
    case "list_events":
      return fmtEvents(data, args, tz);
    case "search_mail":
      return fmtMail(data, args, tz);
    case "get_thread":
      return fmtThread(data, tz);
    case "create_draft":
      return [
        "Draft saved in Outlook (NOT sent).",
        `To: ${d.to || "(nobody yet)"}`,
        d.cc ? `Cc: ${d.cc}` : "",
        `Subject: ${d.subject || "(no subject)"}`,
        `draft_id: ${d.id}`,
        "",
        "Your Outlook signature is not added by this tool. To send it, call send_mail with this draft_id.",
      ]
        .filter((l, i, a) => l !== "" || (i > 0 && a[i - 1] !== ""))
        .join("\n");
    case "send_mail":
      return ["Sent.", `To: ${d.to}`, d.cc ? `Cc: ${d.cc}` : "", `Subject: ${d.subject || "(no subject)"}`, "A copy is in Sent Items."]
        .filter(Boolean)
        .join("\n");
    case "create_event": {
      const s = new Date(String(args.start_utc));
      const e = new Date(String(args.end_utc));
      const attendees = (args.attendees as { address: string }[]) || [];
      return [
        "Event created on your calendar.",
        String(args.subject),
        `${fmtDateTime(s, tz)} – ${fmtTime(e, tz)} (${tz})`,
        args.location ? `Where: ${args.location}` : "",
        attendees.length ? `Invitations sent to: ${attendees.map((a) => a.address).join(", ")}` : "No attendees (no invitations sent).",
        args.teams_meeting ? "Teams link: not added. Outlook only adds Teams links from its own button; open the event in Outlook and click Teams Meeting if you need one." : "",
        `id: ${d.id}`,
      ]
        .filter(Boolean)
        .join("\n");
    }
    default:
      return JSON.stringify(data);
  }
}

/**
 * send_mail, at most once per draft. Right after Send(), Outlook keeps listing
 * the message in Drafts as unsent for a few seconds, and a repeated call sent
 * a second copy (2026-11-27). The draft is claimed in mcp_sent_drafts first;
 * the claim is released only when the PC definitely did not send.
 */
async function sendOnce(userId: string, shaped: Args): Promise<Record<string, unknown>> {
  const admin = createAdminClient();
  const draftHash = sha256(String(shaped.draft_id));
  const { error } = await admin.from("mcp_sent_drafts").insert({ user_id: userId, draft_hash: draftHash });
  if (error) {
    if (error.code === "23505") throw new ToolError("That draft has already been sent. Check Sent Items; nothing was sent again.");
    throw new Error(`sent-draft claim failed: ${error.code}`);
  }
  try {
    return await relay(userId, "send_mail", shaped);
  } catch (e) {
    // "may still send" is the one outcome where it might have gone out: keep the claim.
    if (!(e instanceof ToolError && /may still send/.test(e.message))) {
      await admin.from("mcp_sent_drafts").delete().eq("user_id", userId).eq("draft_hash", draftHash);
    }
    throw e;
  }
}

// ---------------------------------------------------------- cleared mail
//
// The bridge moves LinkedIn job alerts, Slickdeals and Capital One emails in a
// second mailbox to its Trash every 15 minutes and records each job, deal or
// alert in mail_sweep_items (migration 0044). These two tools list them and
// bring one email back; the Cleared Mail artifact page calls both.

const SOURCES = ["linkedin", "slickdeals", "capitalone", "summary", "cleared"] as const;
const SOURCE_NAMES: Record<string, string> = {
  linkedin: "LinkedIn jobs",
  slickdeals: "Slickdeals",
  capitalone: "Capital One",
  summary: "Summarized",
  cleared: "Cleared by your rules",
};
/** Gmail deletes Trash for good after 30 days. */
const TRASH_DAYS = 30;

export const PC_TOOLS = [
  {
    name: "list_cleared_mail",
    title: "List cleared alert emails",
    description:
      "List emails the PC cleared out of the user's inboxes into Trash / Deleted Items: LinkedIn jobs, Slickdeals deals and Capital One alerts (one entry per job, deal or alert, however many emails repeated it), emails from senders the user chose to summarize (source summary, with a summary of each), and emails from senders the user chose to clear (source cleared). Newest first. Each has an id for restore_cleared_mail.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", enum: [...SOURCES], description: "Only one kind. Omit for all." },
        since: { type: "string", description: "Only items added to the list since this ISO date/time (for example, since yesterday's brief)." },
        limit: { type: "number", description: "Maximum entries, 1-500. Default 300." },
        include_read: { type: "boolean", description: "Also list alerts and summaries whose emails the user had already read. Default false: only unread ones (everything from source cleared is always listed)." },
        include_hidden: { type: "boolean", description: "Also list items the user marked seen, and LinkedIn jobs whose territory doesn't cover where the user lives. Default false." },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "mark_cleared_seen",
    title: "Mark cleared items seen",
    description: "Hide list_cleared_mail entries the user has looked at: every current entry of one source, or the given ids. They stay in Trash and can still be brought back from Gmail or Outlook; new entries keep appearing.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", enum: [...SOURCES], description: "Mark every entry of this kind seen." },
        ids: { type: "array", items: { type: "string" }, description: "Or these ids from list_cleared_mail." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "clear_now",
    title: "Clear my inboxes now",
    description:
      "Run the clearing straight away instead of waiting for the 15-minute pass: the PC clears the work mailbox and any Gmail on Outlook, and Omni clears the Gmail accounts connected to it directly. Returns at once; the lists update within about a minute.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "find_mail",
    title: "Find an email in every mailbox",
    description:
      "Search every mailbox the user has (work Outlook, iCloud, every Gmail) in every folder, including Trash / Deleted Items, Spam / Junk and archived mail, to answer 'did this email come, and where is it now?'. Words match subject, sender and recipients (and the body in the work mailbox and Gmail); from:, to:, subject: narrow a word. Newest first. An email in Trash can be brought back with restore_found_mail.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, e.g. residence inn, from:marriott, subject:receipt." },
        limit: { type: "number", description: "Most results per mailbox, 1-40. Default 15." },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "restore_found_mail",
    title: "Bring a found email back to the Inbox",
    description: "Move one find_mail result that is in Trash / Deleted Items back to the Inbox. Pass its mailbox, message_id, and entry_id or gmail_id. Only when the user asked.",
    inputSchema: {
      type: "object",
      properties: { mailbox: { type: "string" }, message_id: { type: "string" }, entry_id: { type: "string" }, gmail_id: { type: "string" } },
      required: ["mailbox"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "restore_cleared_mail",
    title: "Bring a cleared email back",
    description:
      "Move the email behind one list_cleared_mail entry from Trash / Deleted Items back to the Inbox. Works only within 30 days of it being cleared (Trash is emptied after that).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "An id from list_cleared_mail." } },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

interface SweepRow {
  id: string;
  source: string;
  title: string;
  detail: string;
  extra: string;
  url: string;
  first_seen: string;
  first_received: string;
  last_received: string;
  email_count: number;
  entry_id: string;
  message_id: string;
  trashed_at: string;
  restored_at: string | null;
  mailbox: string;
  sender: string;
  summary: string;
}

const restorable = (r: SweepRow) => !r.restored_at && Date.now() - new Date(r.trashed_at).getTime() < TRASH_DAYS * 86400_000;

async function listCleared(userId: string, args: Args, tz: string): Promise<Result> {
  const source = str(args, "source");
  if (source && !SOURCES.includes(source as (typeof SOURCES)[number])) throw new ToolError(`source must be one of ${SOURCES.join(", ")}`);
  const limitRaw = args.limit === undefined ? 300 : Number(args.limit);
  if (!Number.isFinite(limitRaw) || limitRaw < 1) throw new ToolError("limit must be a positive number");
  let q = createAdminClient()
    .from("mail_sweep_items")
    .select("id,source,title,detail,extra,url,first_seen,first_received,last_received,email_count,trashed_at,restored_at,mailbox,sender,summary")
    .eq("user_id", userId)
    // Newest FIRST APPEARANCE first: a job reposted in today's email stays where
    // it was instead of looking new.
    .order("first_received", { ascending: false })
    .order("last_received", { ascending: false })
    .limit(Math.min(500, Math.floor(limitRaw)));
  if (source) q = q.eq("source", source);
  // Alerts and summaries the user had already read are cleared but not listed.
  if (!bool(args, "include_read")) q = q.or("unread.eq.true,source.eq.cleared");
  // Marked seen, or a field job whose territory doesn't cover where the user lives.
  if (!bool(args, "include_hidden")) q = q.is("seen_at", null).neq("fit", "out");
  const since = str(args, "since");
  if (since) {
    const t = new Date(since);
    if (Number.isNaN(t.getTime())) throw new ToolError("since must be an ISO date/time");
    q = q.gte("first_seen", t.toISOString());
  }
  const { data, error } = await q;
  if (error) throw new Error(`sweep list failed: ${error.code}`);
  const rows = (data || []) as SweepRow[];
  const items = rows.map((r) => ({
    id: r.id,
    source: r.source,
    title: r.title,
    detail: r.detail,
    extra: r.extra,
    url: r.url,
    /** Date of the earliest email it appeared in. */
    first_received: r.first_received,
    /** Date of the newest email it appeared in. */
    received: r.last_received,
    /** When it was added to this list: the page marks rows added since the last visit as new. */
    added: r.first_seen,
    /** Which inbox it was cleared from ('' = the alerts mailbox). */
    mailbox: r.mailbox,
    sender: r.sender,
    summary: r.summary,
    emails: r.email_count,
    cleared: r.trashed_at,
    restored: r.restored_at,
    restorable: restorable(r as SweepRow),
  }));
  const lines = rows.length
    ? [`${rows.length} cleared item${rows.length === 1 ? "" : "s"}, newest first by when each FIRST appeared (a repost of an older job keeps its first date) — times in ${tz}`]
    : ["Nothing has been cleared yet."];
  for (const s of SOURCES) {
    const group = items.filter((i) => i.source === s);
    if (!group.length) continue;
    lines.push("", `${SOURCE_NAMES[s]} (${group.length})`);
    for (const i of group) {
      const bits = [
        i.detail,
        i.extra,
        i.emails > 1 ? `in ${i.emails} emails, latest ${fmtDay(new Date(i.received), tz)}` : "",
        i.restored ? "back in Inbox" : i.restorable ? "" : "no longer in Trash",
      ].filter(Boolean);
      lines.push(`- first seen ${fmtDateTime(new Date(i.first_received), tz)}  ${i.title}${bits.length ? `  (${bits.join("; ")})` : ""}`);
      if (i.summary) for (const l of i.summary.split("\n")) lines.push(`  ${l}`);
      if (i.url) lines.push(`  ${i.url}`);
      lines.push(`  id: ${i.id}`);
    }
  }
  return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: { items } };
}

async function restoreCleared(userId: string, args: Args): Promise<Result> {
  const id = str(args, "id");
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) throw new ToolError("id is required (an id from list_cleared_mail)");
  const admin = createAdminClient();
  const { data: row } = await admin
    .from("mail_sweep_items")
    .select("id,source,title,entry_id,message_id,trashed_at,restored_at,mailbox")
    .eq("user_id", userId)
    .eq("id", id)
    .maybeSingle();
  if (!row) throw new ToolError("No cleared item with that id.");
  // A Gmail account connected to Omni directly is restored through Gmail, PC on or off.
  const gmailId = row.entry_id.startsWith("gmail:") ? row.entry_id.slice(6) : "";
  let data: Record<string, unknown> | null = row.mailbox ? await restoreGmail(userId, row.mailbox, gmailId, row.message_id || "").catch((e) => {
    if (gmailId) throw new ToolError((e as Error).message);
    return null;
  }) : null;
  if (!data && gmailId) throw new ToolError("That Gmail account is no longer connected to Omni; connect it again to bring this back.");
  if (!data) data = await relay(userId, "restore_mail", { entry_id: row.entry_id, message_id: row.message_id, mailbox: row.mailbox || "" });
  const restoredAt = new Date().toISOString();
  await admin.from("mail_sweep_items").update({ restored_at: restoredAt }).eq("id", id).eq("user_id", userId);
  const already = !!data.already;
  return {
    content: [{ type: "text", text: `${already ? "Already in the Inbox" : "Moved back to the Inbox"}: ${row.title}` }],
    structuredContent: { id, restored: restoredAt, already },
  };
}

async function markSeen(userId: string, args: Args): Promise<Result> {
  const source = str(args, "source");
  const ids = Array.isArray(args.ids) ? args.ids.map(String).filter((i) => /^[0-9a-f-]{36}$/i.test(i)) : [];
  if (!source && !ids.length) throw new ToolError("Give a source or ids.");
  if (source && !SOURCES.includes(source as (typeof SOURCES)[number])) throw new ToolError(`source must be one of ${SOURCES.join(", ")}`);
  let q = createAdminClient().from("mail_sweep_items").update({ seen_at: new Date().toISOString() }).eq("user_id", userId).is("seen_at", null);
  q = source ? q.eq("source", source) : q.in("id", ids);
  const { data, error } = await q.select("id");
  if (error) throw new Error(`mark seen failed: ${error.code}`);
  const n = (data || []).length;
  return { content: [{ type: "text", text: `Marked ${n} item${n === 1 ? "" : "s"} seen.` }], structuredContent: { marked: n } };
}

async function findMail(userId: string, args: Args): Promise<Result> {
  const query = (str(args, "query") || "").trim().slice(0, 200);
  if (!query) throw new ToolError("Type something to search for.");
  const limit = Math.min(40, Math.max(1, Math.floor(Number(args.limit) || 15)));
  const admin = createAdminClient();
  const { data: accounts } = await admin.from("gmail_accounts").select("email,refresh_token").eq("user_id", userId).eq("last_error", "");
  const gmail = accounts || [];
  const notes: string[] = [];
  const [pc, ...direct] = await Promise.all([
    relay(userId, "find_mail", { query, limit, skip: gmail.map((a) => a.email) })
      .then((d) => ((d.results as Found[] | undefined) || []).map((r) => ({ ...r, gmail_id: "", link: "" })))
      .catch((e) => { notes.push(e instanceof ToolError ? e.message : "The PC didn't answer, so Outlook mailboxes weren't searched."); return [] as Found[]; }),
    ...gmail.map((a) => findGmail(a.email, a.refresh_token, query, limit).catch(() => { notes.push(`Couldn't search ${a.email}.`); return [] as Found[]; })),
  ]);
  const results = [...pc, ...direct.flat()].sort((a, b) => (b.received_utc || "").localeCompare(a.received_utc || ""));
  const lines = results.slice(0, 60).map((r) => `- ${r.received_utc.slice(0, 10)} | ${r.mailbox} / ${r.folder} | ${r.from_name} | ${r.subject}`);
  return {
    content: [{ type: "text", text: [`${results.length} found for "${query}".`, ...lines, ...notes].join("\n") }],
    structuredContent: { query, results, notes },
  };
}

async function restoreFound(userId: string, args: Args): Promise<Result> {
  const mailbox = str(args, "mailbox") || "";
  const messageId = str(args, "message_id") || "";
  const gmailId = str(args, "gmail_id") || "";
  if (!mailbox) throw new ToolError("Which mailbox?");
  let data: Record<string, unknown> | null = null;
  if (gmailId) {
    data = await restoreGmail(userId, mailbox, gmailId, messageId).catch((e) => { throw new ToolError((e as Error).message); });
    if (!data) throw new ToolError("That Gmail account is no longer connected to Omni; connect it again to bring this back.");
  } else {
    data = await relay(userId, "restore_mail", { mailbox, message_id: messageId, entry_id: str(args, "entry_id") || "" });
  }
  const already = !!data.already;
  return { content: [{ type: "text", text: already ? "Already in the Inbox." : "Moved back to the Inbox." }], structuredContent: { restored: true, already } };
}
async function clearNow(userId: string): Promise<Result> {
  const admin = createAdminClient();
  const { data: accounts } = await admin.from("gmail_accounts").select("email").eq("user_id", userId).eq("last_error", "");
  const gmail = (accounts || []).map((a) => a.email);
  // Gmail accounts connected to Omni: after the reply, within this route's time limit; the 15-minute pass finishes any backlog.
  if (gmail.length) after(() => sweepAll(Date.now() + 45_000, false, false, userId).then(() => undefined));
  let pc = "";
  try {
    await relay(userId, "sweep_now", {});
    pc = "Your PC is clearing the work mailbox and the Gmail on Outlook now.";
  } catch (e) {
    pc = e instanceof ToolError ? `The PC couldn't start: ${e.message}` : "The PC couldn't be reached, so the work mailbox clears on its next pass.";
  }
  const lines = [pc, gmail.length ? `Omni is clearing ${gmail.join(", ")} now.` : "", "The lists update within about a minute."].filter(Boolean);
  return { content: [{ type: "text", text: lines.join(" ") }], structuredContent: { pc, gmail } };
}

export async function callPcTool(userId: string, name: string, args: Args): Promise<Result> {
  try {
    const tz = checkTimeZone(typeof args?.timezone === "string" ? args.timezone : undefined);
    if (name === "list_cleared_mail") return await listCleared(userId, args || {}, tz);
    if (name === "restore_cleared_mail") return await restoreCleared(userId, args || {});
    if (name === "clear_now") return await clearNow(userId);
    if (name === "mark_cleared_seen") return await markSeen(userId, args || {});
    if (name === "find_mail") return await findMail(userId, args || {});
    if (name === "restore_found_mail") return await restoreFound(userId, args || {});
    const shaped = shape(name, args || {});
    const data = name === "send_mail" ? await sendOnce(userId, shaped) : await relay(userId, name, shaped);
    return { content: [{ type: "text", text: format(name, data, shaped, tz) }] };
  } catch (e) {
    if (e instanceof ToolError) return { content: [{ type: "text", text: e.message }], isError: true };
    console.error(`[mcp] pc ${name} failed: ${(e as Error).message?.slice(0, 120)}`);
    return { content: [{ type: "text", text: "Something went wrong reaching your PC. Try again." }], isError: true };
  }
}
