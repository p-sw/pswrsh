import type { NextRequest } from "next/server";
import { revokeToken } from "@/server/agents.ts";
import { openJson, openPreflight, readForm } from "@/server/http.ts";

/** RFC 7009. Always 200, so it does not tell whether a token existed. */
export async function POST(request: NextRequest) {
  const params = await readForm(request);
  revokeToken(params.token);
  return openJson({});
}

export const OPTIONS = openPreflight;
