import type { NextRequest } from "next/server";
import { listAudit, verifyAudit } from "@/server/agents.ts";
import { currentUser, fail, ok } from "@/server/http.ts";

/** Recent agent activity, newest first, and whether the hash chain is intact. */
export async function GET(request: NextRequest) {
  const user = currentUser(request);
  if (!user) return fail(401, "login_required");
  const entries = listAudit(user.id, 300).map(({ prevHash: _prev, hash: _hash, ...entry }) => ({
    ...entry,
    at: new Date(entry.at).toISOString(),
  }));
  return ok({ entries, brokenAt: verifyAudit(user.id) });
}
