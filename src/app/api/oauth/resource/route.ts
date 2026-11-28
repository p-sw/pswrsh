import type { NextRequest } from "next/server";
import { appOrigin, openJson, openPreflight } from "@/server/http.ts";

/** RFC 9728 protected resource metadata for the MCP endpoint, at /.well-known/oauth-protected-resource. */
export async function GET(request: NextRequest) {
  const origin = appOrigin(request);
  return openJson({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: ["ssh"],
    bearer_methods_supported: ["header"],
    resource_name: "pswrsh SSH",
  });
}

export const OPTIONS = openPreflight;
