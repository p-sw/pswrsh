import type { NextRequest } from "next/server";
import { revokeGrant } from "@/server/agents.ts";
import { currentUser, fail, fromOwnPage, ok } from "@/server/http.ts";

/** Revokes one grant. The gateway closes its connections within a second. */
export async function DELETE(request: NextRequest, ctx: RouteContext<"/api/agents/[id]">) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  if (!fromOwnPage(request)) return fail(403, "bad_origin");
  const { id } = await ctx.params;
  if (!revokeGrant(user.id, id)) return fail(404, "not_found");
  return ok();
}
