import type { NextRequest } from "next/server";
import { approveAuthorization, parseAuthorizeRequest, redirectWith } from "@/server/agent-consent.ts";
import { secondFactorsOf } from "@/server/login.ts";
import { appOrigin, clientIp, currentUser, fail, fromOwnPage, ok, readJson } from "@/server/http.ts";

/** The consent screen asks what is being requested before it shows anything. */
export async function GET(request: NextRequest) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  const params = Object.fromEntries(request.nextUrl.searchParams);
  const origin = appOrigin(request);
  const parsed = parseAuthorizeRequest(params, origin);
  if ("error" in parsed) {
    if (!parsed.redirect) return fail(400, parsed.error);
    // A malformed request from a known client goes back to it; the screen offers that link.
    return ok({
      invalid: parsed.error,
      redirect: redirectWith(parsed.redirect, { error: parsed.error, state: parsed.state, iss: origin }),
    });
  }
  const { client, redirectUri, state } = parsed.ok;
  return ok({
    client: { name: client.name, redirectHost: new URL(redirectUri).host },
    totp: secondFactorsOf(user.id).includes("totp"),
    deny: redirectWith(redirectUri, { error: "access_denied", state, iss: origin }),
  });
}

/** The user approved. Creates the grant and answers with the redirect carrying the code. */
export async function POST(request: NextRequest) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  if (!fromOwnPage(request)) return fail(403, "bad_origin");
  const body = await readJson(request);
  const result = await approveAuthorization(user.id, body, clientIp(request), appOrigin(request));
  return Response.json(result.body, { status: result.status, headers: { "cache-control": "no-store" } });
}
