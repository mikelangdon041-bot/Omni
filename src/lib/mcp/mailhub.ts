// Mail hub: unsubscribe, clear and summarize, across every Outlook account on
// the user's PC. SERVER ONLY.
//
// The Omni bridge on the PC scans each mailbox once a day (mail_senders: who
// emails the user and how to unsubscribe from them) and applies the user's
// rules every 15 minutes (mail_rules: clear a sender to Trash with a record of
// each email, or summarize it first). These tools are what the Cleared Mail
// page and Claude call. Unsubscribing happens here, on the server: an RFC 8058
// one-click POST, an email sent from the PC to the sender's unsubscribe
// address, or Claude reading the sender's unsubscribe page and submitting it.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { anthropic } from "@/lib/anthropic";
import { createAdminClient } from "@/lib/supabase/admin";
import { sha256 } from "./crypto";
import { ToolError } from "./errors";
import { relay } from "./pc";
import { str } from "./tools";

type Args = Record<string, unknown>;
type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

/** Reads emails and unsubscribe pages, writes summaries. */
export const MAIL_MODEL = process.env.ANTHROPIC_MAIL_MODEL || "claude-opus-5-5";

export const MAILHUB_TOOLS = [
  {
    name: "list_senders",
    title: "List who emails the user",
    description:
      "Everyone who emailed each of the user's mailboxes in the last 30 days (from the PC's daily scan), most frequent first: how many emails, the latest subject, whether and how they can be unsubscribed from, and any clear/summarize rule the user set.",
    inputSchema: {
      type: "object",
      properties: {
        mailbox: { type: "string", description: "One mailbox address. Omit for all." },
        limit: { type: "number", description: "Maximum senders per mailbox, 1-300. Default 150." },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "unsubscribe_sender",
    title: "Unsubscribe from a sender",
    description:
      "Unsubscribe the user from a sender's emails: a one-click unsubscribe, an unsubscribe email, or opening the sender's unsubscribe page and choosing unsubscribe from all. Pages that need a sign-in or a CAPTCHA come back as needs_you with the link. Only when the user asked.",
    inputSchema: {
      type: "object",
      properties: {
        mailbox: { type: "string", description: "The mailbox the emails come to (from list_senders)." },
        sender: { type: "string", description: "The sender's address (from list_senders)." },
      },
      required: ["mailbox", "sender"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "mail_checks",
    title: "Mail checks for the brief",
    description:
      "For the morning brief, across all the user's mailboxes: payment problems (an autopay that failed, a declined card, an overdue bill; already confirmed, offers excluded), emails the user sent 3-21 days ago that no one has answered, LinkedIn jobs first seen since a given time, and how many cleared or summarized emails wait for review on the Cleared Mail page (show this count and its link in the brief whenever it is above zero; it keeps adding up until the user reviews them). Answers instantly from the PC's background checks.",
    inputSchema: {
      type: "object",
      properties: {
        payment_days: { type: "number", description: "Payment problems from the last N days. Default 3." },
        jobs_since: { type: "string", description: "ISO date/time: new LinkedIn jobs first seen since then. Default 24 hours ago." },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "set_mail_rule",
    title: "Clear or summarize a sender",
    description:
      'Set what happens to a sender\'s email in one mailbox from now on: "clear" moves each one to Trash / Deleted Items and lists it in list_cleared_mail (source cleared); "summarize" does the same with a short summary of each (source summary); "none" removes the rule. Applied within 15 minutes, and every email can be brought back with restore_cleared_mail. Only when the user asked.',
    inputSchema: {
      type: "object",
      properties: {
        mailbox: { type: "string" },
        sender: { type: "string", description: "An address, or @domain for everything from that domain." },
        action: { type: "string", enum: ["clear", "summarize", "none", "ignore"], description: '"ignore" stops suggestions for this sender.' },
      },
      required: ["mailbox", "sender", "action"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const MAILHUB_NAMES = new Set(MAILHUB_TOOLS.map((t) => t.name));
export const isMailhubTool = (name: string) => MAILHUB_NAMES.has(name);

const normSender = (s: string) => s.trim().toLowerCase();
const okSender = (s: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) || /^@[^@\s]+\.[^@\s]+$/.test(s);

// ------------------------------------------------------------------ Claude

/** A few lines of what the email actually says. Used by the bridge before it clears a summarized sender. */
export async function summarizeEmail(subject: string, from: string, text: string): Promise<string> {
  const res = await anthropic().messages.create({
    model: MAIL_MODEL,
    max_tokens: 2000,
    output_config: { effort: "low" },
    system:
      "You summarize one email for a busy reader who will not open it, so they must learn what it says, not just what it is about. Write short bullet lines (each starting with '- '), usually 3 to 6, up to 10 when the email is a list. Give the specifics: when it lists questions, tips, findings or items, name each one with its answer or key point (for example, not 'Answers the top 8 questions about Medigap' but one line per question with its answer). Keep every line to one short sentence, under 20 words, with no sub-bullets: the point, not the explanation. Include the numbers, dates, names and any action asked of the reader. Never write that it 'discusses', 'covers' or 'explains' something without saying what it says. No introduction, no sign-off, no opinion about the email. Plain text only.",
    messages: [{ role: "user", content: `From: ${from}\nSubject: ${subject}\n\n${text.slice(0, 14000)}` }],
  });
  if (res.stop_reason === "refusal") throw new Error("summary refused");
  const out = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
  if (!out) throw new Error("empty summary");
  return out.slice(0, 3000);
}

/** One sentence with the facts an account alert carries (amounts, limits, merchants, dates), for the Capital One list. */
export async function summarizeAlert(subject: string, from: string, text: string): Promise<string> {
  const res = await anthropic().messages.create({
    model: MAIL_MODEL,
    max_tokens: 600,
    output_config: { effort: "low" },
    system:
      "You turn one bank or card email into a short headline for a list the reader skims. Lead with the fact itself, never with the bank or program name: do not start with or mention 'Capital One', 'Capital One Shopping', 'Capital One Travel', 'CreditWise' or the reader's name. Under 90 characters, no full stop. Account alerts: the account (last 4 digits if shown), then the facts with numbers. Examples: 'Venture ...8380 statement: $1,197.58, $25 minimum due Dec 14 (AutoPay)', 'Credit limit raised from $12,000 to $18,500', 'Credit score up (FICO 8, TransUnion); new score not given', '13/13 payments on time, credit use down from 6% to 5%'. Offer emails: only the first one or two offers at the top of the email, which are the ones picked for the reader; ignore the rest. Format 'Merchant: what you get, deadline'. Examples: 'Walgreens: up to 14X miles, through Nov 22', 'DoorDash: up to 25X miles; Klook: up to 8X miles'. Leave out fine print. No preamble.",
    messages: [{ role: "user", content: `From: ${from}\nSubject: ${subject}\n\n${text.slice(0, 8000)}` }],
  });
  if (res.stop_reason === "refusal") throw new Error("alert summary refused");
  const out = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ").trim();
  if (!out) throw new Error("empty alert summary");
  return out.replace(/\s+/g, " ").replace(/^(capital one( shopping| travel)?|creditwise)\s*[:,-]\s*/i, "").replace(/\.$/, "").slice(0, 200);
}

const JOB_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["area", "pay", "where", "company", "territory"],
  properties: {
    territory: { type: "string", enum: ["in", "out", "not stated"] },
    area: { type: "string" },
    pay: { type: "string" },
    where: { type: "string" },
    company: { type: "string" },
  },
};

/** Disease area, pay, location and what the company does, from a LinkedIn job page's text. */
const territoryRule = (home: string) =>
  ` territory: these field jobs are usually listed as remote but cover a territory. The reader lives in ${home}. 'in' if the territory or base named in the title, location or text covers ${home} (for Los Angeles that includes Southern California, California, West, Western US, West Coast, Pacific and Southwest), 'out' if it names a territory or base that does not (for example Pacific Northwest, East, Central, New York, or a city elsewhere), 'not stated' if no territory or base is named (a plain 'United States (Remote)' with no region).`;

type Territory = "in" | "out" | "not stated";

/** Does a job's territory cover where the reader lives? From the title and listing alone (when the page could not be read). */
export async function jobTerritory(title: string, detail: string, home: string): Promise<Territory> {
  const schema = { type: "object", additionalProperties: false, required: ["territory"], properties: { territory: { type: "string", enum: ["in", "out", "not stated"] } } };
  const res = await anthropic().messages.create({
    model: MAIL_MODEL,
    max_tokens: 300,
    output_config: { effort: "low", format: { type: "json_schema", schema } },
    system: "You classify one job listing." + territoryRule(home),
    messages: [{ role: "user", content: `Job: ${title}\nListed as: ${detail}` }],
  });
  if (res.stop_reason === "refusal") return "not stated";
  const out = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  return (JSON.parse(out) as { territory: Territory }).territory;
}

export async function enrichJob(title: string, detail: string, page: string, home = ""): Promise<{ area: string; pay: string; where: string; company: string; territory: Territory }> {
  const res = await anthropic().messages.create({
    model: MAIL_MODEL,
    max_tokens: 1200,
    output_config: { effort: "low", format: { type: "json_schema", schema: JOB_SCHEMA } },
    system:
      "You read a LinkedIn job posting's page text for a medical affairs leader deciding whether to open it. Fill: area: the therapeutic or disease area and specific diseases or products named (e.g. 'Neuroscience: epilepsy, Dravet syndrome'), or 'Not stated'. pay: the salary or range exactly as posted with the period (e.g. '$268K-$402K / year'), or ''. where: city/state or region and whether remote, hybrid or on-site, plus travel percentage if stated. company: one short sentence on what the company is and does (size or stage if stated). Use only what the text says." + (home ? territoryRule(home) : " territory: 'not stated'."),
    messages: [{ role: "user", content: `Job: ${title}\nListed as: ${detail}\n\nPage text:\n${page.slice(0, 14000)}` }],
  });
  if (res.stop_reason === "refusal") throw new Error("job enrich refused");
  const out = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  const j = JSON.parse(out) as { area: string; pay: string; where: string; company: string; territory: Territory };
  return { area: j.area || "", pay: j.pay || "", where: j.where || "", company: j.company || "", territory: j.territory || "not stated" };
}

/**
 * LinkedIn turns away servers (and Claude's web fetch), so with the PC off the
 * job is looked up on the open web instead: the company's careers site or a job
 * board usually carries the same posting. Returns what was found as text for
 * enrichJob to read, or "" when the posting wasn't found.
 */
export async function searchJobText(title: string, detail: string): Promise<string> {
  const res = await anthropic().messages.create({
    model: process.env.ANTHROPIC_SEARCH_MODEL || "claude-sonnet-5-5",
    max_tokens: 1200,
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }],
    messages: [{
      role: "user",
      content: `Job: ${title}\nListed on LinkedIn as: ${detail}\n\nSearch the web for this exact job posting (the company's careers site or a job board other than LinkedIn). If you find it, write what the posting says: therapeutic or disease area and products, pay as posted, location / territory / remote and travel, and one line on what the company does. If you cannot find this posting, reply with exactly NOT FOUND.`,
    }],
  });
  const out = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
  return !out || /^NOT FOUND/i.test(out) ? "" : out;
}
const PAYMENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["problem", "note"],
  properties: { problem: { type: "boolean" }, note: { type: "string" } },
};

/**
 * Is this email telling the user that a payment THEY owe failed, was declined,
 * was returned, or is overdue? Marketing, offers, statements that are simply
 * ready, receipts and confirmations are not.
 */
export async function checkPaymentEmail(subject: string, from: string, text: string): Promise<{ problem: boolean; note: string }> {
  const res = await anthropic().messages.create({
    model: MAIL_MODEL,
    max_tokens: 1000,
    output_config: { effort: "low", format: { type: "json_schema", schema: PAYMENT_SCHEMA } },
    system:
      "You check one email for a person whose bills are on autopay and who never reads billing email. problem is true only if the email says a payment the person owes failed, was declined or returned, a card on file was declined or expired so a payment will fail, or a bill or balance is overdue or past due. Offers, ads, statement-ready notices, receipts, payment confirmations and fine print are not problems. note: one plain sentence naming who and what, with the amount and date if given (for example 'Advocate Health says a $142.10 balance is overdue.'), or '' when problem is false.",
    messages: [{ role: "user", content: `From: ${from}\nSubject: ${subject}\n\n${text.slice(0, 4000)}` }],
  });
  if (res.stop_reason === "refusal") return { problem: false, note: "" };
  const out = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  const j = JSON.parse(out) as { problem: boolean; note: string };
  return { problem: !!j.problem, note: String(j.note || "").slice(0, 300) };
}

/** The PC's own token, as on the bridge RPCs: whose bridge is calling. */
export async function bridgeUser(req: Request): Promise<string | null> {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (token.length < 20) return null;
  const { data } = await createAdminClient().from("outlook_bridges").select("user_id").eq("token_hash", sha256(token)).maybeSingle();
  return (data?.user_id as string) || null;
}

// --------------------------------------------------------- safe fetching
//
// Unsubscribe links come from email. Fetch only public https hosts, follow
// redirects by hand (re-checking each hop), keep cookies across the steps of
// one unsubscribe, and stop at a size and time limit.

function privateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80") || v.startsWith("::ffff:");
}

async function checkUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ToolError("The unsubscribe link is not a valid address.");
  }
  if (u.protocol !== "https:") throw new ToolError("Only https unsubscribe links are opened.");
  const addrs = isIP(u.hostname) ? [{ address: u.hostname }] : await lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw new ToolError(`Couldn't find ${u.hostname}.`);
  if (addrs.some((a) => privateAddress(a.address))) throw new ToolError("That unsubscribe link points at a private network address; not opened.");
  return u;
}

type Jar = Map<string, string>;

async function safeFetch(raw: string, init: { method: "GET" | "POST"; body?: string; contentType?: string }, jar: Jar) {
  let url = await checkUrl(raw);
  let method = init.method;
  let body = init.body;
  for (let hop = 0; hop < 6; hop++) {
    const headers: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
    };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    if (body !== undefined) headers["Content-Type"] = init.contentType || "application/x-www-form-urlencoded";
    const res = await fetch(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    for (const c of res.headers.getSetCookie?.() || []) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      url = await checkUrl(new URL(loc, url).toString());
      if (res.status !== 307 && res.status !== 308) {
        method = "GET";
        body = undefined;
      }
      continue;
    }
    const buf = await res.arrayBuffer();
    const text = new TextDecoder().decode(buf.slice(0, 1_500_000));
    return { status: res.status, url: url.toString(), text };
  }
  throw new ToolError("The unsubscribe link redirected too many times.");
}

/** Page HTML with scripts, styles, images and comments removed, so Claude reads the forms and words. */
function readableHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|svg|noscript|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/\s(style|class|srcset|data-[\w-]+)="[^"]*"/gi, "")
    .replace(/\s{2,}/g, " ")
    .slice(0, 60_000);
}

interface PageStep {
  status: "done" | "submit" | "needs_you";
  note: string;
  submit?: { url: string; method: "GET" | "POST"; fields: { name: string; value: string }[] };
}

const STEP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "note", "submit_url", "submit_method", "fields"],
  properties: {
    status: { type: "string", enum: ["done", "submit", "needs_you"] },
    note: { type: "string" },
    submit_url: { type: "string" },
    submit_method: { type: "string", enum: ["GET", "POST", ""] },
    fields: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["name", "value"], properties: { name: { type: "string" }, value: { type: "string" } } },
    },
  },
};

export async function readUnsubPage(pageUrl: string, html: string, email: string, sender: string, step: number): Promise<PageStep> {
  const res = await anthropic().messages.create({
    model: MAIL_MODEL,
    max_tokens: 4000,
    output_config: { effort: "low", format: { type: "json_schema", schema: STEP_SCHEMA } },
    system: [
      "You are unsubscribing a person from ALL marketing and notification emails from one sender, using the sender's own unsubscribe page. You see the page's HTML.",
      "Answer with one of:",
      '- status "done" if the page says the person is now unsubscribed (or already was).',
      '- status "submit" with the form to send: submit_url (the form action, resolved against the page address; the page address itself if the form has no action), submit_method, and fields: every field the form sends, hidden ones included, with values chosen so the person is unsubscribed from everything (tick "unsubscribe from all", untick every list, pick the opt-out option). Include the submit button\'s own name/value if it has a name. If a field asks for an email address, use the person\'s address. Never enter anything else about the person.',
      '- status "needs_you" if the page needs a sign-in, a password, a CAPTCHA, only works with JavaScript, or you cannot tell what to do. Say why in note.',
      "note: one short plain sentence for the person, for example 'Unsubscribed from all Orgain emails.' or 'The page asks you to sign in first.'",
      'For status other than "submit", set submit_url to "", submit_method to "" and fields to [].',
    ].join("\n"),
    messages: [
      {
        role: "user",
        content: `Sender: ${sender}\nThe person's email address: ${email}\nStep ${step + 1} of at most 3.\nPage address: ${pageUrl}\n\nPage HTML:\n${readableHtml(html)}`,
      },
    ],
  });
  if (res.stop_reason === "refusal") return { status: "needs_you", note: "Couldn't read that unsubscribe page." };
  const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  let j: { status: PageStep["status"]; note: string; submit_url: string; submit_method: string; fields: { name: string; value: string }[] };
  try {
    j = JSON.parse(text);
  } catch {
    return { status: "needs_you", note: "Couldn't read that unsubscribe page." };
  }
  if (j.status === "submit" && j.submit_url) {
    return { status: "submit", note: j.note, submit: { url: j.submit_url, method: j.submit_method === "GET" ? "GET" : "POST", fields: j.fields || [] } };
  }
  return { status: j.status === "done" ? "done" : "needs_you", note: j.note || "" };
}

async function unsubscribeByPage(url: string, email: string, sender: string): Promise<{ status: "done" | "needs_you"; note: string }> {
  const jar: Jar = new Map();
  let page = await safeFetch(url, { method: "GET" }, jar);
  for (let step = 0; step < 3; step++) {
    if (page.status >= 400) return { status: "needs_you", note: `The unsubscribe page answered with an error (${page.status}). Open it yourself.` };
    const next = await readUnsubPage(page.url, page.text, email, sender, step);
    if (next.status !== "submit" || !next.submit) return { status: next.status === "done" ? "done" : "needs_you", note: next.note };
    const target = new URL(next.submit.url, page.url);
    const form = new URLSearchParams(next.submit.fields.map((f) => [f.name, f.value]));
    if (next.submit.method === "GET") {
      form.forEach((v, k) => target.searchParams.set(k, v));
      page = await safeFetch(target.toString(), { method: "GET" }, jar);
    } else {
      page = await safeFetch(target.toString(), { method: "POST", body: form.toString() }, jar);
    }
  }
  return { status: "needs_you", note: "The unsubscribe page kept asking for more steps. Open it yourself to finish." };
}

// -------------------------------------------------------------------- tools

interface SenderRow {
  mailbox: string;
  sender: string;
  name: string;
  emails_30d: number;
  deleted_30d: number;
  unread_30d: number;
  suggestion_dismissed: boolean;
  last_received: string | null;
  last_subject: string;
  unsub_kind: string;
  unsub_url: string;
  unsub_mailto: string;
  unsub_status: string;
  unsub_note: string;
  unsub_at: string | null;
}

async function listSenders(userId: string, args: Args): Promise<Result> {
  const mailbox = str(args, "mailbox");
  const limitRaw = args.limit === undefined ? 150 : Number(args.limit);
  if (!Number.isFinite(limitRaw) || limitRaw < 1) throw new ToolError("limit must be a positive number");
  const limit = Math.min(300, Math.floor(limitRaw));
  const admin = createAdminClient();
  let q = admin
    .from("mail_senders")
    .select("mailbox,sender,name,emails_30d,deleted_30d,unread_30d,suggestion_dismissed,last_received,last_subject,unsub_kind,unsub_url,unsub_mailto,unsub_status,unsub_note,unsub_at")
    .eq("user_id", userId)
    .gt("emails_30d", 0)
    .order("emails_30d", { ascending: false })
    .order("last_received", { ascending: false })
    .limit(1500);
  if (mailbox) q = q.eq("mailbox", mailbox);
  const [{ data, error }, { data: rules }, { data: scan }] = await Promise.all([
    q,
    admin.from("mail_rules").select("mailbox,sender,action").eq("user_id", userId),
    admin.from("mail_senders").select("scanned_at").eq("user_id", userId).order("scanned_at", { ascending: false }).limit(1),
  ]);
  if (error) throw new Error(`sender list failed: ${error.code}`);
  const ruleOf = new Map((rules || []).map((r) => [`${r.mailbox}|${r.sender}`, r.action as string]));
  const perBox = new Map<string, number>();
  const senders = ((data || []) as SenderRow[])
    // A Gmail account's job alerts, Slickdeals and Capital One already have their
    // own tabs (cleared and listed on their own), so they are never suggested here.
    .filter((r) => !(r.mailbox.endsWith("@gmail.com") && isBuiltInAlert(r.sender)))
    .filter((r) => {
      const n = (perBox.get(r.mailbox) || 0) + 1;
      perBox.set(r.mailbox, n);
      return n <= limit;
    })
    .map((r) => {
      const domain = "@" + r.sender.split("@")[1];
      const rule = ruleOf.get(`${r.mailbox}|${r.sender}`) || ruleOf.get(`${r.mailbox}|${domain}`) || null;
      // Suggest from what the user already does: mostly deleted -> clear it;
      // a newsletter mostly left unread -> summarize it. Never colleagues
      // (same domain as the mailbox), never once waved off or already handled.
      let suggest: "clear" | "summarize" | null = null;
      let why = "";
      const colleague = domain === "@" + r.mailbox.split("@")[1];
      if (!rule && !r.suggestion_dismissed && r.unsub_status !== "done" && !colleague && r.sender !== r.mailbox) {
        if (r.emails_30d >= 3 && r.deleted_30d / r.emails_30d >= 0.8) {
          suggest = "clear";
          why = `You deleted ${r.deleted_30d} of ${r.emails_30d} this month.`;
        } else if (r.unsub_kind !== "none" && r.emails_30d >= 4 && r.unread_30d / r.emails_30d >= 0.7) {
          suggest = "summarize";
          why = `${r.unread_30d} of ${r.emails_30d} this month are unread.`;
        }
      }
      return {
        suggest,
        suggest_reason: why,
        deleted: r.deleted_30d,
        unread: r.unread_30d,
        mailbox: r.mailbox,
        sender: r.sender,
        name: r.name,
        emails: r.emails_30d,
        last_received: r.last_received,
        last_subject: r.last_subject,
        can_unsubscribe: r.unsub_kind !== "none",
        unsubscribe_by: r.unsub_kind,
        unsubscribe: r.unsub_status || null,
        unsubscribe_note: r.unsub_note,
        unsubscribe_link: r.unsub_status === "needs_you" ? r.unsub_url : "",
        rule,
      };
    });
  const mailboxes = [...new Set(senders.map((s) => s.mailbox))];
  const lines = senders.length ? [`Senders in the last 30 days (scanned ${scan?.[0]?.scanned_at ? new Date(scan[0].scanned_at).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "never"}):`] : ["No sender scan yet. The PC scans each mailbox once a day."];
  for (const mb of mailboxes) {
    lines.push("", mb);
    for (const s of senders.filter((x) => x.mailbox === mb)) {
      const bits = [
        `${s.emails} email${s.emails === 1 ? "" : "s"}`,
        s.rule ? `rule: ${s.rule}` : "",
        s.suggest ? `SUGGEST ${s.suggest.toUpperCase()}: ${s.suggest_reason}` : "",
        s.unsubscribe ? `unsubscribe: ${s.unsubscribe}` : s.can_unsubscribe ? `can unsubscribe (${s.unsubscribe_by})` : "",
      ].filter(Boolean);
      lines.push(`- ${s.name ? `${s.name} <${s.sender}>` : s.sender}  (${bits.join("; ")})  latest: ${s.last_subject}`);
    }
  }
  return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: { senders, mailboxes } };
}

async function unsubscribeSender(userId: string, args: Args): Promise<Result> {
  const mailbox = str(args, "mailbox");
  const sender = normSender(str(args, "sender") || "");
  if (!mailbox || !sender) throw new ToolError("mailbox and sender are required (from list_senders)");
  const admin = createAdminClient();
  const { data: row } = await admin
    .from("mail_senders")
    .select("mailbox,sender,name,unsub_kind,unsub_url,unsub_mailto,unsub_status")
    .eq("user_id", userId)
    .eq("mailbox", mailbox)
    .eq("sender", sender)
    .maybeSingle();
  if (!row) throw new ToolError("That sender isn't in the last scan of that mailbox.");
  if (row.unsub_kind === "none") throw new ToolError("This sender's emails have no unsubscribe option. Clear them instead.");

  let outcome: { status: "done" | "needs_you" | "failed"; note: string };
  try {
    if (row.unsub_kind === "one-click") {
      const u = await checkUrl(row.unsub_url);
      const res = await fetch(u, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
        redirect: "follow",
        signal: AbortSignal.timeout(15_000),
      });
      outcome = res.ok
        ? { status: "done", note: `Unsubscribed from ${row.name || sender}.` }
        : await unsubscribeByPage(row.unsub_url, mailbox, row.name || sender);
    } else if (row.unsub_kind === "mailto") {
      const m = /^mailto:([^?]+)(\?.*)?$/i.exec(row.unsub_mailto);
      if (!m) throw new ToolError("The unsubscribe address is malformed.");
      const params = new URLSearchParams((m[2] || "").slice(1));
      await relay(userId, "send_unsub_mail", {
        mailbox,
        to: decodeURIComponent(m[1]),
        subject: params.get("subject") || "unsubscribe",
        body: params.get("body") || "unsubscribe",
      });
      outcome = { status: "done", note: `Sent ${row.name || sender} an unsubscribe email from ${mailbox}.` };
    } else {
      outcome = await unsubscribeByPage(row.unsub_url, mailbox, row.name || sender);
    }
  } catch (e) {
    outcome = { status: "failed", note: e instanceof ToolError ? e.message : "The unsubscribe didn't go through. Try again, or open the link yourself." };
    if (!(e instanceof ToolError)) console.error(`[mcp] unsubscribe failed: ${(e as Error).name}`);
  }
  await admin
    .from("mail_senders")
    .update({ unsub_status: outcome.status, unsub_note: outcome.note.slice(0, 300), unsub_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("mailbox", mailbox)
    .eq("sender", sender);
  const link = outcome.status === "done" ? "" : row.unsub_url;
  return {
    content: [{ type: "text", text: `${outcome.note}${link ? `\nUnsubscribe page: ${link}` : ""}` }],
    structuredContent: { status: outcome.status, note: outcome.note, link },
  };
}

async function setMailRule(userId: string, args: Args): Promise<Result> {
  const mailbox = str(args, "mailbox");
  const sender = normSender(str(args, "sender") || "");
  const action = str(args, "action");
  if (!mailbox) throw new ToolError("mailbox is required");
  if (!okSender(sender)) throw new ToolError("sender must be an email address or @domain");
  if (!["clear", "summarize", "none", "ignore"].includes(action || "")) throw new ToolError('action must be "clear", "summarize", "none" or "ignore"');
  const admin = createAdminClient();
  if (action === "ignore") {
    await admin.from("mail_senders").update({ suggestion_dismissed: true }).eq("user_id", userId).eq("mailbox", mailbox).eq("sender", sender);
    return { content: [{ type: "text", text: `Won't suggest anything for ${sender} again.` }], structuredContent: { mailbox, sender, rule: null, ignored: true } };
  }
  if (action === "none") {
    await admin.from("mail_rules").delete().eq("user_id", userId).eq("mailbox", mailbox).eq("sender", sender);
    return { content: [{ type: "text", text: `Removed the rule for ${sender} in ${mailbox}. Their email stays in the Inbox from now on.` }], structuredContent: { mailbox, sender, rule: null } };
  }
  const { error } = await admin
    .from("mail_rules")
    .upsert({ user_id: userId, mailbox, sender, action }, { onConflict: "user_id,mailbox,sender" });
  if (error) throw new Error(`rule save failed: ${error.code}`);
  const what = action === "clear" ? "cleared to Trash" : "summarized and cleared to Trash";
  return {
    content: [{ type: "text", text: `From now on, email from ${sender} in ${mailbox} is ${what} within 15 minutes, and listed so any of it can be brought back.` }],
    structuredContent: { mailbox, sender, rule: action },
  };
}

// The senders behind the LinkedIn, Slickdeals and Capital One tabs (gmail.ts SOURCES).
function isBuiltInAlert(sender: string): boolean {
  const s = sender.toLowerCase();
  return s === "jobalerts-noreply@linkedin.com" || s === "jobs-noreply@linkedin.com" || s.endsWith("slickdeals.net") || s.includes("capitalone");
}

const CLEARED_MAIL_PAGE = "https://claude.ai/artifact/BKCD6MEsE6unBm6PKGjA4v";

async function mailChecks(userId: string, args: Args): Promise<Result> {
  const days = args.payment_days === undefined ? 3 : Number(args.payment_days);
  if (!Number.isFinite(days) || days < 1) throw new ToolError("payment_days must be a positive number");
  const jobsSinceIn = str(args, "jobs_since");
  const jobsSince = jobsSinceIn ? new Date(jobsSinceIn) : new Date(Date.now() - 86400_000);
  if (Number.isNaN(jobsSince.getTime())) throw new ToolError("jobs_since must be an ISO date/time");
  const admin = createAdminClient();
  const [pay, wait, jobs, bridge, review] = await Promise.all([
    admin.from("mail_flags").select("mailbox,title,detail,who,at").eq("user_id", userId).eq("kind", "payment")
      .gte("at", new Date(Date.now() - days * 86400_000).toISOString()).order("at", { ascending: false }),
    admin.from("mail_flags").select("mailbox,title,detail,who,at,created_at").eq("user_id", userId).eq("kind", "waiting").order("at", { ascending: true }),
    admin.from("mail_sweep_items").select("id,title,detail,extra,url,first_received").eq("user_id", userId).eq("source", "linkedin")
      .gte("first_seen", jobsSince.toISOString()).order("first_received", { ascending: false }).limit(100),
    admin.from("outlook_bridges").select("last_seen").eq("user_id", userId).maybeSingle(),
    admin.rpc("mail_review_pending", { p_user: userId }),
  ]);
  const payments = pay.data || [];
  const waiting = wait.data || [];
  const newJobs = jobs.data || [];
  const lines: string[] = [];
  lines.push(payments.length ? `PAYMENT PROBLEMS (last ${days} days):` : `No payment problems in the last ${days} days.`);
  for (const p of payments) lines.push(`- ${p.detail || p.title} (${p.who}, ${new Date(p.at).toISOString().slice(0, 10)}, ${p.mailbox})`);
  lines.push("");
  lines.push(waiting.length ? `WAITING ON A REPLY (sent 3-21 days ago, no answer yet; checked ${waiting[0].created_at ? new Date(waiting[0].created_at).toISOString().slice(0, 10) : "recently"}):` : "Nothing sent in the last 3 weeks is waiting on a reply.");
  for (const w of waiting) lines.push(`- ${w.detail} ago to ${w.who}: "${w.title}" (${w.mailbox})`);
  lines.push("");
  lines.push(newJobs.length ? `NEW LINKEDIN JOBS since ${jobsSince.toISOString().slice(0, 16).replace("T", " ")} UTC (${newJobs.length}):` : "No new LinkedIn jobs since then.");
  for (const j of newJobs) lines.push(`- ${j.title} | ${j.detail}${j.extra ? ` | ${j.extra}` : ""} | ${j.url}`);
  // What Omni cleared or summarized that the user has not reviewed yet: it keeps
  // adding up until they mark it seen (or bring it back) on the Cleared Mail page.
  const pending = (review.data || { total: 0, counts: {}, top: [] }) as { total: number; counts: Record<string, number>; top: { title: string; line: string }[] };
  lines.push("");
  if (pending.total) {
    const label: Record<string, string> = { cleared: "cleared", summary: "summarized", linkedin: "LinkedIn jobs", capitalone: "Capital One offers", slickdeals: "Slickdeals" };
    const parts = Object.entries(pending.counts).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${n} ${label[s] || s}`);
    lines.push(`TO REVIEW on the Cleared Mail page (${CLEARED_MAIL_PAGE}): ${pending.total} waiting: ${parts.join(", ")}. Stays here until the user marks them seen there.`);
    for (const s of pending.top) lines.push(`- ${s.title}${s.line ? `: ${s.line.replace(/^[-*]\s*/, "")}` : ""}`);
  } else lines.push("Nothing cleared or summarized is waiting for review.");
  const seen = bridge.data?.last_seen ? Date.now() - new Date(bridge.data.last_seen).getTime() : Infinity;
  if (seen > 6 * 3600_000) lines.push("", "Note: the PC hasn't checked in for over 6 hours, so these checks may be out of date.");
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: { payments, waiting, new_jobs: newJobs, to_review: { ...pending, page: CLEARED_MAIL_PAGE } },
  };
}

export async function callMailhubTool(userId: string, name: string, args: Args): Promise<Result> {
  try {
    switch (name) {
      case "mail_checks":
        return await mailChecks(userId, args || {});
      case "list_senders":
        return await listSenders(userId, args || {});
      case "unsubscribe_sender":
        return await unsubscribeSender(userId, args || {});
      case "set_mail_rule":
        return await setMailRule(userId, args || {});
      default:
        throw new ToolError(`Unknown tool: ${name}`);
    }
  } catch (e) {
    if (e instanceof ToolError) return { content: [{ type: "text", text: e.message }], isError: true };
    console.error(`[mcp] ${name} failed: ${(e as Error).message?.slice(0, 120)}`);
    return { content: [{ type: "text", text: "Something went wrong. Try again." }], isError: true };
  }
}
