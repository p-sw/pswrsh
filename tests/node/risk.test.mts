// Unit tests for the risk review (gateway/risk.mts). The HTTP path is covered in mcp.test.mts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

delete process.env.OPENROUTER_API_KEY;
const risk = await import("../../gateway/risk.mts");

describe("risk review", () => {
  test("thresholds: 80 or more denies, 50 or more asks, less allows", () => {
    assert.deepEqual([100, 80, 79, 50, 49, 0].map(risk.riskAction), ["deny", "deny", "ask", "ask", "allow", "allow"]);
  });
  test("reads the first JSON object and refuses anything out of range", () => {
    assert.deepEqual(risk.parseRiskAnswer('```json\n{"probability": 42.4, "reason": "로그만 읽음"}\n```'), { probability: 42, reason: "로그만 읽음" });
    assert.deepEqual(risk.parseRiskAnswer('{"probability": "70", "reason": 1}'), { probability: 70, reason: "" });
    assert.equal(risk.parseRiskAnswer('{"probability": 101}'), null);
    assert.equal(risk.parseRiskAnswer('{"probability": -1}'), null);
    assert.equal(risk.parseRiskAnswer("{}"), null);
    assert.equal(risk.parseRiskAnswer("no"), null);
  });
  test("without an API key it does not run, and says so", async () => {
    assert.equal(risk.riskConfigured(), false);
    assert.deepEqual(await risk.assessRisk({ kind: "command", host: { name: "a", username: "b" }, command: "sudo ls", context: null }), {
      status: "unavailable",
      error: "not_configured",
    });
  });
});
