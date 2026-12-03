import { NextResponse } from "next/server";
import { bridgeUser } from "@/lib/mcp/mailhub";
import { planTravel, type CalEvent, type TravelEmail } from "@/lib/mcp/travel";

export const runtime = "nodejs";
export const maxDuration = 300;

// The Omni bridge sends its travel emails and calendar flight events; Claude
// works out what's booked now and the answer says what to add and remove.
// Bridge-token auth; the emails are used for this one call and not stored.
export async function POST(req: Request) {
  const userId = await bridgeUser(req);
  if (!userId) return NextResponse.json({ error: "unknown bridge" }, { status: 401 });
  let body: { emails?: unknown; events?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const emails = (Array.isArray(body.emails) ? body.emails : []).slice(0, 150).map((e) => {
    const x = e as Record<string, unknown>;
    return { received: String(x.received || ""), from: String(x.from || ""), subject: String(x.subject || ""), text: String(x.text || "") } as TravelEmail;
  });
  const events = (Array.isArray(body.events) ? body.events : []).slice(0, 200).map((e) => {
    const x = e as Record<string, unknown>;
    return {
      id: String(x.id || ""),
      subject: String(x.subject || ""),
      start_utc: String(x.start_utc || ""),
      end_utc: String(x.end_utc || ""),
      location: String(x.location || ""),
      organizer: String(x.organizer || ""),
      omni: x.omni === true,
    } as CalEvent;
  }).filter((e) => e.id);
  try {
    return NextResponse.json(await planTravel(userId, emails, events));
  } catch (e) {
    console.error(`[mcp] travel plan failed: ${(e as Error).name} ${(e as Error).message?.slice(0, 80)}`);
    return NextResponse.json({ error: "plan failed" }, { status: 502 });
  }
}
