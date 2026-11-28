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
    assert.equal(p.judge({ ...policy, approval: "none" }, "reboot").action, "deny");
  });
  test("ask rules ask with approval matched", () => {
    assert.deepEqual(p.judge(policy, "sudo systemctl restart nginx"), { action: "ask", rule: "sudo *" });
    assert.equal(p.judge(policy, "cat x | bash").action, "ask");
    assert.equal(p.judge(policy, "rm -r build").action, "ask");
    assert.equal(p.judge(policy, "/usr/bin/sudo ls").action, "ask");
    assert.equal(p.judge(policy, "uptime && df -h").action, "run");
  });
  test("always asks for everything; none runs what is not denied", () => {
    assert.deepEqual(p.judge({ ...policy, approval: "always" }, "uptime"), { action: "ask", rule: null });
    assert.equal(p.judge({ ...policy, approval: "none" }, "sudo ls").action, "run");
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
    assert.equal(p.parsePolicy({ approval: "sometimes" }), null);
    assert.equal(p.parsePolicy({ deny: "rm" }), null);
    assert.equal(p.parsePolicy({ deny: ["a".repeat(201)] }), null);
    assert.equal(p.parsePolicy({ ask: ["*".repeat(9)] }), null);
    assert.equal(p.parsePolicy({ shell: "yes" }), null);
  });
  test("trims, drops blanks and duplicates", () => {
    assert.deepEqual(p.parsePolicy({ approval: "always", deny: [" x ", "", "x"], ask: [], shell: true }), { approval: "always", deny: ["x"], ask: [], shell: true });
  });
  test("an unreadable stored policy falls back to the defaults", () => {
    assert.deepEqual(p.storedPolicy("{"), p.defaultPolicy());
    assert.deepEqual(p.storedPolicy(null), p.defaultPolicy());
  });
});
