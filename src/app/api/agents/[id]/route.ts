import type { NextRequest } from "next/server";
import { stepUp } from "@/server/agent-consent.ts";
import { parsePolicy } from "@/server/agent-policy.ts";
import { revokeGrant, updateGrantPolicy } from "@/server/agents.ts";
import { clientIp, currentUser, fail, fromOwnPage, ok, readJson } from "@/server/http.ts";

/** Revokes one grant. The gateway closes its connections within a second. */
export async function DELETE(request: NextRequest, ctx: RouteContext<"/api/agents/[id]">) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  if (!fromOwnPage(request)) return fail(403, "bad_origin");
  const { id } = await ctx.params;
  if (!revokeGrant(user.id, id)) return fail(404, "not_found");
  return ok();
}

/** Changes a grant's rules. Takes the account password again (and TOTP when on), like creating one. */
export async function PATCH(request: NextRequest, ctx: RouteContext<"/api/agents/[id]">) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  if (!fromOwnPage(request)) return fail(403, "bad_origin");
  const { id } = await ctx.params;
  const body = await readJson(request);
  const policy = body.policy === undefined ? null : parsePolicy(body.policy);
  if (!policy) return fail(400, "bad_policy");
  const check = await stepUp(user.id, body, clientIp(request));
  if (check !== "ok") return fail(check === "too_many_attempts" ? 429 : 403, check);
  if (!updateGrantPolicy(user.id, id, policy)) return fail(404, "not_found");
  return ok();
}
