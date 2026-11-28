import type { NextRequest } from "next/server";
import { decideApproval } from "@/server/agent-approvals.ts";
import { appendAudit } from "@/server/agents.ts";
import { db } from "@/server/db.ts";
import { clientIp, currentUser, fail, fromOwnPage, ok, readJson } from "@/server/http.ts";

/** The owner approves or denies one request. Only from this app's own pages. */
export async function POST(request: NextRequest, ctx: RouteContext<"/api/agents/approvals/[id]">) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  if (!fromOwnPage(request)) return fail(403, "bad_origin");
  const { id } = await ctx.params;
  const body = await readJson(request);
  const before = db()
    .prepare("SELECT a.grant_id, a.host, a.command, a.kind, g.name FROM agent_approvals a JOIN agent_grants g ON g.id = a.grant_id WHERE a.id = ? AND a.user_id = ?")
    .get(id, user.id) as { grant_id: string; host: string; command: string; kind: string; name: string } | undefined;
  const result = decideApproval(user.id, id, body.decision);
  if (result === "bad_decision") return fail(400, result);
  if (result === "not_found" || !before) return fail(404, "not_found");
  appendAudit(user.id, {
    grantId: before.grant_id,
    grantName: before.name,
    event: body.decision === "approve" ? "approval_granted" : "approval_denied",
    ip: clientIp(request),
    host: before.host,
    command: before.command,
    outcome: before.kind,
  });
  return ok();
}
