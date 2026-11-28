import type { NextRequest } from "next/server";
import { appOrigin, openJson, openPreflight } from "@/server/http.ts";

/** RFC 8414 authorization server metadata, served at /.well-known/oauth-authorization-server. */
export async function GET(request: NextRequest) {
  const origin = appOrigin(request);
  return openJson({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    revocation_endpoint: `${origin}/api/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["ssh"],
    authorization_response_iss_parameter_supported: true,
  });
}

export const OPTIONS = openPreflight;
