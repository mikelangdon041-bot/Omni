import { NextResponse } from "next/server";
import { bridgeUser, summarizeAlert, summarizeEmail } from "@/lib/mcp/mailhub";

export const runtime = "nodejs";
export const maxDuration = 60;

// The Omni bridge asks for a summary of an email before it clears a sender
// the user chose to summarize. Authenticated with the PC's own bridge token.
// The email text is used for this one call and not stored or logged.
export async function POST(req: Request) {
  const userId = await bridgeUser(req);
  if (!userId) return NextResponse.json({ error: "unknown bridge" }, { status: 401 });
  let body: { subject?: unknown; from?: unknown; text?: unknown; mode?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const text = typeof body.text === "string" ? body.text : "";
  if (!text.trim()) return NextResponse.json({ error: "no text" }, { status: 400 });
  try {
    // mode "alert": one sentence with the facts (Capital One and similar account alerts).
    const summary =
      body.mode === "alert"
        ? await summarizeAlert(String(body.subject || ""), String(body.from || ""), text)
        : await summarizeEmail(String(body.subject || ""), String(body.from || ""), text);
    return NextResponse.json({ summary });
  } catch (e) {
    console.error(`[mcp] summarize failed: ${(e as Error).name}`);
    return NextResponse.json({ error: "summary failed" }, { status: 502 });
  }
}
