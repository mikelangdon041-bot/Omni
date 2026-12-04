import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { sha256 } from "@/lib/mcp/crypto";
import { sweepAll } from "@/lib/gmail";

export const runtime = "nodejs";
export const maxDuration = 300;

// Every 15 minutes (pg_cron + pg_net in Supabase; Vercel Hobby crons are daily
// only): clear each connected Gmail account. The caller sends a key whose
// SHA-256 is in cron_keys. ?dry=1 parses and reports without moving anything; ?dry=1&trash=1 reads Trash instead.
export async function POST(req: Request) {
  const key = req.headers.get("x-omni-cron") || "";
  if (!key) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { data } = await createAdminClient().from("cron_keys").select("token_hash").eq("name", "gmail_sweep").maybeSingle();
  if (!data || data.token_hash !== sha256(key)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const dry = new URL(req.url).searchParams.get("dry") === "1";
  const testTrash = dry && new URL(req.url).searchParams.get("trash") === "1";
  const results = await sweepAll(Date.now() + 240_000, dry, testTrash);
  return NextResponse.json({ results });
}
