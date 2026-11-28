import type { NextRequest } from "next/server";
import { listPending } from "@/server/agent-approvals.ts";
import { currentUser, fail, ok } from "@/server/http.ts";

/** Agent requests waiting for this account's owner. Every open tab polls this. */
export async function GET(request: NextRequest) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  const approvals = listPending(user.id).map((approval) => ({
    id: approval.id,
    grantName: approval.grantName,
    kind: approval.kind,
    host: approval.host,
    command: approval.command,
    rule: approval.rule,
    reason: approval.reason,
    risk: approval.risk,
    riskReason: approval.riskReason,
    createdAt: new Date(approval.createdAt).toISOString(),
    expiresAt: new Date(approval.expiresAt).toISOString(),
  }));
  return Response.json({ ok: true, approvals }, { headers: { "cache-control": "no-store" } });
}
