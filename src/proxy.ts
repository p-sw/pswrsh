import { NextResponse, type NextRequest } from "next/server";
import { findSession, SESSION_COOKIE } from "./server/sessions.ts";
import { ensureSetupToken, isSetupComplete } from "./server/setup.ts";

const SETUP_PATHS = ["/setup", "/api/setup"];
/** Reachable without a login. */
const PUBLIC_PATHS = ["/login", "/signup", "/forgot", "/api/login", "/api/logout", "/api/signup", "/api/reset", "/api/passkeys/login", "/.well-known", "/api/oauth/metadata", "/api/oauth/resource", "/api/oauth/register", "/api/oauth/token", "/api/oauth/revoke"];
/** Pages a logged-in user has no use for. */
const LOGGED_OUT_PAGES = ["/login", "/signup", "/forgot"];

function under(pathname: string, prefixes: string[]) {
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(prefix + "/"));
}

/** The ?next= path a login page should return to, when it is a path on this site. */
function safeNext(request: NextRequest) {
  const next = request.nextUrl.searchParams.get("next");
  return next && next.startsWith("/") && !next.startsWith("//") && !next.includes("\\") ? next : "/";
}

function deny(request: NextRequest, to: string, status: number) {
  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: status === 401 ? "login_required" : "not_available" }, { status });
  }
  return NextResponse.redirect(new URL(to, request.url));
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (!isSetupComplete()) {
    ensureSetupToken();
    return under(pathname, SETUP_PATHS) ? NextResponse.next() : deny(request, "/setup", 503);
  }
  if (under(pathname, SETUP_PATHS)) return deny(request, "/", 404);

  const user = findSession(request.cookies.get(SESSION_COOKIE)?.value);
  if (user && under(pathname, LOGGED_OUT_PAGES)) return NextResponse.redirect(new URL(safeNext(request), request.url));
  if (!user && !under(pathname, PUBLIC_PATHS)) {
    // A page (such as the OAuth consent screen) comes back to itself after login.
    const back = pathname + request.nextUrl.search;
    return deny(request, pathname === "/" ? "/login" : `/login?next=${encodeURIComponent(back)}`, 401);
  }
  return NextResponse.next();
}

export const config = {
  // Static assets and the gateway WebSocket do not go through account checks here.
  // The gateway checks the session cookie (/ws) or the agent's bearer token (/mcp) itself.
  matcher: ["/((?!_next/|ws$|mcp$|favicon\\.ico$|.*\\.(?:svg|png|ico|txt)$).*)"],
};
