// Integration tests for the agent MCP endpoint (gateway/mcp.mts): real gateway process,
// real SQLite in a temp dir, throwaway SSH server. Tokens come from the same OAuth code
// flow the token endpoint uses (src/server/agents.ts).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { WebSocket } from "ws";

const ROOT = resolve(import.meta.dirname, "../..");
const dataDir = mkdtempSync(join(tmpdir(), "pswrsh-mcp-"));
process.env.PSWRSH_DATA_DIR = dataDir;
const { db } = await import("../../src/server/db.ts");
const { createSession } = await import("../../src/server/sessions.ts");
const agents = await import("../../src/server/agents.ts");
const { DummySsh, newKeyPair, publicKeyBlob } = await import("../e2e/support/dummy-ssh.ts");

async function freePort() {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

const APP_PORT = await freePort();
const ORIGIN = `http://127.0.0.1:${APP_PORT}`;
const RESOURCE = `${ORIGIN}/mcp`;
let GW = 0;
let gateway: ChildProcess;
let gatewayLog = "";
const ssh = new DummySsh();

before(async () => {
  await ssh.start();
  GW = await freePort();
  gateway = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "gateway/server.mts"],
    {
      cwd: ROOT,
      env: { ...process.env, PORT: String(APP_PORT), PSWRSH_GATEWAY_PORT: String(GW), PSWRSH_DATA_DIR: dataDir, PSWRSH_PUBLIC_ORIGIN: "" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  gateway.stdout!.on("data", (d) => (gatewayLog += d));
  gateway.stderr!.on("data", (d) => (gatewayLog += d));
  const end = Date.now() + 15_000;
  while (!gatewayLog.includes("listening")) {
    if (Date.now() > end) throw new Error("gateway did not start:\n" + gatewayLog);
    await new Promise((r) => setTimeout(r, 50));
  }
});
/** Like a real server: only public key logins (ssh2 tries "none" first, which a lax server would accept). */
const keyOnly = (attempt: { method: string }) => (attempt.method === "publickey" ? { accept: true as const } : { accept: false as const, methods: ["publickey"] });
before(() => {
  ssh.policy = keyOnly;
});
afterEach(() => {
  ssh.policy = keyOnly;
});
after(async () => {
  gateway?.kill("SIGTERM");
  await ssh.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

let nextUser = 1;
function account() {
  const id = nextUser++;
  db().prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)").run(id, `m${id}@t.test`);
  return { id, cookie: `pswrsh_session=${encodeURIComponent(createSession(id).token)}` };
}

/** A grant for the dummy SSH server, reached through the OAuth code exchange. */
function grant(opts: { userId?: number; fingerprint?: string; resource?: string; hosts?: any[] } = {}) {
  const userId = opts.userId ?? account().id;
  const pair = newKeyPair();
  const client = agents.registerClient({ client_name: "test agent", redirect_uris: ["http://127.0.0.1:9/cb"] }) as any;
  const hosts = opts.hosts ?? [
    { id: "h1", name: "web", hostname: "127.0.0.1", port: ssh.port, username: "agent", algorithm: "ssh-ed25519", fingerprint: opts.fingerprint ?? ssh.fingerprint },
  ];
  const { grantId, dek } = agents.createGrant({ userId, name: "laptop", clientId: client.id, clientName: client.name, hosts, publicKey: pair.public, privateKey: pair.private, days: 30 });
  const verifier = "x".repeat(60);
  const code = agents.issueCode({
    grantId,
    clientId: client.id,
    redirectUri: "http://127.0.0.1:9/cb",
    codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    resource: opts.resource ?? RESOURCE,
    dek,
  });
  const tokens = agents.exchangeCode({ code, redirect_uri: "http://127.0.0.1:9/cb", client_id: client.id, code_verifier: verifier }) as any;
  return { userId, grantId, token: tokens.access_token as string, pair };
}

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: any };
function http(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Res> {
  return new Promise((done, fail) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      { host: "127.0.0.1", port: GW, method, path, headers: { ...(payload ? { "content-type": "application/json" } : {}), ...headers } },
      (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => {
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {}
          done({ status: res.statusCode!, headers: res.headers, body: parsed });
        });
      },
    );
    req.on("error", fail);
    if (payload) req.write(payload);
    req.end();
  });
}

let rpcId = 1;
const rpc = (token: string, method: string, params?: unknown, headers: Record<string, string> = {}) =>
  http("POST", "/mcp", { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", ...headers }, { jsonrpc: "2.0", id: rpcId++, method, params });
const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const res = await rpc(token, "tools/call", { name, arguments: args });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result;
};
const sessionsOf = async (cookie: string) =>
  (await http("GET", "/api/sessions", { cookie, origin: ORIGIN })).body.sessions as any[];
async function until(check: () => Promise<boolean> | boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("authentication", () => {
  test("no token: 401 that points at the protected resource metadata", async () => {
    const res = await http("POST", "/mcp", {}, { jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.equal(res.status, 401);
    assert.match(String(res.headers["www-authenticate"]), /^Bearer resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
  });

  test("a login cookie is not enough", async () => {
    const { cookie } = account();
    const res = await http("POST", "/mcp", { cookie, origin: ORIGIN }, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(res.status, 401);
  });

  test("an unknown token is invalid_token", async () => {
    const res = await rpc("pswrsh_at_nope", "tools/list");
    assert.equal(res.status, 401);
    assert.match(String(res.headers["www-authenticate"]), /error="invalid_token"/);
  });

  test("a foreign browser Origin is refused even with a good token", async () => {
    const { token } = grant();
    assert.equal((await rpc(token, "tools/list", undefined, { origin: "https://evil.example" })).status, 403);
    assert.equal((await rpc(token, "tools/list", undefined, { origin: ORIGIN })).status, 200);
  });

  test("a token issued for another resource is refused", async () => {
    const { token } = grant({ resource: "https://elsewhere.example/mcp" });
    assert.equal((await rpc(token, "tools/list")).status, 401);
  });

  test("a revoked grant's token stops at once", async () => {
    const g = grant();
    assert.equal((await rpc(g.token, "tools/list")).status, 200);
    agents.revokeGrant(g.userId, g.grantId);
    assert.equal((await rpc(g.token, "tools/list")).status, 401);
  });

  test("GET is 405; unsupported protocol version is 400", async () => {
    const { token } = grant();
    assert.equal((await http("GET", "/mcp", { authorization: `Bearer ${token}` })).status, 405);
    assert.equal((await rpc(token, "tools/list", undefined, { "mcp-protocol-version": "1999-01-01" })).status, 400);
  });
});

describe("protocol", () => {
  test("initialize negotiates a version and lists tools", async () => {
    const { token } = grant();
    const init = await rpc(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    assert.equal(init.body.result.serverInfo.name, "pswrsh");
    const notified = await http("POST", "/mcp", { authorization: `Bearer ${token}` }, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notified.status, 202);
    const tools = (await rpc(token, "tools/list")).body.result.tools.map((t: any) => t.name);
    assert.deepEqual(tools, ["list_hosts", "run_command", "list_sessions"]);
  });

  test("list_hosts shows only the granted hosts, never keys", async () => {
    const { token } = grant();
    const result = await call(token, "list_hosts");
    assert.deepEqual(result.structuredContent.hosts, [{ name: "web", hostname: "127.0.0.1", port: ssh.port, username: "agent" }]);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE KEY|fingerprint/);
  });
});

describe("run_command", () => {
  test("runs without a TTY using the grant's own key, and returns output and exit code", async () => {
    const g = grant();
    const before = ssh.execs.length;
    const result = await call(g.token, "run_command", { host: "web", command: "echo hello" });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.exit_code, 0);
    assert.equal(result.structuredContent.stdout, "hello\n");
    assert.deepEqual(ssh.execs.slice(before), [{ command: "echo hello", pty: false }]);
    const attempt = ssh.authAttempts.filter((x) => x.method !== "none").at(-1)!;
    assert.equal(attempt.method, "publickey");
    assert.equal(attempt.username, "agent");
    assert.equal(attempt.publicKey, publicKeyBlob(g.pair.public));
  });

  test("stderr and a non-zero exit come back as a normal result", async () => {
    const { token } = grant();
    const result = await call(token, "run_command", { host: "web", command: "fail" });
    assert.equal(result.structuredContent.exit_code, 3);
    assert.equal(result.structuredContent.stderr, "it failed\n");
  });

  test("stdin is written and closed", async () => {
    const { token } = grant();
    const result = await call(token, "run_command", { host: "web", command: "cat", stdin: "piped\n" });
    assert.equal(result.structuredContent.stdout, "piped\n");
  });

  test("output past 1 MiB is cut and marked", async () => {
    const { token } = grant();
    const result = await call(token, "run_command", { host: "web", command: "flood" });
    assert.equal(result.structuredContent.stdout.length, 1024 * 1024);
    assert.equal(result.structuredContent.stdout_truncated, true);
  });

  test("a host outside the grant is refused before any connection", async () => {
    const { token } = grant();
    const connections = ssh.connections;
    const result = await call(token, "run_command", { host: "127.0.0.1", command: "echo x" });
    assert.equal(result.isError, true);
    assert.equal(ssh.connections, connections);
  });

  test("a host key that differs from the pinned one stops the login (no key sent, nothing run)", async () => {
    const { token } = grant({ fingerprint: "SHA256:" + "B".repeat(43) });
    const attempts = ssh.authAttempts.length;
    const execs = ssh.execs.length;
    const result = await call(token, "run_command", { host: "web", command: "echo x" });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.outcome, "hostkey_mismatch");
    assert.equal(ssh.authAttempts.length, attempts);
    assert.equal(ssh.execs.length, execs);
  });

  test("a host that refuses the key is auth_failed; no password or keyboard-interactive is tried", async () => {
    const { token } = grant();
    ssh.policy = () => ({ accept: false, methods: ["publickey", "password", "keyboard-interactive"] });
    const attempts = ssh.authAttempts.length;
    const result = await call(token, "run_command", { host: "web", command: "echo x" });
    assert.equal(result.structuredContent.outcome, "auth_failed");
    assert.deepEqual(new Set(ssh.authAttempts.slice(attempts).map((x) => x.method).filter((m) => m !== "none")), new Set(["publickey"]));
  });

  test("timeout kills the command", async () => {
    const { token } = grant();
    const result = await call(token, "run_command", { host: "web", command: "sleep", timeout_seconds: 1 });
    assert.equal(result.structuredContent.outcome, "timeout");
  });

  test("bad arguments are tool errors", async () => {
    const { token } = grant();
    assert.equal((await call(token, "run_command", { host: "web", command: "" })).isError, true);
    assert.equal((await call(token, "run_command", { host: "web", command: "x", timeout_seconds: 9999 })).isError, true);
  });
});

describe("visibility and control", () => {
  test("a running command is in the owner's connection list with the agent badge; a viewer sees its output", async () => {
    const { id, cookie } = account();
    const g = grant({ userId: id });
    const running = call(g.token, "run_command", { host: "web", command: "sleep", timeout_seconds: 30 });
    await until(async () => (await sessionsOf(cookie)).length === 1);
    const [listed] = await sessionsOf(cookie);
    assert.deepEqual(listed.agent, { grantId: g.grantId, grantName: "laptop", command: "sleep" });
    assert.equal(listed.hostId, "h1");

    const viewer = new WebSocket(`ws://127.0.0.1:${GW}/ws`, { headers: { cookie, origin: ORIGIN } });
    let seen = "";
    const messages: any[] = [];
    viewer.on("message", (raw, binary) => (binary ? (seen += String(raw)) : messages.push(JSON.parse(String(raw)))));
    await new Promise((r) => viewer.once("open", r));
    viewer.send(JSON.stringify({ t: "attach", id: listed.id }));
    await until(() => messages.some((m) => m.t === "ready"));
    assert.match(seen, /\[laptop\] agent@web\$ sleep/);

    // The owner ends it from the connection list.
    assert.equal((await http("DELETE", `/api/sessions/${listed.id}`, { cookie, origin: ORIGIN })).status, 200);
    const result = await running;
    assert.equal(result.structuredContent.outcome, "killed");
    await until(() => messages.some((m) => m.t === "closed"));
    viewer.terminate();
    assert.equal((await sessionsOf(cookie)).length, 0);
  });

  test("revoking the grant ends its running commands within about a second", async () => {
    const g = grant();
    const running = call(g.token, "run_command", { host: "web", command: "sleep", timeout_seconds: 30 });
    await until(async () => (await call(g.token, "list_sessions")).structuredContent.sessions.length === 1);
    const at = Date.now();
    agents.revokeGrant(g.userId, g.grantId);
    const result = await running;
    assert.equal(result.structuredContent.outcome, "killed");
    assert.ok(Date.now() - at < 3000, `took ${Date.now() - at}ms`);
  });

  test("another account does not see or end the agent's connection", async () => {
    const owner = account();
    const stranger = account();
    const g = grant({ userId: owner.id });
    const running = call(g.token, "run_command", { host: "web", command: "sleep", timeout_seconds: 2 });
    await until(async () => (await sessionsOf(owner.cookie)).length === 1);
    assert.equal((await sessionsOf(stranger.cookie)).length, 0);
    const [listed] = await sessionsOf(owner.cookie);
    assert.equal((await http("DELETE", `/api/sessions/${listed.id}`, { cookie: stranger.cookie, origin: ORIGIN })).status, 404);
    await running;
  });

  test("at most 4 commands of one grant run at once", async () => {
    const g = grant();
    const running = Array.from({ length: 4 }, () => call(g.token, "run_command", { host: "web", command: "sleep", timeout_seconds: 3 }));
    await until(async () => (await call(g.token, "list_sessions")).structuredContent.sessions.length === 4);
    const fifth = await call(g.token, "run_command", { host: "web", command: "echo x" });
    assert.equal(fifth.isError, true);
    agents.revokeGrant(g.userId, g.grantId);
    await Promise.all(running);
  });
});

describe("audit", () => {
  test("every command is recorded with outcome and exit code; secrets on the command line are hidden; chain verifies", async () => {
    const g = grant();
    await call(g.token, "run_command", { host: "web", command: "echo --password=hunter2" });
    await call(g.token, "run_command", { host: "nowhere", command: "echo x" });
    const rows = agents.listAudit(g.userId, 10);
    const [denied, ran] = rows;
    assert.equal(denied.outcome, "denied_host");
    assert.equal(ran.event, "run_command");
    assert.equal(ran.command, "echo --password=***");
    assert.equal(ran.exitCode, 0);
    assert.equal(ran.host, "web");
    assert.equal(agents.verifyAudit(g.userId), null);
    assert.doesNotMatch(gatewayLog, /hunter2/);
  });
});
