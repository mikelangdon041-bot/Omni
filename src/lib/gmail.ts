// Gmail connected straight to Omni. SERVER ONLY.
//
// The Omni bridge clears alert emails through Outlook on the PC, which only
// works while the PC is on. A Gmail account connected here (Google OAuth,
// gmail.modify) is cleared by /api/gmail/sweep every 15 minutes instead, with
// the same rules and the same records, so the page and Back to Inbox work the
// same either way. The bridge skips accounts connected here.
//
// Email bodies are read to pull out the job, deal or alert line, or to write a
// summary, and are never stored or logged.

import { createAdminClient } from "@/lib/supabase/admin";
import { seal, unseal } from "@/lib/mcp/crypto";
import { summarizeAlert, summarizeEmail } from "@/lib/mcp/mailhub";

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const MAX_EMAILS = 30;

export function gmailClient(): { id: string; secret: string } {
  const id = process.env.OMNI_GMAIL_CLIENT_ID || "";
  const secret = process.env.OMNI_GMAIL_CLIENT_SECRET || "";
  if (!id || !secret) throw new Error("OMNI_GMAIL_CLIENT_ID / OMNI_GMAIL_CLIENT_SECRET are not set");
  return { id, secret };
}

export class GmailAuthError extends Error {}

async function tokenRequest(params: Record<string, string>): Promise<Record<string, unknown>> {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) {
    if (j.error === "invalid_grant") throw new GmailAuthError("Google sign-in expired or was removed");
    throw new Error(`google token ${r.status} ${String(j.error || "")}`);
  }
  return j;
}

/** Trade the sign-in code for tokens and store the account. Returns its address. */
export async function connectGmail(userId: string, code: string, redirectUri: string): Promise<string> {
  const { id, secret } = gmailClient();
  const t = await tokenRequest({ code, client_id: id, client_secret: secret, redirect_uri: redirectUri, grant_type: "authorization_code" });
  const access = String(t.access_token || "");
  const refresh = String(t.refresh_token || "");
  if (!access || !refresh) throw new Error("Google did not return a refresh token");
  if (!String(t.scope || "").includes(GMAIL_SCOPE)) throw new Error("Gmail access was not granted");
  const p = await gfetch(access, "/profile");
  const email = String(p.emailAddress || "").toLowerCase();
  if (!email) throw new Error("no Gmail address");
  const admin = createAdminClient();
  const { error } = await admin
    .from("gmail_accounts")
    .upsert({ user_id: userId, email, refresh_token: seal(refresh), connected_at: new Date().toISOString(), last_error: "" });
  if (error) throw new Error(`store account: ${error.message}`);
  return email;
}

async function accessToken(sealed: string): Promise<string> {
  const { id, secret } = gmailClient();
  const t = await tokenRequest({ refresh_token: unseal(sealed), client_id: id, client_secret: secret, grant_type: "refresh_token" });
  return String(t.access_token || "");
}

async function gfetch(token: string, path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const r = await fetch(API + path, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init?.headers || {}) } });
  if (r.status === 401) throw new GmailAuthError("Gmail refused the sign-in");
  if (!r.ok) throw new Error(`gmail ${r.status} ${path.split("?")[0]}`);
  return r.status === 204 ? {} : ((await r.json()) as Record<string, unknown>);
}

// ---- reading an email -------------------------------------------------------

type Part = { mimeType?: string; body?: { data?: string }; parts?: Part[]; headers?: { name: string; value: string }[] };
type Mail = { id: string; subject: string; from: string; fromName: string; messageId: string; received: string; text: string; unread: boolean };

function b64(s: string): string {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function findPart(p: Part, type: string): string {
  if (p.mimeType === type && p.body?.data) return b64(p.body.data);
  for (const c of p.parts || []) {
    const t = findPart(c, type);
    if (t) return t;
  }
  return "";
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&middot;/gi, "·")
    .replace(/&amp;/gi, "&");
}

/** HTML to text the way Outlook shows it: each link as "text <url>", blocks on their own lines. */
export function htmlToText(html: string): string {
  let t = html.replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
  t = t.replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => `${inner} ${decodeEntities(href)}`);
  t = t.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li|h[1-6]|table|td|th)>/gi, "\n");
  t = t.replace(/<[^>]+>/g, " ");
  // Links were parked in ... so stripping tags above did not take them too.
  t = decodeEntities(t).replace(//g, "<").replace(//g, ">");
  return t.replace(/[ \t ]+/g, " ").replace(/(\r?\n\s*){3,}/g, "\n\n");
}

function header(p: Part, name: string): string {
  return (p.headers || []).find((h) => h.name.toLowerCase() === name)?.value || "";
}

async function readMail(token: string, id: string): Promise<Mail> {
  const m = (await gfetch(token, `/messages/${id}?format=full`)) as { id: string; internalDate?: string; labelIds?: string[]; payload: Part };
  const html = findPart(m.payload, "text/html");
  const text = html ? htmlToText(html) : findPart(m.payload, "text/plain");
  const from = header(m.payload, "from");
  const addr = (from.match(/<([^>]+)>/)?.[1] || from).trim().toLowerCase();
  const name = from.replace(/<[^>]+>/, "").replace(/"/g, "").trim() || addr;
  return {
    id: m.id,
    subject: header(m.payload, "subject"),
    from: addr,
    fromName: name,
    messageId: header(m.payload, "message-id"),
    received: new Date(Number(m.internalDate || Date.now())).toISOString(),
    text,
    unread: (m.labelIds || []).includes("UNREAD"),
  };
}

async function listIds(token: string, q: string, max: number): Promise<string[]> {
  const j = (await gfetch(token, `/messages?maxResults=${max}&q=${encodeURIComponent(q)}`)) as { messages?: { id: string }[] };
  return (j.messages || []).map((m) => m.id);
}

// ---- the parsers (same as the bridge's Parse-LinkedIn / Parse-Slickdeals) ----

type Item = { item_key: string; title: string; detail: string; extra: string; url: string };

export function cleanLine(s: string): string {
  return s.replace(/[͏​-‍­﻿]/g, "").replace(/\s+/g, " ").trim();
}

function subjectItem(m: { subject: string }): Item {
  const s = cleanLine(m.subject);
  return { item_key: "subject:" + s.toLowerCase(), title: s, detail: "", extra: "", url: "" };
}

/** One entry per job card: "Title [link]" then "Company · Location", then pay. */
export function parseLinkedIn(m: { subject: string; text: string }): Item[] {
  let t = m.text.replace(/<https?:\/\/www\.linkedin\.com\/comm\/jobs\/view\/(\d+)[^>]*>/g, " [JOB $1] ");
  t = t.replace(/<https?:\/\/[^>]*>/g, " ");
  const lines = t.split(/\r?\n/).map(cleanLine).filter(Boolean);
  const jobs: Item[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const mm = lines[i].match(/^(.*?)\s*\[JOB (\d+)\]$/);
    if (!mm) continue;
    const title = mm[1].trim();
    const id = mm[2];
    // Skip section headings that link to a job ("Jobs similar to X at Y").
    if (!title || title.includes("[JOB") || /^(View job|(New )?jobs similar to|Explore new jobs)/i.test(title) || seen.has(id)) continue;
    seen.add(id);
    const detail = lines[i + 1]?.includes(" · ") ? lines[i + 1].replace(/ · /g, " - ") : "";
    const extra = /^\$[\d,.]+K?/.test(lines[i + 2] || "") ? lines[i + 2] : "";
    jobs.push({ item_key: id, title, detail, extra, url: `https://www.linkedin.com/jobs/view/${id}/` });
  }
  // LinkedIn's recommended jobs (jobs-noreply). As HTML each card is "Title", "Company · Place", then the
  // card's link on its own line; as plain text "Title", "Company", "Place", then "View job: <url>".
  for (let i = 2; i < lines.length; i++) {
    const mm = lines[i].match(/^(?:View job:?\s*)?(?:\S*\/jobs\/view\/|\[JOB )(\d+)/i);
    if (!mm || seen.has(mm[1])) continue;
    const dot = lines[i - 1].includes(" · ");
    const title = dot ? lines[i - 2] : lines[i - 3] || "";
    const detail = dot ? lines[i - 1].replace(/ · /g, " - ") : [lines[i - 2], lines[i - 1]].filter(Boolean).join(" - ");
    if (!title || /^(https?:|-{3,}|View |\[JOB )/i.test(title) || title.includes(" · ")) continue;
    seen.add(mm[1]);
    jobs.push({ item_key: mm[1], title, detail, extra: "", url: `https://www.linkedin.com/jobs/view/${mm[1]}/` });
  }
  return jobs.length ? jobs : [subjectItem(m)];
}

export function parseSlickdeals(m: { subject: string; text: string }): Item[] {
  const it = subjectItem(m);
  const mm = m.text.match(/matches your alert for [“"]([^”"]{1,120})[”"]/);
  if (mm) it.detail = "Alert: " + mm[1];
  return [it];
}

/** Readable text for a summary: link targets out, capped. */
function bodyText(text: string): string {
  return text.replace(/<https?:\/\/[^>]*>/g, "").replace(/[͏​-‍­﻿]/g, "").replace(/[ \t]+/g, " ").slice(0, 14000);
}

const SOURCES = [
  // Saved-search alerts and LinkedIn's own recommended jobs: same job cards, same tab.
  { source: "linkedin", q: "{from:jobalerts-noreply@linkedin.com from:jobs-noreply@linkedin.com}" },
  { source: "slickdeals", q: "from:slickdeals.net" },
  { source: "capitalone", q: "from:capitalone" },
] as const;

function senderQuery(sender: string): string {
  const s = sender.toLowerCase().replace(/["\s]/g, "");
  return `from:${s.startsWith("@") ? s.slice(1) : s}`;
}

// ---- the sweep --------------------------------------------------------------

type Rec = Item & {
  source: string; received: string; entry_id: string; message_id: string; count: number;
  mailbox: string; sender?: string; summary?: string; unread: boolean;
};

export type SweepResult = { email: string; moved: number; recorded: number; full: boolean; error?: string; preview?: Rec[] };

/** Clear one account: the alert senders, then the user's own rules for it. dry = parse only, move nothing. */
export async function sweepAccount(userId: string, email: string, sealed: string, dry = false, testTrash = false, deadlineMs = Infinity): Promise<SweepResult> {
  // testTrash (dry runs only): read what is already in Trash, to check the parsers on real mail.
  const where = dry && testTrash ? "in:trash" : "in:inbox";
  const admin = createAdminClient();
  const token = await accessToken(sealed);
  const { data: keptRows } = await admin.from("gmail_kept").select("message_id").eq("user_id", userId).eq("email", email);
  const kept = new Set((keptRows || []).map((r) => r.message_id));
  const batch = new Map<string, Rec>();
  let moved = 0;

  const take = async (m: Mail, items: Item[], source: string, extra: Partial<Rec> = {}) => {
    if (!dry) await gfetch(token, `/messages/${m.id}/trash`, { method: "POST" });
    moved++;
    for (const it of items) {
      const key = `${source}|${it.item_key}`;
      const b = batch.get(key);
      if (b) {
        b.count++;
        b.unread = b.unread || m.unread;
        if (m.received > b.received) Object.assign(b, { received: m.received, entry_id: "gmail:" + m.id, message_id: m.messageId });
      } else {
        batch.set(key, { ...it, source, received: m.received, entry_id: "gmail:" + m.id, message_id: m.messageId, count: 1, mailbox: email, unread: m.unread, ...extra });
      }
    }
  };

  for (const src of SOURCES) {
    if (moved >= MAX_EMAILS || Date.now() > deadlineMs) break;
    for (const id of await listIds(token, `${src.q} ${where}`, dry && testTrash ? 8 : MAX_EMAILS)) {
      if (moved >= MAX_EMAILS || Date.now() > deadlineMs) break;
      try {
        const m = await readMail(token, id);
        if (m.messageId && kept.has(m.messageId)) continue;
        let items: Item[];
        if (src.source === "linkedin") items = parseLinkedIn(m);
        else if (src.source === "slickdeals") items = parseSlickdeals(m);
        else {
          // Each alert its own row, with what it actually says. No facts, no move.
          let facts: string;
          try {
            facts = await summarizeAlert(m.subject, m.fromName, bodyText(m.text));
          } catch {
            continue;
          }
          items = [{ ...subjectItem(m), item_key: "msg:" + (m.messageId || m.id), detail: facts }];
        }
        await take(m, items, src.source);
      } catch (e) {
        if (e instanceof GmailAuthError) throw e;
        console.error(`[gmail] skipped one ${src.source} email: ${(e as Error).message.slice(0, 80)}`);
      }
    }
  }

  const { data: rules } = await admin.from("mail_rules").select("sender,action").eq("user_id", userId).eq("mailbox", email);
  for (const rule of rules || []) {
    if (moved >= MAX_EMAILS || Date.now() > deadlineMs) break;
    if (rule.action !== "clear" && rule.action !== "summarize") continue;
    // Summaries cost a Claude call each: unread mail from the last 30 days only.
    const q = `${senderQuery(rule.sender)} ${where}${rule.action === "summarize" && !testTrash ? " is:unread newer_than:30d" : ""}`;
    try {
      for (const id of await listIds(token, q, dry && testTrash ? 2 : MAX_EMAILS)) {
        if (moved >= MAX_EMAILS || Date.now() > deadlineMs) break;
        const m = await readMail(token, id);
        if (m.messageId && kept.has(m.messageId)) continue;
        let summary = "";
        if (rule.action === "summarize") {
          try {
            summary = await summarizeEmail(m.subject, m.fromName, bodyText(m.text));
          } catch {
            continue;
          }
        }
        const kind = rule.action === "summarize" ? "summary" : "cleared";
        const subject = cleanLine(m.subject) || "(no subject)";
        await take(m, [{ item_key: "msg:" + (m.messageId || m.id), title: subject, detail: m.fromName, extra: "", url: "" }], kind, {
          sender: rule.sender,
          summary,
        });
      }
    } catch (e) {
      if (e instanceof GmailAuthError) throw e;
      console.error(`[gmail] a rule failed: ${(e as Error).message.slice(0, 80)}`);
    }
  }

  const recs = [...batch.values()];
  if (dry) return { email, moved, recorded: recs.length, full: moved >= MAX_EMAILS, preview: recs };
  if (recs.length) {
    const { error } = await admin.rpc("mail_sweep_upsert", { p_user: userId, p_items: recs });
    if (error) throw new Error(`record: ${error.message}`);
  }
  await admin.from("gmail_accounts").update({ last_sweep_at: new Date().toISOString(), last_error: "" }).eq("user_id", userId).eq("email", email);
  return { email, moved, recorded: recs.length, full: moved >= MAX_EMAILS };
}

/** Every connected account, until the backlog is done or the time runs out. */
export async function sweepAll(deadlineMs: number, dry = false, testTrash = false, onlyUser = ""): Promise<SweepResult[]> {
  const admin = createAdminClient();
  let aq = admin.from("gmail_accounts").select("user_id,email,refresh_token");
  if (onlyUser) aq = aq.eq("user_id", onlyUser);
  const { data: accounts } = await aq;
  const out: SweepResult[] = [];
  for (const a of accounts || []) {
    let total: SweepResult = { email: a.email, moved: 0, recorded: 0, full: false };
    try {
      do {
        const r = await sweepAccount(a.user_id, a.email, a.refresh_token, dry, testTrash, deadlineMs);
        total = { ...r, moved: total.moved + r.moved, recorded: total.recorded + r.recorded };
        if (dry) break;
      } while (total.full && Date.now() < deadlineMs);
    } catch (e) {
      const msg = e instanceof GmailAuthError ? "Gmail sign-in expired; connect it again" : (e as Error).message.slice(0, 200);
      total.error = msg;
      // A dead sign-in hands the account back to the PC bridge (it only skips accounts with no error).
      if (e instanceof GmailAuthError) await admin.from("gmail_accounts").update({ last_error: msg }).eq("user_id", a.user_id).eq("email", a.email);
      console.error(`[gmail] sweep failed: ${msg}`);
    }
    out.push(total);
  }
  // New LinkedIn jobs get their territory check here, so ones outside the user's
  // territory are hidden even while the PC is off. The PC still adds the job's
  // details (pay, area, company) from LinkedIn when it is next on.
  if (!dry) {
    for (const userId of [...new Set((accounts || []).map((a) => a.user_id as string))]) {
      await checkNewJobs(userId, deadlineMs).catch((e) => console.error(`[gmail] territory check failed: ${(e as Error).message.slice(0, 120)}`));
    }
  }
  return out;
}

/** Territory for LinkedIn jobs that have none yet, from the title and listing line. */
export async function checkNewJobs(userId: string, deadlineMs = Infinity): Promise<number> {
  const admin = createAdminClient();
  const { data: settings } = await admin.from("mail_settings").select("home_location").eq("user_id", userId).maybeSingle();
  const home = String(settings?.home_location || "");
  if (!home) return 0;
  const { data: jobs } = await admin.from("mail_sweep_items").select("id,title,detail").eq("user_id", userId).eq("source", "linkedin").eq("fit", "")
    .gte("last_received", new Date(Date.now() - 21 * 86400_000).toISOString()).order("first_seen", { ascending: false }).limit(40);
  // Imported here: mailhub imports the PC relay, which imports this file.
  const { jobTerritory } = await import("@/lib/mcp/mailhub");
  let n = 0;
  const list = jobs || [];
  for (let i = 0; i < list.length && Date.now() < deadlineMs - 5000; i += 5) {
    await Promise.all(list.slice(i, i + 5).map(async (j) => {
      const fit = await jobTerritory(j.title, j.detail, home).catch(() => "");
      if (!fit) return;
      await admin.from("mail_sweep_items").update({ fit }).eq("id", j.id).eq("user_id", userId).eq("fit", "");
      n++;
    }));
  }
  await fillJobDetails(userId, home, deadlineMs).catch((e) => console.error(`[gmail] job details failed: ${(e as Error).message.slice(0, 120)}`));
  return n;
}

/**
 * Details (area, pay, where, company) for jobs the user would see, found on the
 * open web, so they don't wait for the PC. Jobs outside the territory are hidden
 * and skipped. A posting the search can't find is left for the PC.
 */
async function fillJobDetails(userId: string, home: string, deadlineMs: number): Promise<void> {
  const admin = createAdminClient();
  const { data: jobs } = await admin.from("mail_sweep_items").select("id,title,detail,extra").eq("user_id", userId).eq("source", "linkedin")
    .eq("summary", "").in("fit", ["in", "not stated"]).is("seen_at", null).is("web_checked_at", null)
    .gte("last_received", new Date(Date.now() - 21 * 86400_000).toISOString()).order("first_seen", { ascending: false }).limit(8);
  const { searchJobText, enrichJob } = await import("@/lib/mcp/mailhub");
  for (const job of jobs || []) {
    if (Date.now() > deadlineMs - 40_000) break;
    const found = await searchJobText(job.title, job.detail).catch(() => "");
    await admin.from("mail_sweep_items").update({ web_checked_at: new Date().toISOString() }).eq("id", job.id).eq("user_id", userId);
    if (!found) continue;
    const j = await enrichJob(job.title, job.detail, found, home);
    const lines = [
      `- Area: ${j.area || "Not stated"}`,
      j.pay || job.extra ? `- Pay: ${j.pay || job.extra}` : "- Pay: not posted",
      j.where ? `- Where: ${j.where}` : "",
      j.company ? `- Company: ${j.company}` : "",
    ].filter(Boolean);
    await admin.from("mail_sweep_items")
      .update({ summary: lines.join("\n"), fit: j.territory, ...(j.pay && !job.extra ? { extra: j.pay.slice(0, 200) } : {}) })
      .eq("id", job.id).eq("user_id", userId).eq("summary", "");
  }
}

/** Back to Inbox for an email this account's Trash holds, found by Gmail id or Message-ID. */
export async function restoreGmail(userId: string, email: string, gmailId: string, messageId: string): Promise<{ already: boolean } | null> {
  const admin = createAdminClient();
  const { data: acc } = await admin.from("gmail_accounts").select("refresh_token,last_error").eq("user_id", userId).eq("email", email).maybeSingle();
  if (!acc || acc.last_error) return null;
  const token = await accessToken(acc.refresh_token);
  let id = gmailId;
  if (!id && messageId) {
    const inInbox = await listIds(token, `rfc822msgid:${messageId} in:inbox`, 1);
    if (inInbox.length) {
      await admin.from("gmail_kept").upsert({ user_id: userId, email, message_id: messageId });
      return { already: true };
    }
    id = (await listIds(token, `rfc822msgid:${messageId} in:trash`, 1))[0] || "";
  }
  if (!id) throw new Error("That email is no longer in Trash; Gmail empties it after 30 days.");
  const m = (await gfetch(token, `/messages/${id}?format=minimal`)) as { labelIds?: string[] };
  const labels = m.labelIds || [];
  if (labels.includes("INBOX") && !labels.includes("TRASH")) {
    if (messageId) await admin.from("gmail_kept").upsert({ user_id: userId, email, message_id: messageId });
    return { already: true };
  }
  await gfetch(token, `/messages/${id}/untrash`, { method: "POST" });
  await gfetch(token, `/messages/${id}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: ["INBOX"] }) });
  if (messageId) await admin.from("gmail_kept").upsert({ user_id: userId, email, message_id: messageId });
  return { already: false };
}

// ---- search ---------------------------------------------------------------------

export type Found = {
  mailbox: string; folder: string; kind: string; subject: string; from_name: string; from_email: string;
  received_utc: string; message_id: string; gmail_id: string; attachments: number; unread: boolean; preview: string; link: string;
};

/** Search one connected Gmail account everywhere (Inbox, archived, Sent, Trash, Spam), newest first. */
export async function findGmail(email: string, sealed: string, query: string, max = 15): Promise<Found[]> {
  const token = await accessToken(sealed);
  const j = (await gfetch(token, `/messages?maxResults=${max}&includeSpamTrash=true&q=${encodeURIComponent(query)}`)) as { messages?: { id: string }[] };
  const ids = (j.messages || []).map((m) => m.id);
  const out = await Promise.all(ids.map(async (id) => {
    const m = (await gfetch(token, `/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Message-ID`)) as {
      id: string; internalDate?: string; labelIds?: string[]; snippet?: string; payload: Part & { parts?: Part[] };
    };
    const labels = m.labelIds || [];
    const from = header(m.payload, "from");
    const addr = (from.match(/<([^>]+)>/)?.[1] || from).trim().toLowerCase();
    const [folder, kind] = labels.includes("TRASH") ? ["Trash", "deleted"] : labels.includes("SPAM") ? ["Spam", "junk"]
      : labels.includes("INBOX") ? ["Inbox", "inbox"] : labels.includes("SENT") ? ["Sent", "sent"] : ["Archived", "archive"];
    return {
      mailbox: email, folder, kind,
      subject: header(m.payload, "subject"),
      from_name: from.replace(/<[^>]+>/, "").replace(/"/g, "").trim() || addr,
      from_email: addr,
      received_utc: new Date(Number(m.internalDate || 0)).toISOString(),
      message_id: header(m.payload, "message-id"),
      gmail_id: m.id,
      attachments: 0,
      unread: labels.includes("UNREAD"),
      preview: decodeEntities(m.snippet || "").slice(0, 160),
      link: `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(email)}#all/${m.id}`,
    } satisfies Found;
  }));
  return out;
}