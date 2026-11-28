// Agent grants: what one AI agent may do over SSH, and the tokens it presents.
//
// A grant pins a list of vault hosts (address, user and host key fingerprint) and owns one
// SSH key made for it in the browser. The user's own vault keys are never handed out.
// The grant's private key is sealed with a random data key (DEK). The DEK is stored only
// wrapped under keys derived from the agent's secrets (authorization code, access token,
// refresh token, personal token), so the database alone cannot open any grant key.
// A token is looked up by its SHA-256 and unwraps the DEK through HKDF; the two never meet.
//
// Shared by the Next server and the gateway: relative .ts imports, no TypeScript-only syntax.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { defaultPolicy, storedPolicy, type GrantPolicy } from "./agent-policy.ts";
import { db, now } from "./db.ts";

export const ACCESS_TTL_MS = 60 * 60 * 1000;
export const CODE_TTL_MS = 10 * 60 * 1000;
/** A grant nobody used for this long ends, like a login session. */
export const GRANT_IDLE_MS = 14 * 24 * 60 * 60 * 1000;
export const GRANT_DAYS_DEFAULT = 30;
export const GRANT_DAYS_MAX = 90;
export const GRANT_HOST_MAX = 50;
export const GRANT_NAME_MAX = 80;
const DAY_MS = 24 * 60 * 60 * 1000;
const LAST_USED_INTERVAL_MS = 60 * 1000;
const WRAP_INFO = "pswrsh-agent-wrap-v1";

export type GrantHost = {
  id: string;
  name: string;
  hostname: string;
  port: number;
  username: string;
  algorithm: string;
  fingerprint: string;
};

export type Grant = {
  id: string;
  userId: number;
  name: string;
  clientId: string | null;
  clientName: string | null;
  hosts: GrantHost[];
  policy: GrantPolicy;
  publicKey: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
};

type GrantRow = {
  id: string;
  user_id: number;
  name: string;
  client_id: string | null;
  client_name: string | null;
  hosts: string;
  policy: string | null;
  public_key: string;
  key_box: string;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
};

export function hashSecret(secret: string) {
  return createHash("sha256").update(secret).digest("hex");
}

function newSecret(prefix: string) {
  return prefix + randomBytes(32).toString("base64url");
}

/** The key a secret wraps the DEK under. Independent of hashSecret, which is what the DB holds. */
function wrapKeyOf(secret: string) {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), WRAP_INFO, 32));
}

function boxWith(key: Buffer, plain: Buffer, label: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(label, "utf8"));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

function openWith(key: Buffer, boxed: string, label: string) {
  const raw = Buffer.from(boxed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(label, "utf8"));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
}

function wrapDek(dek: Buffer, secret: string, grantId: string) {
  return boxWith(wrapKeyOf(secret), dek, `dek:${grantId}`);
}

function unwrapDek(boxed: string, secret: string, grantId: string): Buffer | null {
  try {
    return openWith(wrapKeyOf(secret), boxed, `dek:${grantId}`);
  } catch {
    return null;
  }
}

function toGrant(row: GrantRow): Grant {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    clientId: row.client_id,
    clientName: row.client_name,
    hosts: JSON.parse(row.hosts) as GrantHost[],
    policy: storedPolicy(row.policy),
    publicKey: row.public_key,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

function grantRow(id: string) {
  return db().prepare("SELECT * FROM agent_grants WHERE id = ?").get(id) as GrantRow | undefined;
}

/** Still usable: not revoked, not past its end, not idle for too long. */
function rowActive(row: GrantRow, at = now()) {
  if (row.revoked_at !== null) return false;
  if (at >= row.expires_at) return false;
  const lastSeen = row.last_used_at ?? row.created_at;
  return at - lastSeen <= GRANT_IDLE_MS;
}

// --- Validation of what the browser sends ------------------------------------------------

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const PUBLIC_KEY = /^(?:ssh-ed25519|ecdsa-sha2-nistp256) [A-Za-z0-9+/]+={0,2}( [^\r\n]*)?$/;

function text(value: unknown, max: number) {
  return typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
}

export function parseGrantName(value: unknown) {
  return text(value, GRANT_NAME_MAX);
}

export function parseGrantDays(value: unknown) {
  if (value === undefined || value === null || value === "") return GRANT_DAYS_DEFAULT;
  const days = Number(value);
  return Number.isInteger(days) && days >= 1 && days <= GRANT_DAYS_MAX ? days : null;
}

/** Hosts as the consent screen copied them from the vault, each with its accepted host key. */
export function parseGrantHosts(value: unknown): GrantHost[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > GRANT_HOST_MAX) return null;
  const hosts: GrantHost[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const host = item as Record<string, unknown>;
    const id = text(host.id, 100);
    const name = text(host.name, 120);
    const hostname = text(host.hostname, 255);
    const username = text(host.username, 64);
    const algorithm = text(host.algorithm, 64);
    const fingerprint = typeof host.fingerprint === "string" && FINGERPRINT.test(host.fingerprint) ? host.fingerprint : null;
    const port = Number(host.port);
    if (!id || !name || !hostname || !username || !algorithm || !fingerprint) return null;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (/\s/.test(hostname) || seenIds.has(id) || seenNames.has(name)) return null;
    seenIds.add(id);
    seenNames.add(name);
    hosts.push({ id, name, hostname, port, username, algorithm, fingerprint });
  }
  return hosts;
}

/** The grant's own key pair, made in the browser: ed25519 (or P-256 where the browser lacks it), OpenSSH form. */
export function parseGrantKey(publicKey: unknown, privateKey: unknown) {
  if (typeof publicKey !== "string" || publicKey.length > 1024 || !PUBLIC_KEY.test(publicKey.trim())) return null;
  if (typeof privateKey !== "string" || privateKey.length > 8192) return null;
  if (!privateKey.includes("-----BEGIN OPENSSH PRIVATE KEY-----")) return null;
  return { publicKey: publicKey.trim(), privateKey };
}

// --- Grants --------------------------------------------------------------------------------

export type NewGrant = {
  userId: number;
  name: string;
  clientId: string | null;
  clientName: string | null;
  hosts: GrantHost[];
  /** Default: defaultPolicy() (ask for risky commands, no shell). */
  policy?: GrantPolicy;
  publicKey: string;
  privateKey: string;
  days: number;
};

/** Stores the grant with its key sealed under a fresh DEK. The caller wraps the DEK for the agent. */
export function createGrant(input: NewGrant): { grantId: string; dek: Buffer; expiresAt: number } {
  const grantId = randomUUID();
  const dek = randomBytes(32);
  const at = now();
  const expiresAt = at + input.days * DAY_MS;
  const keyBox = boxWith(dek, Buffer.from(input.privateKey, "utf8"), `key:${grantId}`);
  db()
    .prepare(
      `INSERT INTO agent_grants (id, user_id, name, client_id, client_name, hosts, policy, public_key, key_box, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(grantId, input.userId, input.name, input.clientId, input.clientName, JSON.stringify(input.hosts), JSON.stringify(input.policy ?? defaultPolicy()), input.publicKey, keyBox, at, expiresAt);
  appendAudit(input.userId, { grantId, grantName: input.name, event: "grant_created", outcome: input.clientId ? "oauth" : "token" });
  return { grantId, dek, expiresAt };
}

export function listGrants(userId: number): Grant[] {
  const rows = db()
    .prepare("SELECT * FROM agent_grants WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId) as GrantRow[];
  const at = now();
  return rows.map((row) => {
    // Show an expired grant as revoked, and drop its key while at it.
    if (row.revoked_at === null && !rowActive(row, at)) {
      endGrant(row, "expired");
      return toGrant({ ...row, revoked_at: at });
    }
    return toGrant(row);
  });
}

function endGrant(row: GrantRow, reason: string) {
  const database = db();
  const at = now();
  database.prepare("UPDATE agent_grants SET revoked_at = ?, key_box = '' WHERE id = ? AND revoked_at IS NULL").run(at, row.id);
  database.prepare("DELETE FROM agent_tokens WHERE grant_id = ?").run(row.id);
  database.prepare("DELETE FROM oauth_codes WHERE grant_id = ?").run(row.id);
  database
    .prepare("UPDATE agent_approvals SET state = 'cancelled', command = '', options = NULL, decided_at = ? WHERE grant_id = ? AND state IN ('pending', 'approved')")
    .run(at, row.id);
  appendAudit(row.user_id, { grantId: row.id, grantName: row.name, event: "grant_revoked", outcome: reason });
}

/** Ends one grant: its tokens stop working and its sealed key is deleted. The gateway closes its connections. */
export function revokeGrant(userId: number, grantId: string, reason = "user") {
  const row = grantRow(grantId);
  if (!row || row.user_id !== userId) return false;
  if (row.revoked_at === null) endGrant(row, reason);
  return true;
}

export function revokeAllGrants(userId: number, reason = "user") {
  const rows = db()
    .prepare("SELECT * FROM agent_grants WHERE user_id = ? AND revoked_at IS NULL")
    .all(userId) as GrantRow[];
  for (const row of rows) endGrant(row, reason);
  return rows.length;
}

/** Replaces the rules of an active grant. Only the owner, from the browser, after a step-up. */
export function updateGrantPolicy(userId: number, grantId: string, policy: GrantPolicy) {
  const row = grantRow(grantId);
  if (!row || row.user_id !== userId || !rowActive(row)) return false;
  db().prepare("UPDATE agent_grants SET policy = ? WHERE id = ?").run(JSON.stringify(policy), grantId);
  appendAudit(userId, { grantId, grantName: row.name, event: "policy_changed", outcome: `allow ${policy.allow.length}, ask ${policy.ask.length}, deny ${policy.deny.length}${policy.shell ? ", shell" : ""}` });
  return true;
}

/** The grant as stored now, for checks that must see a policy change at once. */
export function currentGrant(grantId: string): Grant | null {
  const row = grantRow(grantId);
  return row && rowActive(row) ? toGrant(row) : null;
}

/** For the gateway's sweep: false once the grant was revoked, expired or deleted. */
export function grantActive(grantId: string) {
  const row = grantRow(grantId);
  return Boolean(row && rowActive(row));
}

// --- Personal tokens -----------------------------------------------------------------------

/** A token for clients without OAuth. Shown once; lives as long as the grant. */
export function issuePersonalToken(grantId: string, dek: Buffer, resource: string, expiresAt: number) {
  const token = newSecret("pswrsh_pat_");
  db()
    .prepare("INSERT INTO agent_tokens (token_hash, grant_id, kind, resource, dek_box, created_at, expires_at) VALUES (?, ?, 'pat', ?, ?, ?, ?)")
    .run(hashSecret(token), grantId, resource, wrapDek(dek, token, grantId), now(), expiresAt);
  return token;
}

// --- OAuth ---------------------------------------------------------------------------------

export type OAuthClient = { id: string; name: string; redirectUris: string[]; createdAt: number };

const CLIENT_NAME_MAX = 100;
const REDIRECT_MAX = 5;
const REDIRECT_CHARS = 2000;
/** Registrations that never led to a grant are dropped after a day. */
const UNUSED_CLIENT_MS = DAY_MS;

/**
 * A redirect URI a public client may register: https anywhere, or http only to loopback
 * (CLI agents listen on a local port). No fragments, no credentials in the URL.
 */
export function acceptableRedirect(value: unknown) {
  if (typeof value !== "string" || value.length > REDIRECT_CHARS) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  return false;
}

export function registerClient(input: Record<string, unknown>): OAuthClient | { error: string } {
  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > REDIRECT_MAX || !uris.every(acceptableRedirect)) {
    return { error: "invalid_redirect_uri" };
  }
  const method = input.token_endpoint_auth_method;
  if (method !== undefined && method !== "none") return { error: "invalid_client_metadata" };
  const grantTypes = input.grant_types;
  if (grantTypes !== undefined && (!Array.isArray(grantTypes) || grantTypes.some((g) => g !== "authorization_code" && g !== "refresh_token"))) {
    return { error: "invalid_client_metadata" };
  }
  const rawName = typeof input.client_name === "string" ? input.client_name.trim() : "";
  const name = (rawName || "이름 없는 에이전트").slice(0, CLIENT_NAME_MAX);
  const database = db();
  database
    .prepare("DELETE FROM oauth_clients WHERE created_at < ? AND id NOT IN (SELECT client_id FROM agent_grants WHERE client_id IS NOT NULL)")
    .run(now() - UNUSED_CLIENT_MS);
  const client: OAuthClient = { id: randomUUID(), name, redirectUris: uris as string[], createdAt: now() };
  database
    .prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
    .run(client.id, client.name, JSON.stringify(client.redirectUris), client.createdAt);
  return client;
}

export function findClient(id: unknown): OAuthClient | null {
  if (typeof id !== "string" || id.length > 100) return null;
  const row = db().prepare("SELECT * FROM oauth_clients WHERE id = ?").get(id) as
    | { id: string; name: string; redirect_uris: string; created_at: number }
    | undefined;
  if (!row) return null;
  return { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as string[], createdAt: row.created_at };
}

/**
 * Exact match against a registered URI. For loopback http the port may differ (RFC 8252
 * 7.3): CLI clients pick a free port each time.
 */
export function redirectAllowed(client: OAuthClient, uri: unknown) {
  if (typeof uri !== "string") return false;
  if (client.redirectUris.includes(uri)) return true;
  let given: URL;
  try {
    given = new URL(uri);
  } catch {
    return false;
  }
  if (given.protocol !== "http:" || !acceptableRedirect(uri)) return false;
  return client.redirectUris.some((registered) => {
    const url = new URL(registered);
    return url.protocol === "http:" && url.hostname === given.hostname && url.pathname === given.pathname && url.search === given.search;
  });
}

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export function acceptableChallenge(challenge: unknown, method: unknown) {
  return method === "S256" && typeof challenge === "string" && CHALLENGE.test(challenge);
}

export function issueCode(input: { grantId: string; clientId: string; redirectUri: string; codeChallenge: string; resource: string; dek: Buffer }) {
  const code = newSecret("");
  db()
    .prepare(
      `INSERT INTO oauth_codes (code_hash, grant_id, client_id, redirect_uri, code_challenge, resource, dek_box, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(hashSecret(code), input.grantId, input.clientId, input.redirectUri, input.codeChallenge, input.resource, wrapDek(input.dek, code, input.grantId), now() + CODE_TTL_MS);
  return code;
}

export type TokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

export type TokenError = { error: "invalid_request" | "invalid_grant" | "invalid_client" | "unsupported_grant_type" | "invalid_target"; error_description?: string };

function issuePair(grantId: string, dek: Buffer, resource: string, grantExpiresAt: number): TokenResponse {
  const access = newSecret("pswrsh_at_");
  const refresh = newSecret("pswrsh_rt_");
  const at = now();
  const insert = db().prepare(
    "INSERT INTO agent_tokens (token_hash, grant_id, kind, resource, dek_box, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  insert.run(hashSecret(access), grantId, "access", resource, wrapDek(dek, access, grantId), at, Math.min(at + ACCESS_TTL_MS, grantExpiresAt));
  insert.run(hashSecret(refresh), grantId, "refresh", resource, wrapDek(dek, refresh, grantId), at, grantExpiresAt);
  return { access_token: access, token_type: "Bearer", expires_in: Math.floor(ACCESS_TTL_MS / 1000), refresh_token: refresh, scope: "ssh" };
}

function pkceMatches(verifier: unknown, challenge: string) {
  if (typeof verifier !== "string" || !VERIFIER.test(verifier)) return false;
  return createHash("sha256").update(verifier).digest("base64url") === challenge;
}

/** grant_type=authorization_code. The code is deleted on first use, so it works once (RFC 6749 4.1.2). */
export function exchangeCode(params: Record<string, string | undefined>): TokenResponse | TokenError {
  const { code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource } = params;
  if (!code || !redirectUri || !clientId) return { error: "invalid_request" };
  const database = db();
  const codeHash = hashSecret(code);
  const row = database.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").get(codeHash) as
    | { grant_id: string; client_id: string; redirect_uri: string; code_challenge: string; resource: string; dek_box: string; expires_at: number }
    | undefined;
  if (!row) return { error: "invalid_grant" };
  database.prepare("DELETE FROM oauth_codes WHERE code_hash = ?").run(codeHash);
  if (row.expires_at < now() || row.client_id !== clientId || row.redirect_uri !== redirectUri) return { error: "invalid_grant" };
  if (!pkceMatches(verifier, row.code_challenge)) return { error: "invalid_grant", error_description: "PKCE" };
  if (resource !== undefined && resource !== row.resource) return { error: "invalid_target" };
  const grant = grantRow(row.grant_id);
  if (!grant || !rowActive(grant)) return { error: "invalid_grant" };
  const dek = unwrapDek(row.dek_box, code, row.grant_id);
  if (!dek) return { error: "invalid_grant" };
  return issuePair(grant.id, dek, row.resource, grant.expires_at);
}

/**
 * grant_type=refresh_token. Each refresh token works once and is replaced. Presenting a
 * used one means it leaked, so the whole grant ends.
 */
export function refreshTokens(params: Record<string, string | undefined>): TokenResponse | TokenError {
  const { refresh_token: refresh, client_id: clientId, resource } = params;
  if (!refresh || !clientId) return { error: "invalid_request" };
  const database = db();
  const row = database.prepare("SELECT * FROM agent_tokens WHERE token_hash = ? AND kind = 'refresh'").get(hashSecret(refresh)) as
    | { token_hash: string; grant_id: string; resource: string; dek_box: string; expires_at: number; used_at: number | null }
    | undefined;
  if (!row) return { error: "invalid_grant" };
  const grant = grantRow(row.grant_id);
  if (!grant || grant.client_id !== clientId) return { error: "invalid_grant" };
  if (row.used_at !== null) {
    endGrant(grant, "refresh_reuse");
    return { error: "invalid_grant" };
  }
  if (!rowActive(grant) || row.expires_at < now()) return { error: "invalid_grant" };
  if (resource !== undefined && resource !== row.resource) return { error: "invalid_target" };
  const dek = unwrapDek(row.dek_box, refresh, row.grant_id);
  if (!dek) return { error: "invalid_grant" };
  // Claim the token first, so two refreshes racing with it cannot both win.
  const claimed = database.prepare("UPDATE agent_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(now(), row.token_hash);
  if (claimed.changes !== 1) {
    endGrant(grant, "refresh_reuse");
    return { error: "invalid_grant" };
  }
  // Old access tokens of this grant stop with the rotation.
  database.prepare("DELETE FROM agent_tokens WHERE grant_id = ? AND kind = 'access'").run(grant.id);
  return issuePair(grant.id, dek, row.resource, grant.expires_at);
}

/** RFC 7009. Revoking any token of a grant ends the grant. Unknown tokens are not an error. */
export function revokeToken(token: unknown) {
  if (typeof token !== "string" || !token) return;
  const row = db().prepare("SELECT grant_id FROM agent_tokens WHERE token_hash = ?").get(hashSecret(token)) as
    | { grant_id: string }
    | undefined;
  if (!row) return;
  const grant = grantRow(row.grant_id);
  if (grant && grant.revoked_at === null) endGrant(grant, "client");
}

// --- Bearer tokens at the MCP endpoint ---------------------------------------------------

export type AgentAuth = { grant: Grant; dek: Buffer; resource: string };

/** The grant and its unwrapped DEK for an access or personal token, or null. */
export function authenticateBearer(token: string | null | undefined): AgentAuth | null {
  if (!token || token.length > 200) return null;
  const database = db();
  const row = database
    .prepare("SELECT * FROM agent_tokens WHERE token_hash = ? AND kind IN ('access', 'pat')")
    .get(hashSecret(token)) as { grant_id: string; resource: string; dek_box: string; expires_at: number } | undefined;
  if (!row) return null;
  const at = now();
  if (row.expires_at <= at) return null;
  const grant = grantRow(row.grant_id);
  if (!grant) return null;
  if (!rowActive(grant, at)) {
    if (grant.revoked_at === null) endGrant(grant, "expired");
    return null;
  }
  const dek = unwrapDek(row.dek_box, token, grant.id);
  if (!dek) return null;
  if (grant.last_used_at === null || at - grant.last_used_at > LAST_USED_INTERVAL_MS) {
    database.prepare("UPDATE agent_grants SET last_used_at = ? WHERE id = ?").run(at, grant.id);
    grant.last_used_at = at;
  }
  return { grant: toGrant(grant), dek, resource: row.resource };
}

/** The grant's private key, for one SSH login. Callers drop it as soon as ssh2 has it. */
export function grantPrivateKey(auth: AgentAuth): string | null {
  const row = grantRow(auth.grant.id);
  if (!row || !row.key_box || !rowActive(row)) return null;
  try {
    return openWith(auth.dek, row.key_box, `key:${row.id}`).toString("utf8");
  } catch {
    return null;
  }
}

// --- Audit log -----------------------------------------------------------------------------

export type AuditEntry = {
  grantId?: string | null;
  grantName?: string | null;
  event: string;
  ip?: string | null;
  host?: string | null;
  command?: string | null;
  outcome?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  outBytes?: number | null;
};

export type AuditRow = Required<AuditEntry> & { id: number; at: number; hash: string; prevHash: string };

const COMMAND_MAX = 4096;
const GENESIS = "0".repeat(64);

/** Hides the most common ways a secret ends up on a command line before it is stored. */
export function redactCommand(command: string) {
  return command
    .slice(0, COMMAND_MAX)
    .replace(/(--?(?:password|passwd|pass|token|secret|api[-_]?key|access[-_]?key)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi, "$1***")
    .replace(/\b([A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_?KEY|ACCESS_?KEY)[A-Z0-9_]*=)("[^"]*"|'[^']*'|\S+)/g, "$1***")
    .replace(/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, "$1***@")
    .replace(/(authorization:\s*(?:bearer|basic)\s+)\S+/gi, "$1***");
}

function chainHash(prevHash: string, userId: number, at: number, entry: AuditEntry) {
  const body = JSON.stringify([
    userId,
    at,
    entry.grantId ?? null,
    entry.grantName ?? null,
    entry.event,
    entry.ip ?? null,
    entry.host ?? null,
    entry.command ?? null,
    entry.outcome ?? null,
    entry.exitCode ?? null,
    entry.durationMs ?? null,
    entry.outBytes ?? null,
  ]);
  return createHash("sha256").update(prevHash).update(body).digest("hex");
}

/** Appends one row. Rows are never updated; each carries the hash of the previous row. */
export function appendAudit(userId: number, input: AuditEntry) {
  const entry: AuditEntry = { ...input, command: input.command == null ? null : redactCommand(input.command) };
  const database = db();
  database.exec("BEGIN IMMEDIATE");
  try {
    const last = database.prepare("SELECT hash FROM agent_audit WHERE user_id = ? ORDER BY id DESC LIMIT 1").get(userId) as
      | { hash: string }
      | undefined;
    const prevHash = last?.hash ?? GENESIS;
    const at = now();
    const hash = chainHash(prevHash, userId, at, entry);
    database
      .prepare(
        `INSERT INTO agent_audit (user_id, grant_id, grant_name, at, event, ip, host, command, outcome, exit_code, duration_ms, out_bytes, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        userId,
        entry.grantId ?? null,
        entry.grantName ?? null,
        at,
        entry.event,
        entry.ip ?? null,
        entry.host ?? null,
        entry.command ?? null,
        entry.outcome ?? null,
        entry.exitCode ?? null,
        entry.durationMs ?? null,
        entry.outBytes ?? null,
        prevHash,
        hash,
      );
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

type AuditDbRow = {
  id: number;
  grant_id: string | null;
  grant_name: string | null;
  at: number;
  event: string;
  ip: string | null;
  host: string | null;
  command: string | null;
  outcome: string | null;
  exit_code: number | null;
  duration_ms: number | null;
  out_bytes: number | null;
  prev_hash: string;
  hash: string;
};

function toAudit(row: AuditDbRow): AuditRow {
  return {
    id: row.id,
    at: row.at,
    grantId: row.grant_id,
    grantName: row.grant_name,
    event: row.event,
    ip: row.ip,
    host: row.host,
    command: row.command,
    outcome: row.outcome,
    exitCode: row.exit_code,
    durationMs: row.duration_ms,
    outBytes: row.out_bytes,
    prevHash: row.prev_hash,
    hash: row.hash,
  };
}

export function listAudit(userId: number, limit = 200): AuditRow[] {
  const rows = db()
    .prepare("SELECT * FROM agent_audit WHERE user_id = ? ORDER BY id DESC LIMIT ?")
    .all(userId, Math.max(1, Math.min(limit, 1000))) as AuditDbRow[];
  return rows.map(toAudit);
}

/** Recomputes the chain. Returns the id of the first row that does not match, or null. */
export function verifyAudit(userId: number): number | null {
  const rows = db().prepare("SELECT * FROM agent_audit WHERE user_id = ? ORDER BY id ASC").all(userId) as AuditDbRow[];
  let prev = GENESIS;
  for (const row of rows) {
    const entry: AuditEntry = {
      grantId: row.grant_id,
      grantName: row.grant_name,
      event: row.event,
      ip: row.ip,
      host: row.host,
      command: row.command,
      outcome: row.outcome,
      exitCode: row.exit_code,
      durationMs: row.duration_ms,
      outBytes: row.out_bytes,
    };
    if (row.prev_hash !== prev || chainHash(prev, userId, row.at, entry) !== row.hash) return row.id;
    prev = row.hash;
  }
  return null;
}
