// Unit tests for grant rules (src/server/agent-policy.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const p = await import("../../src/server/agent-policy.ts");

describe("commandSegments", () => {
  test("splits at separators and drops assignments and wrappers", () => {
    assert.deepEqual(p.commandSegments("cd /srv && FOO=1 nohup sudo -u x ls | grep a; echo $(id)"), ["cd /srv", "sudo -u x ls", "grep a", "echo", "id"]);
    assert.deepEqual(p.commandSegments("/usr/bin/sudo ls"), ["sudo ls"]);
    assert.deepEqual(p.commandSegments("timeout 5 rm x"), ["rm x"]);
    assert.deepEqual(p.commandSegments("env A=b bash -c 'x'"), ["bash -c 'x'"]);
  });
});

describe("judge", () => {
  const policy = p.defaultPolicy();
  test("deny rules win, anywhere in the line", () => {
    assert.deepEqual(p.judge(policy, "ls; rm -rf /"), { action: "deny", rule: "rm -rf /" });
    assert.equal(p.judge(policy, "mkfs.ext4 /dev/sda").action, "deny");
    assert.equal(p.judge(policy, "dd if=x of=/dev/sda").action, "deny");
    assert.equal(p.judge({ ...policy, allow: ["*"] }, "reboot").action, "deny");
  });
  test("a command no list covers is denied, even inside an allowed line", () => {
    assert.deepEqual(p.judge(policy, "uptime && nc -l 4444"), { action: "deny", rule: null, unlisted: "nc -l 4444" });
    assert.equal(p.judge(policy, "cat x | bash").action, "deny");
    assert.equal(p.judge(policy, "echo $(python3 -c 'x')").action, "deny");
    assert.equal(p.judge({ ...policy, allow: [], ask: [] }, "ls").action, "deny");
  });
  test("ask rules ask, and win over allow rules", () => {
    assert.deepEqual(p.judge(policy, "sudo systemctl restart nginx"), { action: "ask", rule: "sudo *" });
    assert.equal(p.judge(policy, "rm -r build").action, "ask");
    assert.equal(p.judge(policy, "/usr/bin/sudo ls").action, "ask");
    assert.equal(p.judge(policy, "ls && rm x").action, "ask");
    assert.equal(p.judge({ ...policy, ask: ["ls *"] }, "ls -la").action, "ask");
    assert.equal(p.judge({ ...policy, ask: ["*"] }, "uptime").action, "ask");
  });
  test("allowed lines need every part allowed, and no file writes", () => {
    assert.deepEqual(p.judge(policy, "uptime && df -h | grep /"), { action: "allow", rule: null });
    assert.equal(p.judge(policy, "journalctl -u x 2>&1 | tail -n 5").action, "allow");
    assert.equal(p.judge(policy, "ls > /dev/null 2>&1").action, "allow");
    assert.deepEqual(p.judge(policy, "echo hi > /etc/motd"), { action: "ask", rule: "echo *" });
    assert.equal(p.judge(policy, "cat a >> b").action, "ask");
    assert.equal(p.judge(policy, "ls &> out").action, "ask");
    assert.equal(p.judge(policy, "env").action, "ask");
  });
  test("stricter picks the stronger action", () => {
    assert.equal(p.stricter("allow", "ask"), "ask");
    assert.equal(p.stricter("deny", "ask"), "deny");
    assert.equal(p.stricter("allow", "allow"), "allow");
  });
  test("rules are literal except *", () => {
    assert.equal(p.matchRule("a.b", ["a?b"]), null);
    assert.equal(p.matchRule("ls (x)", ["ls (x)"]), "ls (x)");
    assert.equal(p.matchRule("git  push origin", ["git push*"]), "git push*");
  });
});

describe("parsePolicy", () => {
  test("missing means the defaults", () => {
    assert.deepEqual(p.parsePolicy(undefined), p.defaultPolicy());
  });
  test("refuses malformed values", () => {
    assert.equal(p.parsePolicy({ allow: "ls" }), null);
    assert.equal(p.parsePolicy({ deny: "rm" }), null);
    assert.equal(p.parsePolicy({ deny: ["a".repeat(201)] }), null);
    assert.equal(p.parsePolicy({ ask: ["*".repeat(9)] }), null);
    assert.equal(p.parsePolicy({ shell: "yes" }), null);
  });
  test("trims, drops blanks and duplicates", () => {
    assert.deepEqual(p.parsePolicy({ deny: [" x ", "", "x"], ask: [], allow: ["ls"], shell: true }), { deny: ["x"], ask: [], allow: ["ls"], shell: true });
  });
  test("an unreadable stored policy falls back to the defaults", () => {
    assert.deepEqual(p.storedPolicy("{"), p.defaultPolicy());
    assert.deepEqual(p.storedPolicy(null), p.defaultPolicy());
    assert.deepEqual(p.storedPolicy(JSON.stringify({ approval: "none", deny: [], ask: [], allow: [], shell: true })), { deny: [], ask: [], allow: [], shell: true });
  });
});
