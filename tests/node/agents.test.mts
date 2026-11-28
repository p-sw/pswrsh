// Unit tests for agent grants, OAuth codes and tokens, and the audit log (src/server/agents.ts).
// Temp SQLite file; no Next, no gateway.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "pswrsh-agents-"));
process.env.PSWRSH_DATA_DIR = dataDir;
const a = await import("../../src/server/agents.ts");
const { db } = await import("../../src/server/db.ts");
const { newKeyPair } = await import("../e2e/support/dummy-ssh.ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const RESOURCE = "http://127.0.0.1:3000/mcp";
const FP = "SHA256:" + "A".repeat(43);
let nextUser = 1;
function user() {
  const id = nextUser++;
  db().prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)").run(id, `a${id}@t.test`);
  return id;
}
const host = (over: Record<string, unknown> = {}) => ({
  id: "h1",
  name: "web",
  hostname: "127.0.0.1",
  port: 22,
  username: "agent",
  algorithm: "ssh-ed25519",
  fingerprint: FP,
  ...over,
});
function verifierPair() {
  const verifier = "v".repeat(50);
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** A grant reached through the whole OAuth flow, plus its tokens. */
function oauthGrant(userId = user(), days = 30) {
  const pair = newKeyPair();
  const client = a.registerClient({ client_name: "Claude Code", redirect_uris: ["http://127.0.0.1:33418/callback"] });
  assert.ok(!("error" in client));
  const { grantId, dek } = a.createGrant({
    userId,
    name: "laptop",
    clientId: client.id,
    clientName: client.name,
    hosts: [host() as any],
    publicKey: pair.public,
    privateKey: pair.private,
    days,
  });
  const { verifier, challenge } = verifierPair();
  const redirectUri = "http://127.0.0.1:40000/callback";
  const code = a.issueCode({ grantId, clientId: client.id, redirectUri, codeChallenge: challenge, resource: RESOURCE, dek });
  const tokens = a.exchangeCode({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: client.id, code_verifier: verifier });
  assert.ok(!("error" in tokens), JSON.stringify(tokens));
  return { userId, grantId, client, pair, code, verifier, redirectUri, tokens: tokens as any };
}

describe("key custody", () => {
  test("the database alone holds no private key and no token", () => {
    const g = oauthGrant();
    const body = g.pair.private.split("\n").slice(1, -2).join("");
    for (const file of readdirSync(dataDir)) {
      const raw = readFileSync(join(dataDir, file)).toString("latin1");
      assert.ok(!raw.includes(body.slice(0, 40)), `private key found in ${file}`);
      assert.ok(!raw.includes(g.tokens.access_token), `access token found in ${file}`);
      assert.ok(!raw.includes(g.tokens.refresh_token), `refresh token found in ${file}`);
    }
  });

  test("an access token unwraps the grant key; a wrong token does not", () => {
    const g = oauthGrant();
    const auth = a.authenticateBearer(g.tokens.access_token);
    assert.ok(auth);
    assert.equal(a.grantPrivateKey(auth), g.pair.private);
    assert.equal(a.authenticateBearer(g.tokens.access_token + "x"), null);
    // A refresh token is not a bearer token.
    assert.equal(a.authenticateBearer(g.tokens.refresh_token), null);
  });

  test("the DEK of one token does not open another grant", () => {
    const one = oauthGrant();
    const two = oauthGrant();
    const auth = a.authenticateBearer(one.tokens.access_token)!;
    assert.equal(a.grantPrivateKey({ ...auth, grant: { ...auth.grant, id: two.grantId } }), null);
  });
});

describe("authorization code", () => {
  test("works once; the second use is refused", () => {
    const g = oauthGrant();
    const again = a.exchangeCode({ code: g.code, redirect_uri: g.redirectUri, client_id: g.client.id, code_verifier: g.verifier });
    assert.deepEqual(again, { error: "invalid_grant" });
  });

  test("needs the PKCE verifier, the same client and the same redirect", () => {
    const userId = user();
    const pair = newKeyPair();
    const client = a.registerClient({ redirect_uris: ["https://agent.example/cb"] }) as any;
    const make = () => {
      const { grantId, dek } = a.createGrant({ userId, name: "x", clientId: client.id, clientName: "x", hosts: [host() as any], publicKey: pair.public, privateKey: pair.private, days: 1 });
      const { verifier, challenge } = verifierPair();
      return { code: a.issueCode({ grantId, clientId: client.id, redirectUri: "https://agent.example/cb", codeChallenge: challenge, resource: RESOURCE, dek }), verifier };
    };
    let c = make();
    assert.equal((a.exchangeCode({ code: c.code, redirect_uri: "https://agent.example/cb", client_id: client.id, code_verifier: "w".repeat(50) }) as any).error, "invalid_grant");
    c = make();
    assert.equal((a.exchangeCode({ code: c.code, redirect_uri: "https://agent.example/other", client_id: client.id, code_verifier: c.verifier }) as any).error, "invalid_grant");
    c = make();
    assert.equal((a.exchangeCode({ code: c.code, redirect_uri: "https://agent.example/cb", client_id: "someone-else", code_verifier: c.verifier }) as any).error, "invalid_grant");
    c = make();
    assert.equal((a.exchangeCode({ code: c.code, redirect_uri: "https://agent.example/cb", client_id: client.id, code_verifier: c.verifier, resource: "https://evil.example/mcp" }) as any).error, "invalid_target");
    c = make();
    assert.ok("access_token" in (a.exchangeCode({ code: c.code, redirect_uri: "https://agent.example/cb", client_id: client.id, code_verifier: c.verifier }) as any));
  });
});

describe("refresh tokens", () => {
  test("rotate: the new pair works and the old access token stops", () => {
    const g = oauthGrant();
    const next = a.refreshTokens({ refresh_token: g.tokens.refresh_token, client_id: g.client.id }) as any;
    assert.ok(next.access_token && next.refresh_token);
    assert.equal(a.authenticateBearer(g.tokens.access_token), null);
    const auth = a.authenticateBearer(next.access_token);
    assert.ok(auth);
    assert.equal(a.grantPrivateKey(auth), g.pair.private);
  });

  test("reusing a used refresh token ends the whole grant", () => {
    const g = oauthGrant();
    const next = a.refreshTokens({ refresh_token: g.tokens.refresh_token, client_id: g.client.id }) as any;
    assert.deepEqual(a.refreshTokens({ refresh_token: g.tokens.refresh_token, client_id: g.client.id }), { error: "invalid_grant" });
    assert.equal(a.authenticateBearer(next.access_token), null);
    assert.equal(a.grantActive(g.grantId), false);
    const row = db().prepare("SELECT key_box, revoked_at FROM agent_grants WHERE id = ?").get(g.grantId) as any;
    assert.equal(row.key_box, "");
    assert.ok(row.revoked_at);
  });

  test("another client cannot use the refresh token", () => {
    const g = oauthGrant();
    assert.deepEqual(a.refreshTokens({ refresh_token: g.tokens.refresh_token, client_id: "other" }), { error: "invalid_grant" });
  });
});

describe("revocation and expiry", () => {
  test("revokeGrant drops tokens and the sealed key; only the owner may revoke", () => {
    const g = oauthGrant();
    assert.equal(a.revokeGrant(g.userId + 1000, g.grantId), false);
    assert.ok(a.authenticateBearer(g.tokens.access_token));
    assert.equal(a.revokeGrant(g.userId, g.grantId), true);
    assert.equal(a.authenticateBearer(g.tokens.access_token), null);
    const tokens = db().prepare("SELECT COUNT(*) AS n FROM agent_tokens WHERE grant_id = ?").get(g.grantId) as any;
    assert.equal(tokens.n, 0);
  });

  test("RFC 7009 revoke of any token ends the grant", () => {
    const g = oauthGrant();
    a.revokeToken(g.tokens.refresh_token);
    assert.equal(a.grantActive(g.grantId), false);
    a.revokeToken("not-a-token");
  });

  test("an expired grant stops working and is listed as revoked", () => {
    const g = oauthGrant();
    db().prepare("UPDATE agent_grants SET expires_at = ? WHERE id = ?").run(Date.now() - 1, g.grantId);
    assert.equal(a.authenticateBearer(g.tokens.access_token), null);
    assert.ok(a.listGrants(g.userId).find((grant) => grant.id === g.grantId)!.revokedAt);
  });

  test("a grant idle for 14 days ends", () => {
    const g = oauthGrant();
    const old = Date.now() - a.GRANT_IDLE_MS - 1000;
    db().prepare("UPDATE agent_grants SET created_at = ?, last_used_at = ? WHERE id = ?").run(old, old, g.grantId);
    assert.equal(a.authenticateBearer(g.tokens.access_token), null);
  });

  test("revokeAllGrants ends every grant of the account only", () => {
    const userId = user();
    const one = oauthGrant(userId);
    const two = oauthGrant(userId);
    const other = oauthGrant();
    assert.equal(a.revokeAllGrants(userId), 2);
    assert.equal(a.grantActive(one.grantId), false);
    assert.equal(a.grantActive(two.grantId), false);
    assert.equal(a.grantActive(other.grantId), true);
  });

  test("personal tokens work as bearer tokens until the grant ends", () => {
    const userId = user();
    const pair = newKeyPair();
    const { grantId, dek, expiresAt } = a.createGrant({ userId, name: "ci", clientId: null, clientName: null, hosts: [host() as any], publicKey: pair.public, privateKey: pair.private, days: 7 });
    const token = a.issuePersonalToken(grantId, dek, RESOURCE, expiresAt);
    assert.match(token, /^pswrsh_pat_/);
    assert.equal(a.grantPrivateKey(a.authenticateBearer(token)!), pair.private);
    a.revokeGrant(userId, grantId);
    assert.equal(a.authenticateBearer(token), null);
  });
});

describe("client registration", () => {
  test("https and loopback http redirects only", () => {
    assert.ok(a.acceptableRedirect("https://claude.ai/api/mcp/auth_callback"));
    assert.ok(a.acceptableRedirect("http://localhost:1234/cb"));
    assert.ok(a.acceptableRedirect("http://127.0.0.1/cb"));
    assert.ok(!a.acceptableRedirect("http://evil.example/cb"));
    assert.ok(!a.acceptableRedirect("javascript:alert(1)"));
    assert.ok(!a.acceptableRedirect("https://u:p@x.example/cb"));
    assert.ok(!a.acceptableRedirect("https://x.example/cb#frag"));
    assert.deepEqual(a.registerClient({ redirect_uris: ["http://evil.example/cb"] }), { error: "invalid_redirect_uri" });
    assert.deepEqual(a.registerClient({ redirect_uris: ["https://x.example/cb"], token_endpoint_auth_method: "client_secret_basic" }), { error: "invalid_client_metadata" });
  });

  test("redirect must match exactly, except the port of a loopback redirect", () => {
    const client = a.registerClient({ redirect_uris: ["http://127.0.0.1:5000/callback", "https://x.example/cb"] }) as any;
    assert.ok(a.redirectAllowed(client, "http://127.0.0.1:6123/callback"));
    assert.ok(a.redirectAllowed(client, "https://x.example/cb"));
    assert.ok(!a.redirectAllowed(client, "http://127.0.0.1:6123/other"));
    assert.ok(!a.redirectAllowed(client, "https://x.example/cb2"));
    assert.ok(!a.redirectAllowed(client, "http://localhost:5000/callback"));
  });
});

describe("grant input", () => {
  test("hosts need a pinned host key and unique names", () => {
    assert.ok(a.parseGrantHosts([host()]));
    assert.equal(a.parseGrantHosts([]), null);
    assert.equal(a.parseGrantHosts([host({ fingerprint: "" })]), null);
    assert.equal(a.parseGrantHosts([host({ port: 0 })]), null);
    assert.equal(a.parseGrantHosts([host({ hostname: "a b" })]), null);
    assert.equal(a.parseGrantHosts([host(), host({ id: "h2" })]), null);
  });
  test("days default to 30 and stop at 90", () => {
    assert.equal(a.parseGrantDays(undefined), 30);
    assert.equal(a.parseGrantDays(90), 90);
    assert.equal(a.parseGrantDays(91), null);
    assert.equal(a.parseGrantDays(0), null);
  });
  test("only an ed25519 OpenSSH key pair", () => {
    const pair = newKeyPair();
    assert.ok(a.parseGrantKey(pair.public, pair.private));
    assert.equal(a.parseGrantKey("ssh-rsa AAAA", pair.private), null);
    assert.equal(a.parseGrantKey(pair.public, "not a key"), null);
  });
});

describe("audit log", () => {
  test("rows chain; editing one is detected", () => {
    const userId = user();
    a.appendAudit(userId, { event: "run_command", host: "web", command: "uptime", outcome: "ok", exitCode: 0 });
    a.appendAudit(userId, { event: "run_command", host: "web", command: "ls", outcome: "ok", exitCode: 0 });
    assert.equal(a.verifyAudit(userId), null);
    const [newest] = a.listAudit(userId, 1);
    db().prepare("UPDATE agent_audit SET command = 'rm -rf /' WHERE id = ?").run(newest.id);
    assert.equal(a.verifyAudit(userId), newest.id);
  });

  test("common secrets on the command line are hidden", () => {
    assert.equal(a.redactCommand("mysql --password=hunter2 -u root"), "mysql --password=*** -u root");
    assert.equal(a.redactCommand("mysql --password hunter2"), "mysql --password ***");
    assert.equal(a.redactCommand("API_KEY=abc123 ./run"), "API_KEY=*** ./run");
    assert.equal(a.redactCommand("curl https://bob:pw@x.example/"), "curl https://bob:***@x.example/");
    assert.equal(a.redactCommand('curl -H "Authorization: Bearer xyz" u'), 'curl -H "Authorization: Bearer *** u');
    assert.equal(a.redactCommand("uptime"), "uptime");
  });
});
