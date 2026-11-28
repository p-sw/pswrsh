// Origins this app is served from. The gateway accepts WebSockets only from these,
// and passkeys are bound to the host of one of them.
export const APP_PORT = process.env.PORT ?? "3000";

/** Used when PSWRSH_PUBLIC_ORIGIN is not set: the Cloudflare Tunnel that serves this app. */
export const DEFAULT_PUBLIC_ORIGIN = "https://ssh.psw.kr";

/**
 * The public origin from PSWRSH_PUBLIC_ORIGIN. Unset means DEFAULT_PUBLIC_ORIGIN, an empty
 * value means none (loopback only). Anything else must be a bare http(s) origin, written
 * the way a browser sends it in the Origin header; otherwise the process refuses to start.
 */
export function parsePublicOrigin(value: string | undefined): string | null {
  if (value === undefined) return DEFAULT_PUBLIC_ORIGIN;
  // One trailing slash is a common way to write it; browsers never send one.
  const trimmed = value.trim().replace(/\/$/, "");
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`PSWRSH_PUBLIC_ORIGIN is not a URL: ${JSON.stringify(value)}`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== trimmed) {
    throw new Error(`PSWRSH_PUBLIC_ORIGIN must be an origin such as https://ssh.example.com: ${JSON.stringify(value)}`);
  }
  return url.origin;
}

export const PUBLIC_ORIGIN = parsePublicOrigin(process.env.PSWRSH_PUBLIC_ORIGIN);
export const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${APP_PORT}`,
  `http://localhost:${APP_PORT}`,
  ...(PUBLIC_ORIGIN ? [PUBLIC_ORIGIN] : []),
]);

/** Where agents reach the MCP endpoint, on each origin this app is served from. */
export const MCP_PATH = "/mcp";
export const MCP_RESOURCES = new Set([...ALLOWED_ORIGINS].map((origin) => origin + MCP_PATH));

/**
 * The app origin a request came in on, from its Host and forwarded proto, when that is one
 * of ALLOWED_ORIGINS. Otherwise the public origin, or loopback when there is none. Used for
 * OAuth metadata, so a client is never told about an origin this app does not serve.
 */
export function requestOrigin(host: string | null | undefined, forwardedProto: string | null | undefined, fallbackProto = "http") {
  const proto = forwardedProto?.split(",")[0]?.trim() || fallbackProto;
  const candidate = host ? `${proto}://${host.split(",")[0].trim()}` : "";
  if (ALLOWED_ORIGINS.has(candidate)) return candidate;
  return PUBLIC_ORIGIN ?? `http://127.0.0.1:${APP_PORT}`;
}
