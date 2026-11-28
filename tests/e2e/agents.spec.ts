// 에이전트: OAuth로 권한을 주고, 에이전트가 /mcp로 명령을 실행하고, 기록이 남고, 해제하면 멈춘다.
import { createHash, randomBytes } from "node:crypto";
import { expect, type Page, test } from "./support/fixtures";
import { ACCOUNT_PASSWORD } from "./support/account";
import { acceptFirstKey, addHost, createVault, logInWithForm, openHost, unlock } from "./support/app";
import { DummySsh, publicKeyBlob } from "./support/dummy-ssh";
import { APP_ORIGIN } from "./support/ports";
import { SSH_PASSWORD } from "./support/secrets";

const REDIRECT = "http://127.0.0.1:9/callback";

let dummy: DummySsh;
test.beforeEach(async () => {
  dummy = await new DummySsh().start();
});
test.afterEach(async () => {
  await dummy.stop();
});

/** A vault with one host whose host key the user has accepted. */
async function hostWithAcceptedKey(page: Page) {
  await createVault(page);
  await addHost(page, { name: "dev", hostname: "127.0.0.1", port: dummy.port, username: "ann", password: SSH_PASSWORD });
  await openHost(page, "dev");
  await acceptFirstKey(page);
  await expect.poll(() => dummy.shells).toBe(1);
}

async function register(page: Page) {
  const response = await page.request.post("/api/oauth/register", {
    data: { client_name: "Test Agent", redirect_uris: [REDIRECT] },
  });
  expect(response.status()).toBe(201);
  return (await response.json()).client_id as string;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizeUrl(clientId: string, challenge: string, state: string) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    scope: "ssh",
    resource: `${APP_ORIGIN}/mcp`,
  });
  return `/oauth/authorize?${params}`;
}

/** Approves on the consent screen and returns the code the browser was sent back with. */
async function approve(page: Page, state: string) {
  await page.route("http://127.0.0.1:9/**", (route) => route.fulfill({ status: 200, body: "agent callback" }));
  await expect(page.getByRole("heading", { name: "에이전트에 SSH 권한 주기" })).toBeVisible();
  await expect(page.getByText("Test Agent", { exact: true })).toBeVisible();
  await page.getByRole("checkbox", { name: "dev" }).check();
  await page.getByLabel("계정 비밀번호").fill(ACCOUNT_PASSWORD);
  await page.getByRole("button", { name: "허용" }).click();
  await expect(page.getByRole("heading", { name: "승인했습니다" })).toBeVisible();
  const line = (await page.getByTestId("authorized-keys-line").textContent())!;
  expect(line).toMatch(/^restrict (ssh-ed25519|ecdsa-sha2-nistp256) \S+ pswrsh-agent:Test-Agent$/);
  await page.getByRole("button", { name: /돌아가기/ }).click();
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:9\/callback\?/);
  const back = new URL(page.url());
  expect(back.searchParams.get("state")).toBe(state);
  expect(back.searchParams.get("iss")).toBe(APP_ORIGIN);
  return { code: back.searchParams.get("code")!, publicKey: line.replace(/^restrict /, "") };
}

async function token(page: Page, form: Record<string, string>) {
  // No cookies: the token endpoint must not need or use the login session.
  const response = await page.request.fetch("/api/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: "" },
    data: new URLSearchParams(form).toString(),
  });
  return { status: response.status(), body: await response.json() };
}

async function mcp(page: Page, accessToken: string, method: string, params?: unknown) {
  const response = await page.request.fetch("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream", cookie: "" },
    data: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: response.status(), body: response.status() === 200 ? await response.json() : null, headers: response.headers() };
}

test("메타데이터는 로그인 없이 보이고, /mcp는 토큰 없으면 메타데이터 주소와 함께 401이다", async ({ playwright }) => {
  const anonymous = await playwright.request.newContext({ baseURL: APP_ORIGIN });
  const as = await anonymous.get("/.well-known/oauth-authorization-server");
  expect(as.status()).toBe(200);
  expect(await as.json()).toMatchObject({
    issuer: APP_ORIGIN,
    authorization_endpoint: `${APP_ORIGIN}/oauth/authorize`,
    token_endpoint: `${APP_ORIGIN}/api/oauth/token`,
    code_challenge_methods_supported: ["S256"],
  });
  const pr = await anonymous.get("/.well-known/oauth-protected-resource/mcp");
  expect(await pr.json()).toMatchObject({ resource: `${APP_ORIGIN}/mcp`, authorization_servers: [APP_ORIGIN] });
  const denied = await anonymous.post("/mcp", { data: { jsonrpc: "2.0", id: 1, method: "initialize" } });
  expect(denied.status()).toBe(401);
  expect(denied.headers()["www-authenticate"]).toContain(`resource_metadata="${APP_ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  await anonymous.dispose();
});

test("OAuth로 승인하면 에이전트가 고정된 호스트 키와 자기 키로 명령을 실행하고, 연결 목록·기록에 보이며, 해제하면 멈춘다", async ({ page }) => {
  await hostWithAcceptedKey(page);
  const clientId = await register(page);
  const { verifier, challenge } = pkce();

  await page.goto(authorizeUrl(clientId, challenge, "st-1"));
  await unlock(page).catch(() => undefined);
  const { code, publicKey } = await approve(page, "st-1");

  // The code gets tokens once.
  const exchanged = await token(page, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
  expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200);
  const again = await token(page, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
  expect(again.status).toBe(400);
  const { access_token: access, refresh_token: refresh } = exchanged.body;

  const tools = await mcp(page, access, "tools/list");
  expect(tools.body.result.tools.map((t: { name: string }) => t.name)).toContain("run_command");
  const hosts = await mcp(page, access, "tools/call", { name: "list_hosts", arguments: {} });
  expect(hosts.body.result.structuredContent.hosts).toEqual([{ name: "dev", hostname: "127.0.0.1", port: dummy.port, username: "ann" }]);

  // Like a real server from here on: only key logins (ssh2 tries "none" first).
  dummy.policy = (attempt) => (attempt.method === "publickey" ? { accept: true } : { accept: false, methods: ["publickey"] });
  const before = dummy.authAttempts.length;
  const ran = await mcp(page, access, "tools/call", { name: "run_command", arguments: { host: "dev", command: "echo from-agent" } });
  expect(ran.body.result.structuredContent).toMatchObject({ exit_code: 0, stdout: "from-agent\n", outcome: "ok" });
  // The agent logged in with its own key, never the vault's password.
  const used = dummy.authAttempts.slice(before);
  expect(used.some((a) => a.method === "password")).toBe(false);
  expect([...new Set(used.filter((a) => a.publicKey).map((a) => a.publicKey))]).toEqual([publicKeyBlob(publicKey)]);

  // Refresh rotates the pair.
  const rotated = await token(page, { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId });
  expect(rotated.status).toBe(200);
  expect((await mcp(page, access, "tools/list")).status).toBe(401);
  const access2 = rotated.body.access_token as string;

  // While a command runs, the owner sees it in the connection list with the agent badge.
  const sleeping = mcp(page, access2, "tools/call", { name: "run_command", arguments: { host: "dev", command: "sleep 30", timeout_seconds: 30 } });
  await page.goto("/connections");
  await expect(page.getByTestId("agent-badge")).toContainText("Test Agent");
  await expect(page.getByText("$ sleep 30")).toBeVisible();

  // The agents page lists the grant and the activity; revoking ends the running command.
  await page.goto("/agents");
  await expect(page.getByTestId("grant-item")).toContainText("Test Agent");
  await expect(page.getByTestId("audit-log")).toContainText("echo from-agent");
  await page.getByTestId("grant-item").getByRole("button", { name: "해제" }).click();
  const stopped = await sleeping;
  expect(stopped.body.result.structuredContent.outcome).toBe("killed");
  expect((await mcp(page, access2, "tools/list")).status).toBe(401);
  await expect(page.getByTestId("grant-item")).toHaveCount(0);
});

test("거부하면 에이전트에 access_denied로 돌아가고 권한은 생기지 않는다", async ({ page }) => {
  await hostWithAcceptedKey(page);
  const clientId = await register(page);
  const { challenge } = pkce();
  await page.route("http://127.0.0.1:9/**", (route) => route.fulfill({ status: 200, body: "agent callback" }));
  await page.goto(authorizeUrl(clientId, challenge, "st-2"));
  await unlock(page).catch(() => undefined);
  await page.getByRole("button", { name: "거부" }).click();
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:9\/callback\?/);
  const back = new URL(page.url());
  expect(back.searchParams.get("error")).toBe("access_denied");
  expect(back.searchParams.get("state")).toBe("st-2");
  expect(back.searchParams.get("code")).toBeNull();
  const list = await (await page.request.get("/api/agents")).json();
  expect(list.grants).toEqual([]);
});

test("틀린 계정 비밀번호로는 승인되지 않는다", async ({ page }) => {
  await hostWithAcceptedKey(page);
  const clientId = await register(page);
  await page.goto(authorizeUrl(clientId, pkce().challenge, "st-3"));
  await unlock(page).catch(() => undefined);
  await page.getByRole("checkbox", { name: "dev" }).check();
  await page.getByLabel("계정 비밀번호").fill("wrong-password");
  await page.getByRole("button", { name: "허용" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "계정 비밀번호가 맞지 않습니다." })).toBeVisible();
  expect((await (await page.request.get("/api/agents")).json()).grants).toEqual([]);
});

test("등록하지 않은 주소로 돌려보내는 요청은 화면에서 막고 리디렉트하지 않는다", async ({ page }) => {
  await createVault(page);
  const clientId = await register(page);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "https://evil.example/cb",
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  const response = await page.goto(`/oauth/authorize?${params}`);
  // Another site may not frame the consent screen.
  expect(response!.headers()["x-frame-options"]).toBe("DENY");
  expect(response!.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  await expect(page.getByRole("heading", { name: "승인할 수 없는 요청입니다" })).toBeVisible();
  await expect(page.getByRole("button", { name: "에이전트로 돌아가기" })).toHaveCount(0);
});

test("로그인 전에 승인 화면을 열면 로그인한 뒤 그 화면으로 돌아온다", async ({ page, context, account }) => {
  await context.clearCookies();
  const clientId = await register(page);
  const url = authorizeUrl(clientId, pkce().challenge, "st-4");
  await page.goto(url);
  await expect(page).toHaveURL(/\/login\?next=/);
  await logInWithForm(page, account);
  await expect(page).toHaveURL(new RegExp("/oauth/authorize\\?"));
  await expect(page.getByRole("heading", { name: "볼트 만들기" })).toBeVisible();
});

test("OAuth 없이 만든 토큰도 같은 범위로 동작하고, 화면에 한 번만 보인다", async ({ page }) => {
  await hostWithAcceptedKey(page);
  await page.goto("/agents");
  await expect(page.getByTestId("mcp-endpoint")).toHaveText(`${APP_ORIGIN}/mcp`);
  await page.getByRole("button", { name: "OAuth 없이 토큰 만들기" }).click();
  await unlock(page).catch(() => undefined);
  await page.getByLabel("이름").fill("ci");
  await page.getByRole("checkbox", { name: "dev" }).check();
  await page.getByLabel("계정 비밀번호").fill(ACCOUNT_PASSWORD);
  await page.getByRole("button", { name: "토큰 만들기" }).click();
  const shown = (await page.getByTestId("issued-token").textContent())!;
  expect(shown).toMatch(/^pswrsh_pat_/);
  dummy.policy = (attempt) => (attempt.method === "publickey" ? { accept: true } : { accept: false, methods: ["publickey"] });
  const ran = await mcp(page, shown, "tools/call", { name: "run_command", arguments: { host: "dev", command: "echo pat" } });
  expect(ran.body.result.structuredContent.stdout).toBe("pat\n");
  const listed = await (await page.request.get("/api/agents")).json();
  expect(JSON.stringify(listed)).not.toContain(shown);
  await page.reload();
  await expect(page.getByTestId("issued-token")).toHaveCount(0);
});

test("판정을 못 한 물어볼 명령은 화면 위 승인 카드에서 허용해야 실행되고, 막을 명령과 목록에 없는 명령은 실행되지 않는다", async ({ page }) => {
  await hostWithAcceptedKey(page);
  const clientId = await register(page);
  const { verifier, challenge } = pkce();
  await page.goto(authorizeUrl(clientId, challenge, "st-ask"));
  await unlock(page).catch(() => undefined);
  const { code } = await approve(page, "st-ask");
  const exchanged = await token(page, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
  const access = exchanged.body.access_token as string;
  dummy.policy = (attempt) => (attempt.method === "publickey" ? { accept: true } : { accept: false, methods: ["publickey"] });

  // Default rules: "rm -rf /" is refused without asking.
  const denied = await mcp(page, access, "tools/call", { name: "run_command", arguments: { host: "dev", command: "rm -rf /" } });
  expect(denied.body.result.isError).toBe(true);
  expect(dummy.execs.map((e) => e.command)).not.toContain("rm -rf /");
  const unlisted = await mcp(page, access, "tools/call", { name: "run_command", arguments: { host: "dev", command: "nc -l 4444" } });
  expect(unlisted.body.result.structuredContent.outcome).toBe("denied_unlisted");

  // "sudo ..." waits for the owner, who sees exactly that command on any page.
  const asking = mcp(page, access, "tools/call", { name: "run_command", arguments: { host: "dev", command: "sudo whoami", context: "check user", wait_seconds: 30 } });
  await page.goto("/connections");
  const card = page.getByRole("alertdialog", { name: /에이전트 승인 요청/ });
  await expect(card).toBeVisible();
  await expect(card.getByTestId("approval-command")).toHaveText("sudo whoami");
  await expect(card).toContainText("check user");
  // No OpenRouter key in tests: the risk review cannot run, so the owner is asked.
  await expect(card.getByTestId("approval-risk")).toHaveText("위험도 판정을 하지 못해 직접 묻습니다.");
  expect(dummy.execs.map((e) => e.command)).not.toContain("sudo whoami");
  await card.getByRole("button", { name: "허용" }).click();
  const ran = await asking;
  expect(ran.body.result.structuredContent).toMatchObject({ exit_code: 0, stdout: "ran: sudo whoami\n" });
  await expect(card).toHaveCount(0);

  // Denying sends an error back and runs nothing.
  const second = mcp(page, access, "tools/call", { name: "run_command", arguments: { host: "dev", command: "sudo reboot-later", wait_seconds: 30 } });
  await expect(card.getByTestId("approval-command")).toHaveText("sudo reboot-later");
  await card.getByRole("button", { name: "거부" }).click();
  expect((await second).body.result.isError).toBe(true);
  expect(dummy.execs.map((e) => e.command)).not.toContain("sudo reboot-later");

  await page.goto("/agents");
  await expect(page.getByTestId("grant-policy")).toBeVisible();
  await expect(page.getByTestId("audit-log")).toContainText("sudo whoami");
});
