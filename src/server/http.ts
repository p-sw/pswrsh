// Helpers for the account route handlers.
import { NextResponse, type NextRequest } from "next/server";
import { ALLOWED_ORIGINS, requestOrigin } from "./origins.ts";
import { createSession, findSession, SESSION_COOKIE } from "./sessions.ts";

/** Behind Cloudflare Tunnel the client address arrives in a header. Only loopback reaches the app. */
export function clientIp(request: NextRequest) {
  const forwarded =
    request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for")?.split(",")[0];
  return forwarded?.trim() || "local";
}

/** HTTPS when the browser came in over HTTPS, including through the tunnel. */
export function isHttps(request: NextRequest) {
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (proto) return proto === "https";
  return request.nextUrl.protocol === "https:";
}

export async function readJson(request: NextRequest): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

export function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

export function ok(body: Record<string, unknown> = {}) {
  return NextResponse.json({ ok: true, ...body });
}

export function startSession(request: NextRequest, response: NextResponse, userId: number) {
  const { token, maxAgeSeconds } = createSession(userId);
  response.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: isHttps(request),
    path: "/",
    maxAge: maxAgeSeconds,
  });
  return response;
}

export function clearSessionCookie(request: NextRequest, response: NextResponse) {
  response.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "strict",
    secure: isHttps(request),
    path: "/",
    maxAge: 0,
  });
  return response;
}

export function currentUser(request: NextRequest) {
  return findSession(request.cookies.get(SESSION_COOKIE)?.value);
}

export function sessionToken(request: NextRequest) {
  return request.cookies.get(SESSION_COOKIE)?.value;
}

/** The app origin this request came in on (see requestOrigin in origins.ts). */
export function appOrigin(request: NextRequest) {
  return requestOrigin(request.headers.get("host"), request.headers.get("x-forwarded-proto"), request.nextUrl.protocol.replace(/:$/, ""));
}

/** True when the browser says the request came from one of this app's own pages. */
export function fromOwnPage(request: NextRequest) {
  const origin = request.headers.get("origin");
  return origin !== null && ALLOWED_ORIGINS.has(origin);
}

/** For endpoints that never read cookies (OAuth token, registration, metadata). */
export const OPEN_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, mcp-protocol-version",
  "access-control-max-age": "600",
};

export function openJson(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...OPEN_CORS, "cache-control": "no-store", ...extra } });
}

export function openPreflight() {
  return new NextResponse(null, { status: 204, headers: OPEN_CORS });
}

/** application/x-www-form-urlencoded (what OAuth clients send) or JSON, as flat strings. */
export async function readForm(request: NextRequest): Promise<Record<string, string>> {
  const type = request.headers.get("content-type") ?? "";
  const out: Record<string, string> = {};
  try {
    if (type.includes("application/json")) {
      const body = (await request.json()) as Record<string, unknown>;
      for (const [key, value] of Object.entries(body ?? {})) if (typeof value === "string") out[key] = value;
      return out;
    }
    const text = await request.text();
    if (text.length > 16 * 1024) return out;
    for (const [key, value] of new URLSearchParams(text)) out[key] = value;
  } catch {
    return out;
  }
  return out;
}
