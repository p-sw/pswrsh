// Creating a grant from the browser: the OAuth consent screen and the personal-token form.
// Both need a logged-in session, the account password again, the TOTP code when TOTP is
// on, and an open vault in the browser (the hosts and host keys come from it).
import {
  acceptableChallenge,
  createGrant,
  findClient,
  issueCode,
  issuePersonalToken,
  parseGrantDays,
  parseGrantHosts,
  parseGrantKey,
  parseGrantName,
  redirectAllowed,
  type OAuthClient,
} from "./agents.ts";
import { parsePolicy } from "./agent-policy.ts";
import { confirmPassword, secondFactorsOf } from "./login.ts";
import { MCP_RESOURCES } from "./origins.ts";
import { verifyTotpForUser } from "./totp.ts";

export type AuthorizeRequest = {
  client: OAuthClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string;
};

/**
 * Checks the authorization request. `redirect` is set once client and redirect URI are
 * known good: only then may errors go back to the client. Before that they are shown here.
 */
export function parseAuthorizeRequest(
  params: Record<string, unknown>,
  origin: string,
): { ok: AuthorizeRequest } | { error: string; redirect?: string; state?: string | null } {
  const client = findClient(params.client_id);
  if (!client) return { error: "unknown_client" };
  const redirectUri = params.redirect_uri;
  if (!redirectAllowed(client, redirectUri)) return { error: "bad_redirect_uri" };
  const state = typeof params.state === "string" && params.state.length <= 1000 ? params.state : null;
  const back = { redirect: redirectUri as string, state };
  if (params.response_type !== "code") return { error: "unsupported_response_type", ...back };
  if (!acceptableChallenge(params.code_challenge, params.code_challenge_method)) return { error: "invalid_request", ...back };
  const scope = typeof params.scope === "string" ? params.scope.trim() : "";
  if (scope && !scope.split(/\s+/).every((part) => part === "ssh")) return { error: "invalid_scope", ...back };
  const resource = typeof params.resource === "string" && params.resource ? params.resource : `${origin}/mcp`;
  if (!MCP_RESOURCES.has(resource)) return { error: "invalid_target", ...back };
  return { ok: { client, redirectUri: redirectUri as string, codeChallenge: params.code_challenge as string, state, resource } };
}

/** Where the browser goes after the user answers: the client's redirect URI with code or error. */
export function redirectWith(redirectUri: string, values: Record<string, string | null | undefined>) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) if (value) url.searchParams.set(key, value);
  return url.toString();
}

type StepUp = "ok" | "bad_password" | "too_many_attempts" | "totp_required" | "code_invalid";

export async function stepUp(userId: number, body: Record<string, unknown>, ip: string): Promise<StepUp> {
  const password = await confirmPassword(userId, body.password, ip);
  if (password !== "ok") return password;
  if (secondFactorsOf(userId).includes("totp")) {
    if (typeof body.totp !== "string" || !body.totp.trim()) return "totp_required";
    if (!verifyTotpForUser(userId, body.totp)) return "code_invalid";
  }
  return "ok";
}

function grantInput(body: Record<string, unknown>) {
  const name = parseGrantName(body.name);
  const days = parseGrantDays(body.days);
  const hosts = parseGrantHosts(body.hosts);
  const key = parseGrantKey(body.publicKey, body.privateKey);
  const policy = parsePolicy(body.policy);
  if (!name) return { error: "bad_name" } as const;
  if (!policy) return { error: "bad_policy" } as const;
  if (days === null) return { error: "bad_days" } as const;
  if (!hosts) return { error: "bad_hosts" } as const;
  if (!key) return { error: "bad_key" } as const;
  return { name, days, hosts, key, policy };
}

export type ApproveResult = { status: number; body: Record<string, unknown> };

/** The user approved an OAuth client. Returns the redirect with a one-time code. */
export async function approveAuthorization(userId: number, body: Record<string, unknown>, ip: string, origin: string): Promise<ApproveResult> {
  const parsed = parseAuthorizeRequest(body, origin);
  if ("error" in parsed) return { status: 400, body: { error: parsed.error } };
  const request = parsed.ok;
  const input = grantInput(body);
  if ("error" in input) return { status: 400, body: { error: input.error } };
  const check = await stepUp(userId, body, ip);
  if (check !== "ok") return { status: check === "too_many_attempts" ? 429 : 403, body: { error: check } };
  const { grantId, dek } = createGrant({
    userId,
    name: input.name,
    clientId: request.client.id,
    clientName: request.client.name,
    hosts: input.hosts,
    policy: input.policy,
    publicKey: input.key.publicKey,
    privateKey: input.key.privateKey,
    days: input.days,
  });
  const code = issueCode({
    grantId,
    clientId: request.client.id,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    resource: request.resource,
    dek,
  });
  dek.fill(0);
  return { status: 200, body: { ok: true, grantId, redirect: redirectWith(request.redirectUri, { code, state: request.state, iss: origin }) } };
}

/** A grant for a client without OAuth. The token is in this answer only. */
export async function approvePersonalToken(userId: number, body: Record<string, unknown>, ip: string, origin: string): Promise<ApproveResult> {
  const input = grantInput(body);
  if ("error" in input) return { status: 400, body: { error: input.error } };
  const check = await stepUp(userId, body, ip);
  if (check !== "ok") return { status: check === "too_many_attempts" ? 429 : 403, body: { error: check } };
  const { grantId, dek, expiresAt } = createGrant({
    userId,
    name: input.name,
    clientId: null,
    clientName: null,
    hosts: input.hosts,
    policy: input.policy,
    publicKey: input.key.publicKey,
    privateKey: input.key.privateKey,
    days: input.days,
  });
  const token = issuePersonalToken(grantId, dek, `${origin}/mcp`, expiresAt);
  dek.fill(0);
  return { status: 200, body: { ok: true, grantId, token, endpoint: `${origin}/mcp` } };
}
