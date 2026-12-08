import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { sha256 } from "@/lib/mcp/crypto";
import { sendPushToUser } from "@/lib/push";

export const runtime = "nodejs";
export const maxDuration = 60;

const PAGE = "https://claude.ai/artifact/BKCD6MEsE6unBm6PKGjA4v";
const HOURS = [8, 17]; // Los Angeles time, the same as the PC's notification
const LABEL: Record<string, string> = { cleared: "cleared", summary: "summarized", linkedin: "LinkedIn jobs", capitalone: "Capital One", slickdeals: "Slickdeals" };

// Hourly from pg_cron (Vercel Hobby crons are daily only); at 8am and 5pm Los
// Angeles time it pushes "Mail to review" to every phone or browser the user
// turned notifications on for in Omni's Settings. The count is the Cleared Mail
// page's own and keeps adding up until items are marked seen there; nothing
// waiting, no push. ?force=1 sends now whatever the hour.
export async function POST(req: Request) {
  const key = req.headers.get("x-omni-cron") || "";
  if (!key) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const admin = createAdminClient();
  const { data: k } = await admin.from("cron_keys").select("token_hash").eq("name", "review_push").maybeSingle();
  if (!k || k.token_hash !== sha256(key)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const force = new URL(req.url).searchParams.get("force") === "1";
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }).format(new Date()));
  if (!force && !HOURS.includes(hour)) return NextResponse.json({ skipped: `hour ${hour}` });
  const { data: users } = await admin.from("push_subscriptions").select("user_id");
  const sent: Record<string, number> = {};
  for (const userId of [...new Set((users || []).map((u) => u.user_id as string))]) {
    const { data } = await admin.rpc("mail_review_pending", { p_user: userId });
    const p = data as { total: number; counts: Record<string, number>; top: { title: string }[] } | null;
    if (!p || !p.total) continue;
    const parts = Object.entries(p.counts).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${n} ${LABEL[s] || s}`);
    const body = [parts.join(", "), p.top[0]?.title].filter(Boolean).join("\n");
    sent[userId] = await sendPushToUser(userId, { title: `Mail to review: ${p.total}`, body, link: PAGE });
  }
  return NextResponse.json({ hour, sent: Object.values(sent).reduce((a, b) => a + b, 0) });
}