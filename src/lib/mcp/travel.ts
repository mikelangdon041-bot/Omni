// Travel: which flights the user is booked on right now, and keeping the work
// calendar to exactly those. SERVER ONLY.
//
// Airline and travel-agency email is a trail of bookings, holds, changes and
// cancellations, and every change adds another calendar event (Outlook's own
// "events from email" plus the agency's invites). Rules can't untangle that,
// so Claude reads the whole trail with the calendar's flight events and says
// what is booked now, which event stands for each flight, and which events are
// stale or duplicates. Missing flights are added at once (adding is safe);
// removals wait for the user's approval until they turn automatic clean-up on.

import { anthropic } from "@/lib/anthropic";
import { createAdminClient } from "@/lib/supabase/admin";
import { ToolError } from "./errors";
import { MAIL_MODEL } from "./mailhub";
import { relay } from "./pc";

type Args = Record<string, unknown>;
type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

export interface TravelEmail {
  received: string;
  from: string;
  subject: string;
  text: string;
}
export interface CalEvent {
  id: string;
  subject: string;
  start_utc: string;
  end_utc: string;
  location: string;
  organizer: string;
  omni: boolean;
}

const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["flights", "removals"],
  properties: {
    flights: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["airline", "flight_number", "origin", "destination", "depart_utc", "arrive_utc", "depart_local", "arrive_local", "confirmation", "existing_event_id"],
        properties: {
          airline: { type: "string" },
          flight_number: { type: "string" },
          origin: { type: "string" },
          destination: { type: "string" },
          depart_utc: { type: "string" },
          arrive_utc: { type: "string" },
          depart_local: { type: "string" },
          arrive_local: { type: "string" },
          confirmation: { type: "string" },
          existing_event_id: { type: "string" },
        },
      },
    },
    removals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["event_id", "reason"],
        properties: { event_id: { type: "string" }, reason: { type: "string" } },
      },
    },
  },
};

interface PlannedFlight {
  airline: string;
  flight_number: string;
  origin: string;
  destination: string;
  depart_utc: string;
  arrive_utc: string;
  depart_local: string;
  arrive_local: string;
  confirmation: string;
  existing_event_id: string;
}

const airlineCode = (airline: string, number: string) => {
  const m = /^([A-Z0-9]{2})\s*\d+/i.exec(number.trim());
  if (m) return m[1].toUpperCase();
  const known: Record<string, string> = { delta: "DL", united: "UA", american: "AA", alaska: "AS", southwest: "WN", jetblue: "B6", hawaiian: "HA", frontier: "F9", spirit: "NK" };
  const k = Object.keys(known).find((n) => airline.toLowerCase().includes(n));
  return k ? known[k] : airline.slice(0, 2).toUpperCase();
};
const flightKey = (f: PlannedFlight) =>
  `${airlineCode(f.airline, f.flight_number)}${f.flight_number.replace(/\D/g, "")}-${f.depart_utc.slice(0, 10)}`;

/**
 * Read the trail, return what to add and remove. Called by the bridge through
 * /api/mcp/bridge/travel-plan; keeps the flights and proposed fixes.
 */
export async function planTravel(userId: string, emails: TravelEmail[], events: CalEvent[]) {
  const now = new Date();
  const res = await anthropic().messages.create({
    model: MAIL_MODEL,
    max_tokens: 16000,
    output_config: { effort: "medium", format: { type: "json_schema", schema: PLAN_SCHEMA } },
    system: [
      "You keep one traveler's work calendar matching the flights they are booked on right now.",
      "You get (1) their airline and travel-agency emails from the last 60 days, oldest first: bookings, holds, receipts, check-in notices, changes, schedule changes and cancellations, and (2) the flight-looking events on their calendar from today on, each with an id.",
      "flights: every flight segment they are booked on now that departs after the current time. A later change, rebooking, schedule change or cancellation replaces what came before: a changed flight appears only in its new form, a cancelled one not at all, a hold never confirmed not at all. depart_utc and arrive_utc are ISO 8601 in UTC (convert from each airport's local time, minding daylight saving); depart_local and arrive_local read like 'Wed Dec 3, 4:35 PM SFO'. flight_number like 'DL 2267'. origin and destination are airport codes. confirmation is the airline record locator (6 characters) if known, else the agency itinerary number, else ''. existing_event_id: the id of the one calendar event that already shows this exact flight at the right time ('' if none). Prefer an event marked omni=true; otherwise one whose times are right.",
      "removals: calendar events for flights that are no longer booked (changed away, cancelled, never confirmed), and extra events for a flight that already has its existing_event_id. Only events in the list you were given; never hotels, rental cars, meetings or anything that is not a flight; leave alone any event you are unsure about. reason: one short plain sentence, e.g. 'Changed to DL 2267 on Dec 3.' or 'Duplicate of the Egencia invite for DL 1715.'",
    ].join("\n"),
    messages: [
      {
        role: "user",
        content: [
          `Current time: ${now.toISOString()}`,
          "",
          "EMAILS (oldest first):",
          ...emails.map((e, i) => `--- email ${i + 1} | ${e.received} | from ${e.from}\nSubject: ${e.subject}\n${e.text.slice(0, 2500)}`),
          "",
          "CALENDAR FLIGHT EVENTS:",
          ...events.map((e) => `- id=${e.id} | ${e.start_utc} to ${e.end_utc} UTC | ${e.subject} | ${e.location} | organizer ${e.organizer} | omni=${e.omni}`),
        ].join("\n"),
      },
    ],
  });
  if (res.stop_reason === "refusal") throw new Error("travel plan refused");
  const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  const plan = JSON.parse(text) as { flights: PlannedFlight[]; removals: { event_id: string; reason: string }[] };

  const known = new Map(events.map((e) => [e.id, e]));
  const future = (iso: string) => !Number.isNaN(Date.parse(iso)) && Date.parse(iso) > now.getTime();
  const flights = plan.flights.filter((f) => future(f.depart_utc) && !Number.isNaN(Date.parse(f.arrive_utc)));
  const keepIds = new Set(flights.map((f) => f.existing_event_id).filter((id) => known.has(id)));
  // Only events we sent, only future ones, never one a current flight is using.
  const removals = plan.removals.filter((r) => known.has(r.event_id) && !keepIds.has(r.event_id) && future(known.get(r.event_id)!.start_utc));

  const admin = createAdminClient();
  await admin.from("travel_flights").delete().eq("user_id", userId);
  if (flights.length) {
    await admin.from("travel_flights").upsert(
      flights.map((f) => ({
        user_id: userId,
        flight_key: flightKey(f),
        airline: f.airline,
        flight_number: f.flight_number,
        origin: f.origin,
        destination: f.destination,
        depart_utc: f.depart_utc,
        arrive_utc: f.arrive_utc,
        depart_local: f.depart_local,
        arrive_local: f.arrive_local,
        confirmation: f.confirmation,
        updated_at: now.toISOString(),
      })),
      { onConflict: "user_id,flight_key" },
    );
  }

  const { data: settings } = await admin.from("travel_settings").select("auto_cleanup").eq("user_id", userId).maybeSingle();
  const auto = !!settings?.auto_cleanup;
  await admin.from("travel_settings").upsert({ user_id: userId, auto_cleanup: auto, last_plan_at: now.toISOString() }, { onConflict: "user_id" });

  // Fixes the user already approved (or all, once clean-up is automatic) go to the PC now.
  const { data: prior } = await admin.from("travel_fixes").select("entry_id,status").eq("user_id", userId);
  const statusOf = new Map((prior || []).map((p) => [p.entry_id as string, p.status as string]));
  // Proposals that no longer apply (the event is gone or now matches a flight) are dropped.
  const stale = (prior || []).filter((p) => p.status === "proposed" && !removals.some((r) => r.event_id === p.entry_id)).map((p) => p.entry_id as string);
  if (stale.length) await admin.from("travel_fixes").delete().eq("user_id", userId).in("entry_id", stale);

  const removeNow: string[] = [];
  for (const r of removals) {
    const ev = known.get(r.event_id)!;
    const st = statusOf.get(r.event_id);
    if (st === "dismissed" || st === "applied") continue;
    const go = auto || st === "approved";
    if (go) removeNow.push(r.event_id);
    await admin.from("travel_fixes").upsert(
      { user_id: userId, entry_id: r.event_id, subject: ev.subject, start_utc: ev.start_utc, reason: r.reason, status: go ? "applied" : "proposed" },
      { onConflict: "user_id,entry_id" },
    );
  }

  const creates = flights
    .filter((f) => !keepIds.has(f.existing_event_id))
    .map((f) => ({
      flight_key: flightKey(f),
      subject: `Flight ${f.flight_number} ${f.origin} to ${f.destination}${f.confirmation ? ` (${f.confirmation})` : ""}`,
      start_utc: f.depart_utc,
      end_utc: f.arrive_utc,
      location: `${f.origin} airport`,
      body: `${f.airline} ${f.flight_number}\nDeparts ${f.depart_local}\nArrives ${f.arrive_local}${f.confirmation ? `\nConfirmation ${f.confirmation}` : ""}\n\nKept up to date by Omni from your travel emails.`,
    }));
  return { creates, removes: removeNow, flights: flights.length, proposed: removals.length - removeNow.length };
}

// -------------------------------------------------------------------- tools

export const TRAVEL_TOOLS = [
  {
    name: "list_trips",
    title: "List booked flights",
    description:
      "The flights the user is booked on now (rebuilt from their airline and travel-agency emails, with changes and cancellations applied), and any calendar fixes waiting for approval: stale or duplicate flight events to remove.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apply_travel_fixes",
    title: "Clean up flight events",
    description:
      "Remove the stale or duplicate flight events list_trips proposed (they go to Deleted Items), or dismiss one. automatic: true also makes future clean-ups happen without asking. Only when the user asks.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "Fix ids from list_trips. Omit for all proposed fixes." },
        dismiss: { type: "boolean", description: "Keep these events instead of removing them." },
        automatic: { type: "boolean", description: "From now on, remove stale and duplicate flight events without asking." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];
const TRAVEL_NAMES = new Set(TRAVEL_TOOLS.map((t) => t.name));
export const isTravelTool = (name: string) => TRAVEL_NAMES.has(name);

async function listTrips(userId: string): Promise<Result> {
  const admin = createAdminClient();
  const [{ data: flights }, { data: fixes }, { data: settings }] = await Promise.all([
    admin.from("travel_flights").select("flight_key,airline,flight_number,origin,destination,depart_utc,arrive_utc,depart_local,arrive_local,confirmation").eq("user_id", userId).order("depart_utc"),
    admin.from("travel_fixes").select("id,subject,start_utc,reason,status").eq("user_id", userId).in("status", ["proposed"]).order("start_utc"),
    admin.from("travel_settings").select("auto_cleanup,last_plan_at").eq("user_id", userId).maybeSingle(),
  ]);
  const f = (flights || []).filter((x) => x.depart_utc && Date.parse(x.depart_utc) > Date.now());
  const lines = [f.length ? `Booked flights (${f.length}):` : "No upcoming flights found in the travel emails."];
  for (const x of f) lines.push(`- ${x.depart_local} -> ${x.arrive_local}: ${x.flight_number} ${x.origin}-${x.destination}${x.confirmation ? ` (${x.confirmation})` : ""}`);
  if ((fixes || []).length) {
    lines.push("", "Calendar fixes waiting for approval:");
    for (const x of fixes || []) lines.push(`- remove "${x.subject}" (${x.start_utc ? new Date(x.start_utc).toISOString().slice(0, 16).replace("T", " ") : ""} UTC): ${x.reason}  [id ${x.id}]`);
  }
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: { flights: f, fixes: fixes || [], automatic: !!settings?.auto_cleanup, checked: settings?.last_plan_at || null },
  };
}

async function applyFixes(userId: string, args: Args): Promise<Result> {
  const admin = createAdminClient();
  const ids = Array.isArray(args.ids) ? (args.ids as unknown[]).map(String) : null;
  const dismiss = args.dismiss === true;
  if (args.automatic === true) {
    await admin.from("travel_settings").upsert({ user_id: userId, auto_cleanup: true }, { onConflict: "user_id" });
  }
  let q = admin.from("travel_fixes").select("id,entry_id,subject").eq("user_id", userId).eq("status", "proposed");
  if (ids) q = q.in("id", ids);
  const { data: fixes } = await q;
  if (!fixes?.length) {
    return { content: [{ type: "text", text: args.automatic === true ? "Automatic clean-up is on. Nothing is waiting right now." : "No calendar fixes are waiting." }], structuredContent: { removed: 0, dismissed: 0, automatic: args.automatic === true } };
  }
  if (dismiss) {
    await admin.from("travel_fixes").update({ status: "dismissed" }).in("id", fixes.map((x) => x.id));
    return { content: [{ type: "text", text: `Kept ${fixes.length} event${fixes.length === 1 ? "" : "s"}; they won't be suggested again.` }], structuredContent: { removed: 0, dismissed: fixes.length } };
  }
  const out = await relay(userId, "travel_remove", { ids: fixes.map((x) => x.entry_id) });
  const removed = Number(out.removed || 0);
  await admin.from("travel_fixes").update({ status: "applied" }).in("id", fixes.map((x) => x.id));
  return {
    content: [{ type: "text", text: `Removed ${removed} flight event${removed === 1 ? "" : "s"} (in Deleted Items if you need one back).${args.automatic === true ? " From now on this happens automatically." : ""}` }],
    structuredContent: { removed, dismissed: 0, automatic: args.automatic === true },
  };
}

export async function callTravelTool(userId: string, name: string, args: Args): Promise<Result> {
  try {
    if (name === "list_trips") return await listTrips(userId);
    if (name === "apply_travel_fixes") return await applyFixes(userId, args || {});
    throw new ToolError(`Unknown tool: ${name}`);
  } catch (e) {
    if (e instanceof ToolError) return { content: [{ type: "text", text: e.message }], isError: true };
    console.error(`[mcp] ${name} failed: ${(e as Error).message?.slice(0, 120)}`);
    return { content: [{ type: "text", text: "Something went wrong. Try again." }], isError: true };
  }
}
