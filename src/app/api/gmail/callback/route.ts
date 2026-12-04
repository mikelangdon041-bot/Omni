import { NextResponse } from "next/server";
import { routeAuth } from "@/lib/supabase/route";
import { connectGmail } from "@/lib/gmail";

export const runtime = "nodejs";

function page(title: string, text: string, status = 200) {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;line-height:1.5"><h1 style="font-size:22px">${esc(title)}</h1><p>${esc(text)}</p></body>`;
  const res = new NextResponse(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
  res.cookies.set("gmail_oauth_state", "", { path: "/api/gmail", maxAge: 0 });
  return res;
}

// Google sends the user back here after "Connect Gmail".
export async function GET(req: Request) {
  const url = new URL(req.url);
  const [state, uid] = (req.headers.get("cookie")?.match(/(?:^|;\s*)gmail_oauth_state=([^;]+)/)?.[1] || "").split(".");
  const { user } = await routeAuth(req);
  if (url.searchParams.get("error")) return page("Gmail not connected", "Google sign-in was cancelled. Nothing changed.");
  if (!user || !state || state !== url.searchParams.get("state") || uid !== user.id) {
    return page("Gmail not connected", "This sign-in link expired or came from another browser. Start again from Connect Gmail.", 400);
  }
  const code = url.searchParams.get("code") || "";
  try {
    const email = await connectGmail(user.id, code, `${url.origin}/api/gmail/callback`);
    return page("Gmail connected", `${email} is connected. Omni clears it every 15 minutes, even with your PC off. You can close this tab.`);
  } catch (e) {
    console.error(`[gmail] connect failed: ${(e as Error).message.slice(0, 120)}`);
    return page("Gmail not connected", "Google sign-in worked but Omni couldn't finish. Make sure the Gmail box was ticked, then try again.", 502);
  }
}
