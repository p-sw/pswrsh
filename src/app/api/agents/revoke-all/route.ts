import type { NextRequest } from "next/server";
import { revokeAllGrants } from "@/server/agents.ts";
import { currentUser, fail, fromOwnPage, ok } from "@/server/http.ts";

export async function POST(request: NextRequest) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  if (!fromOwnPage(request)) return fail(403, "bad_origin");
  return ok({ revoked: revokeAllGrants(user.id) });
}
