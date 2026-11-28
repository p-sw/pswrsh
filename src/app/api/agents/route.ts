import type { NextRequest } from "next/server";
import { approvePersonalToken } from "@/server/agent-consent.ts";
import { listGrants } from "@/server/agents.ts";
import { secondFactorsOf } from "@/server/login.ts";
import { appOrigin, clientIp, currentUser, fail, fromOwnPage, ok, readJson } from "@/server/http.ts";

/** The account's agent grants, without any key material. */
export async function GET(request: NextRequest) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  const grants = listGrants(user.id).map((grant) => ({
    id: grant.id,
    name: grant.name,
    clientName: grant.clientName,
    kind: grant.clientId ? "oauth" : "token",
    hosts: grant.hosts,
    policy: grant.policy,
    publicKey: grant.publicKey,
    createdAt: new Date(grant.createdAt).toISOString(),
    expiresAt: new Date(grant.expiresAt).toISOString(),
    lastUsedAt: grant.lastUsedAt ? new Date(grant.lastUsedAt).toISOString() : null,
    revokedAt: grant.revokedAt ? new Date(grant.revokedAt).toISOString() : null,
  }));
  return ok({ grants, endpoint: `${appOrigin(request)}/mcp`, totp: secondFactorsOf(user.id).includes("totp") });
}

/** A grant with a personal token, for MCP clients that cannot do OAuth. */
export async function POST(request: NextRequest) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  if (!fromOwnPage(request)) return fail(403, "bad_origin");
  const body = await readJson(request);
  const result = await approvePersonalToken(user.id, body, clientIp(request), appOrigin(request));
  return Response.json(result.body, { status: result.status, headers: { "cache-control": "no-store" } });
}
