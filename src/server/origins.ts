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
