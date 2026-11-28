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
const approvals = await import("../../src/server/agent-approvals.ts");
const { defaultPolicy } = await import("../../src/server/agent-policy.ts");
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

/**
 * Stands in for OpenRouter. The estimate comes from words in the command:
 * HARM 95, MAYBE 60 (and anything else), SAFE 10, GARBAGE an unreadable answer.
 */
const reviews: any[] = [];
const reviewer = createServer((req, res) => {
  let text = "";
  req.on("data", (d) => (text += d));
  req.on("end", () => {
    const body = JSON.parse(text);
    reviews.push({ auth: req.headers.authorization, body, subject: JSON.parse(body.messages[1].content) });
    const command: string = JSON.parse(body.messages[1].content).command;
    const content = command.includes("GARBAGE")
      ? "I would rather not say."
      : JSON.stringify({ probability: command.includes("HARM") ? 95 : command.includes("SAFE") ? 10 : 60, reason: "테스트 판정" });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
});
await new Promise<void>((r) => reviewer.listen(0, "127.0.0.1", r));
const REVIEW_URL = `http://127.0.0.1:${(reviewer.address() as AddressInfo).port}/v1/chat/completions`;

before(async () => {
  await ssh.start();
  GW = await freePort();
  gateway = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "gateway/server.mts"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(APP_PORT),
        PSWRSH_GATEWAY_PORT: String(GW),
        PSWRSH_DATA_DIR: dataDir,
        PSWRSH_PUBLIC_ORIGIN: "",
        OPENROUTER_API_KEY: "test-openrouter-key",
        PSWRSH_OPENROUTER_URL: REVIEW_URL,
        PSWRSH_RISK_MODEL: "test/model",
      },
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
  reviewer.close();
  rmSync(dataDir, { recursive: true, force: true });
});

let nextUser = 1;
function account() {
  const id = nextUser++;
  db().prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)").run(id, `m${id}@t.test`);
  return { id, cookie: `pswrsh_session=${encodeURIComponent(createSession(id).token)}` };
}

/** The defaults, plus the dummy server's own test commands on the allow list. */
function testPolicy() {
  const policy = defaultPolicy();
  return { ...policy, allow: [...policy.allow, "fail", "cat", "flood", "sleep"] };
}

/** Opens a shell the way an agent must: ask, the owner approves, await_approval. */
async function openApprovedShell(g: { token: string; userId: number }) {
  const pending = await call(g.token, "open_shell", { host: "web", wait_seconds: 0 });
  assert.equal(pending.structuredContent.status, "pending", JSON.stringify(pending));
  approvals.decideApproval(g.userId, pending.structuredContent.approval_id, "approve");
  return call(g.token, "await_approval", { approval_id: pending.structuredContent.approval_id });
}

/** A grant for the dummy SSH server, reached through the OAuth code exchange. */
function grant(opts: { userId?: number; fingerprint?: string; resource?: string; hosts?: any[]; policy?: Record<string, unknown> } = {}) {
  const userId = opts.userId ?? account().id;
  const pair = newKeyPair();
  const client = agents.registerClient({ client_name: "test agent", redirect_uris: ["http://127.0.0.1:9/cb"] }) as any;
  const hosts = opts.hosts ?? [
    { id: "h1", name: "web", hostname: "127.0.0.1", port: ssh.port, username: "agent", algorithm: "ssh-ed25519", fingerprint: opts.fingerprint ?? ssh.fingerprint },
  ];
  const { grantId, dek } = agents.createGrant({ userId, name: "laptop", clientId: client.id, clientName: client.name, hosts, policy: { ...testPolicy(), ...(opts.policy ?? {}) } as any, publicKey: pair.public, privateKey: pair.private, days: 30 });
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
    assert.deepEqual(tools, ["list_hosts", "run_command", "await_approval", "list_sessions"]);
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

describe("rules and approval", () => {
  test("a deny rule refuses before any connection", async () => {
    const { token } = grant();
    const connections = ssh.connections;
    const result = await call(token, "run_command", { host: "web", command: "ls && rm -rf /" });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.outcome, "denied_policy");
    assert.equal(ssh.connections, connections);
  });

  test("an ask rule waits; after the owner approves, await_approval runs exactly that command once", async () => {
    const g = grant();
    const before = ssh.execs.length;
    const pending = await call(g.token, "run_command", { host: "web", command: "sudo echo hi", context: "check", wait_seconds: 0 });
    assert.equal(pending.isError, undefined);
    assert.equal(pending.structuredContent.status, "pending");
    const id = pending.structuredContent.approval_id;
    assert.equal(ssh.execs.length, before);
    const [listed] = approvals.listPending(g.userId);
    assert.deepEqual([listed.id, listed.command, listed.rule, listed.reason, listed.kind, listed.risk, listed.riskReason], [id, "sudo echo hi", "sudo *", "check", "command", 60, "테스트 판정"]);
    // Another account cannot decide it.
    assert.equal(approvals.decideApproval(g.userId + 999, id, "approve"), "not_found");
    assert.equal(approvals.decideApproval(g.userId, id, "approve"), "ok");
    const ran = await call(g.token, "await_approval", { approval_id: id });
    assert.equal(ran.structuredContent.exit_code, 0);
    assert.deepEqual(ssh.execs.slice(before).map((x) => x.command), ["sudo echo hi"]);
    const again = await call(g.token, "await_approval", { approval_id: id, wait_seconds: 0 });
    assert.equal(again.isError, true);
  });

  test("an approval given while the call waits runs in the same call", async () => {
    const g = grant({ policy: { ask: ["echo *"] } });
    const running = call(g.token, "run_command", { host: "web", command: "echo waited", wait_seconds: 10 });
    await until(() => approvals.listPending(g.userId).length === 1);
    approvals.decideApproval(g.userId, approvals.listPending(g.userId)[0].id, "approve");
    const result = await running;
    assert.equal(result.structuredContent.stdout, "waited\n");
  });

  test("a denied request is an error and nothing runs", async () => {
    const g = grant();
    const before = ssh.execs.length;
    const running = call(g.token, "run_command", { host: "web", command: "rm build.log", wait_seconds: 10 });
    await until(() => approvals.listPending(g.userId).length === 1);
    approvals.decideApproval(g.userId, approvals.listPending(g.userId)[0].id, "deny");
    const result = await running;
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.status, "denied");
    assert.equal(ssh.execs.length, before);
  });

  test("an agent cannot see or use another grant's approval", async () => {
    const one = grant();
    const two = grant({ userId: one.userId });
    const pending = await call(one.token, "run_command", { host: "web", command: "sudo id", wait_seconds: 0 });
    approvals.decideApproval(one.userId, pending.structuredContent.approval_id, "approve");
    const stolen = await call(two.token, "await_approval", { approval_id: pending.structuredContent.approval_id, wait_seconds: 0 });
    assert.equal(stolen.isError, true);
  });

  test("revoking the grant cancels its pending requests", async () => {
    const g = grant();
    const pending = await call(g.token, "run_command", { host: "web", command: "sudo id", wait_seconds: 0 });
    agents.revokeGrant(g.userId, g.grantId);
    assert.equal(approvals.listPending(g.userId).length, 0);
    const row = db().prepare("SELECT state, command FROM agent_approvals WHERE id = ?").get(pending.structuredContent.approval_id) as any;
    assert.deepEqual([row.state, row.command], ["cancelled", ""]);
  });

  test("a policy change applies to the next call", async () => {
    const g = grant({ policy: { ask: [], allow: ["*"] } });
    assert.equal((await call(g.token, "run_command", { host: "web", command: "sudo echo a" })).structuredContent.exit_code, 0);
    agents.updateGrantPolicy(g.userId, g.grantId, { ...defaultPolicy(), ask: ["echo *"] });
    assert.equal((await call(g.token, "run_command", { host: "web", command: "echo b", wait_seconds: 0 })).structuredContent.status, "pending");
  });

  test("approved commands keep only their redacted text", async () => {
    const g = grant();
    const pending = await call(g.token, "run_command", { host: "web", command: "sudo echo --password=hunter2", wait_seconds: 0 });
    const id = pending.structuredContent.approval_id;
    approvals.decideApproval(g.userId, id, "approve");
    await call(g.token, "await_approval", { approval_id: id });
    const row = db().prepare("SELECT command, options FROM agent_approvals WHERE id = ?").get(id) as any;
    assert.equal(row.command, "sudo echo --password=***");
    assert.equal(row.options, null);
  });
});

describe("allow list and risk review", () => {
  test("a command on no list is refused without a connection or a review", async () => {
    const { token } = grant();
    const connections = ssh.connections;
    const seen = reviews.length;
    const result = await call(token, "run_command", { host: "web", command: "uptime && nc -l 4444" });
    assert.equal(result.isError, true);
    assert.deepEqual([result.structuredContent.outcome, result.structuredContent.unlisted], ["denied_unlisted", "nc -l 4444"]);
    assert.equal(ssh.connections, connections);
    assert.equal(reviews.length, seen);
  });

  test("the allow list runs at once and never asks the model", async () => {
    const { token } = grant();
    const seen = reviews.length;
    const result = await call(token, "run_command", { host: "web", command: "echo listed | grep listed" });
    assert.equal(result.structuredContent.outcome, "ok");
    assert.equal(reviews.length, seen);
  });

  test("an ask-list command the model clears runs without asking", async () => {
    const g = grant();
    const result = await call(g.token, "run_command", { host: "web", command: "sudo echo SAFE", context: "checking sudo works for the deploy" });
    assert.equal(result.structuredContent.exit_code, 0, JSON.stringify(result));
    assert.equal(approvals.listPending(g.userId).length, 0);
    const { auth, body, subject } = reviews.at(-1);
    assert.equal(auth, "Bearer test-openrouter-key");
    assert.equal(body.model, "test/model");
    assert.match(body.messages[0].content, /kernel panic/);
    assert.deepEqual([subject.command, subject.context, subject.host, subject.remote_user], ["sudo echo SAFE", "checking sudo works for the deploy", "web", "agent"]);
    assert.match(agents.listAudit(g.userId).map((e: any) => `${e.event} ${e.outcome}`).join("\n"), /risk_review allow 10%/);
  });

  test("80% or more is refused and nothing runs; the agent is told about context", async () => {
    const g = grant();
    const before = ssh.execs.length;
    const result = await call(g.token, "run_command", { host: "web", command: "sudo echo HARM" });
    assert.equal(result.isError, true);
    assert.deepEqual([result.structuredContent.outcome, result.structuredContent.probability], ["denied_risk", 95]);
    assert.match(result.content[0].text, /context/);
    assert.equal(ssh.execs.length, before);
    assert.equal(approvals.listPending(g.userId).length, 0);
  });

  test("an answer the gateway cannot read asks the owner", async () => {
    const g = grant();
    const pending = await call(g.token, "run_command", { host: "web", command: "sudo echo GARBAGE", wait_seconds: 0 });
    assert.equal(pending.structuredContent.status, "pending");
    const [listed] = approvals.listPending(g.userId);
    assert.deepEqual([listed.risk, listed.riskReason], [null, "unavailable"]);
  });

  test("secrets are redacted before the command leaves for the model", async () => {
    const g = grant();
    await call(g.token, "run_command", { host: "web", command: "sudo echo SAFE --password=hunter2" });
    assert.equal(reviews.at(-1).subject.command, "sudo echo SAFE --password=***");
  });

  test("run_command documents the optional context field", async () => {
    const { token } = grant();
    const tools = (await rpc(token, "tools/list")).body.result.tools;
    const run = tools.find((t: any) => t.name === "run_command");
    assert.ok(!run.inputSchema.required.includes("context"));
    assert.match(run.inputSchema.properties.context.description, /Optional, but giving it can lower the chance of an outright denial/);
  });
});

describe("interactive shell", () => {
  test("shell tools exist only when the grant allows a shell", async () => {
    const plain = grant();
    const names = (await rpc(plain.token, "tools/list")).body.result.tools.map((t: any) => t.name);
    assert.ok(!names.includes("open_shell"));
    assert.equal((await rpc(plain.token, "tools/call", { name: "open_shell", arguments: { host: "web" } })).body.error.code, -32602);
    const shelled = grant({ policy: { shell: true } });
    const all = (await rpc(shelled.token, "tools/list")).body.result.tools.map((t: any) => t.name);
    assert.ok(all.includes("open_shell") && all.includes("send_input") && all.includes("read_output") && all.includes("close_shell"));
  });

  test("open, type, read, close; the owner sees it in the connection list", async () => {
    const { id, cookie } = account();
    const g = grant({ userId: id, policy: { shell: true } });
    const opened = await openApprovedShell(g);
    assert.equal(opened.isError, undefined, JSON.stringify(opened));
    const shellId = opened.structuredContent.shell_id;
    assert.match(opened.structuredContent.output, /dummy-shell/);
    const [listed] = await sessionsOf(cookie);
    assert.deepEqual([listed.id, listed.agent.command], [shellId, "(대화형 셸)"]);
    ssh.takeInputHex();
    await call(g.token, "send_input", { shell_id: shellId, text: "uptime\n", wait_ms: 0 });
    await until(() => ssh.inputHex() === Buffer.from("uptime\n").toString("hex"));
    ssh.write("\x1b[1mbold\x1b[0m out\r\n");
    const read = await call(g.token, "read_output", { shell_id: shellId, wait_ms: 2000 });
    assert.equal(read.structuredContent.output, "bold out\n");
    const closed = await call(g.token, "close_shell", { shell_id: shellId });
    assert.equal(closed.structuredContent.closed, true);
    await until(async () => (await sessionsOf(cookie)).length === 0);
  });

  test("opening a shell always asks the owner; a denied line is refused", async () => {
    const g = grant({ policy: { shell: true } });
    const pending = await call(g.token, "open_shell", { host: "web", context: "top", wait_seconds: 0 });
    assert.equal(pending.structuredContent.status, "pending");
    const [request] = approvals.listPending(g.userId);
    assert.deepEqual([request.kind, request.reason], ["shell", "top"]);
    approvals.decideApproval(g.userId, request.id, "approve");
    const opened = await call(g.token, "await_approval", { approval_id: request.id });
    const shellId = opened.structuredContent.shell_id;
    assert.ok(shellId);
    ssh.takeInputHex();
    const refused = await call(g.token, "send_input", { shell_id: shellId, text: "cd /\nrm -rf /\n", wait_ms: 0 });
    assert.equal(refused.structuredContent.outcome, "denied_policy");
    const unlisted = await call(g.token, "send_input", { shell_id: shellId, text: "nc -l 1\n", wait_ms: 0 });
    assert.equal(unlisted.structuredContent.outcome, "denied_unlisted");
    const asked = await call(g.token, "send_input", { shell_id: shellId, text: "sudo reboot-ish\n", wait_ms: 0 });
    assert.equal(asked.structuredContent.status, "pending");
    assert.equal(reviews.at(-1).subject.where, "typed into an interactive shell");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(ssh.inputHex(), "");
    await call(g.token, "close_shell", { shell_id: shellId });
  });

  test("another grant cannot use the shell; revoking closes it", async () => {
    const g = grant({ policy: { shell: true } });
    const other = grant({ policy: { shell: true } });
    const shellId = (await openApprovedShell(g)).structuredContent.shell_id;
    assert.equal((await call(other.token, "send_input", { shell_id: shellId, text: "x" })).isError, true);
    agents.revokeGrant(g.userId, g.grantId);
    await until(async () => !(await sessionsOf(`pswrsh_session=${encodeURIComponent(createSession(g.userId).token)}`)).some((s) => s.id === shellId));
  });
});
