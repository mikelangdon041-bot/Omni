import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { routeAuth } from "@/lib/supabase/route";
import { GMAIL_SCOPE, gmailClient } from "@/lib/gmail";

export const runtime = "nodejs";

// "Connect Gmail": send the signed-in Omni user to Google's sign-in, asking
// for gmail.modify (read and move to Trash; never send). ?hint=address
// preselects the Google account.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const { user } = await routeAuth(req);
  if (!user) return NextResponse.redirect(new URL(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, url.origin));
  const state = randomBytes(24).toString("base64url");
  const g = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  g.search = new URLSearchParams({
    client_id: gmailClient().id,
    redirect_uri: `${url.origin}/api/gmail/callback`,
    response_type: "code",
    scope: GMAIL_SCOPE,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "false",
    state,
    ...(url.searchParams.get("hint") ? { login_hint: url.searchParams.get("hint")! } : {}),
  }).toString();
  const res = NextResponse.redirect(g.toString());
  res.cookies.set("gmail_oauth_state", `${state}.${user.id}`, { httpOnly: true, secure: true, sameSite: "lax", path: "/api/gmail", maxAge: 600 });
  return res;
}
