import type { NextRequest } from "next/server";
import { exchangeCode, refreshTokens } from "@/server/agents.ts";
import { openJson, openPreflight, readForm } from "@/server/http.ts";

/** OAuth 2.1 token endpoint: authorization_code with PKCE, and rotating refresh tokens. */
export async function POST(request: NextRequest) {
  const params = await readForm(request);
  const result =
    params.grant_type === "authorization_code"
      ? exchangeCode(params)
      : params.grant_type === "refresh_token"
        ? refreshTokens(params)
        : ({ error: "unsupported_grant_type" } as const);
  if ("error" in result) return openJson(result, result.error === "invalid_client" ? 401 : 400);
  return openJson(result, 200, { pragma: "no-cache" });
}

export const OPTIONS = openPreflight;
