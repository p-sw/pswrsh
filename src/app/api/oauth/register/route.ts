import type { NextRequest } from "next/server";
import { registerClient } from "@/server/agents.ts";
import { clientIp, openJson, openPreflight } from "@/server/http.ts";

const WINDOW_MS = 60 * 60 * 1000;
const PER_WINDOW = 20;
const recent = new Map<string, number[]>();

/** Anyone may register, so each address gets a few registrations an hour. */
function limited(ip: string) {
  const at = Date.now();
  const times = (recent.get(ip) ?? []).filter((time) => at - time < WINDOW_MS);
  if (times.length >= PER_WINDOW) return true;
  times.push(at);
  recent.set(ip, times);
  if (recent.size > 10_000) recent.clear();
  return false;
}

/** RFC 7591 dynamic client registration. Public clients only; a grant still needs the user's consent. */
export async function POST(request: NextRequest) {
  if (limited(clientIp(request))) return openJson({ error: "too_many_requests" }, 429);
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return openJson({ error: "invalid_client_metadata" }, 400);
  }
  const client = registerClient(body);
  if ("error" in client) return openJson({ error: client.error }, 400);
  return openJson(
    {
      client_id: client.id,
      client_id_issued_at: Math.floor(client.createdAt / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "ssh",
    },
    201,
  );
}

export const OPTIONS = openPreflight;
