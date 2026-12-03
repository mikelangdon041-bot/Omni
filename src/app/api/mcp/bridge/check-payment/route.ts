import { NextResponse } from "next/server";
import { bridgeUser, checkPaymentEmail } from "@/lib/mcp/mailhub";

export const runtime = "nodejs";
export const maxDuration = 60;

// The Omni bridge asks whether an email that mentions a failed or overdue
// payment really is one (offers' fine print says "past due" too). Bridge-token
// auth; the email text is used for this one call and not stored or logged.
export async function POST(req: Request) {
  const userId = await bridgeUser(req);
  if (!userId) return NextResponse.json({ error: "unknown bridge" }, { status: 401 });
  let body: { subject?: unknown; from?: unknown; text?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  try {
    const verdict = await checkPaymentEmail(String(body.subject || ""), String(body.from || ""), String(body.text || ""));
    return NextResponse.json(verdict);
  } catch (e) {
    console.error(`[mcp] payment check failed: ${(e as Error).name}`);
    return NextResponse.json({ error: "check failed" }, { status: 502 });
  }
}
