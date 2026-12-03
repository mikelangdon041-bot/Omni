import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { bridgeUser, enrichJob } from "@/lib/mcp/mailhub";

export const runtime = "nodejs";
export const maxDuration = 60;

// The Omni bridge opens a LinkedIn job page from the PC (LinkedIn serves it to
// a home connection, not to a data centre) and sends its text here; Claude
// pulls out the disease area, pay, location and what the company does, kept
// on the job's row as summary lines. The page text itself is not stored.
export async function POST(req: Request) {
  const userId = await bridgeUser(req);
  if (!userId) return NextResponse.json({ error: "unknown bridge" }, { status: 401 });
  let body: { id?: unknown; text?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const id = String(body.id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "bad id" }, { status: 400 });
  const admin = createAdminClient();
  const { data: job } = await admin.from("mail_sweep_items").select("id,title,detail,extra").eq("id", id).eq("user_id", userId).eq("source", "linkedin").maybeSingle();
  if (!job) return NextResponse.json({ error: "no such job" }, { status: 404 });
  const text = String(body.text || "");
  try {
    let lines: string[];
    let pay = "";
    if (text.trim().length < 200) {
      lines = ["- Couldn't open the job page; open it on LinkedIn for details."];
    } else {
      const j = await enrichJob(job.title, job.detail, text);
      pay = j.pay;
      lines = [
        `- Area: ${j.area || "Not stated"}`,
        j.pay || job.extra ? `- Pay: ${j.pay || job.extra}` : "- Pay: not posted",
        j.where ? `- Where: ${j.where}` : "",
        j.company ? `- Company: ${j.company}` : "",
      ].filter(Boolean);
    }
    await admin
      .from("mail_sweep_items")
      .update({ summary: lines.join("\n"), ...(pay && !job.extra ? { extra: pay.slice(0, 200) } : {}) })
      .eq("id", id)
      .eq("user_id", userId);
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error(`[mcp] job enrich failed: ${(e as Error).name}`);
    return NextResponse.json({ error: "enrich failed" }, { status: 502 });
  }
}
