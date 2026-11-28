// Requests an agent made that wait for the owner: an ask-list command the risk review did not
// clear, or opening a shell. Decided in the browser, read by the gateway.
// Shared by the Next server and the gateway: relative .ts imports, no TypeScript-only syntax.
import { randomUUID } from "node:crypto";
import { redactCommand } from "./agents.ts";
import { db, now } from "./db.ts";

export const APPROVAL_TTL_MS = 5 * 60 * 1000;
const REASON_MAX = 500;
/** Pending requests one grant may have open at once. */
export const PENDING_PER_GRANT = 5;

export type ApprovalKind = "command" | "shell" | "input";
export type ApprovalState = "pending" | "approved" | "denied" | "expired" | "used" | "cancelled";

export type Approval = {
  id: string;
  grantId: string;
  userId: number;
  kind: ApprovalKind;
  host: string;
  command: string;
  rule: string | null;
  reason: string | null;
  /** The risk review's estimate (0-100), or null when it did not run. */
  risk: number | null;
  /** Its one-line explanation, or "unavailable" when it could not run. */
  riskReason: string | null;
  shellId: string | null;
  /** run_command's stdin and timeout, kept with the command until it runs. */
  options: { stdin?: string; timeoutSeconds?: number } | null;
  createdAt: number;
  expiresAt: number;
  state: ApprovalState;
};

type Row = {
  id: string;
  grant_id: string;
  user_id: number;
  kind: ApprovalKind;
  host: string;
  command: string;
  rule: string | null;
  reason: string | null;
  risk: number | null;
  risk_reason: string | null;
  shell_id: string | null;
  options: string | null;
  created_at: number;
  expires_at: number;
  state: ApprovalState;
};

function toApproval(row: Row): Approval {
  return {
    id: row.id,
    grantId: row.grant_id,
    userId: row.user_id,
    kind: row.kind,
    host: row.host,
    command: row.command,
    rule: row.rule,
    reason: row.reason,
    risk: row.risk ?? null,
    riskReason: row.risk_reason ?? null,
    shellId: row.shell_id,
    options: row.options ? (JSON.parse(row.options) as Approval["options"]) : null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    state: row.state,
  };
}

/** Ends requests nobody answered in time, and forgets their command text. */
function expireOld() {
  const at = now();
  db()
    .prepare("UPDATE agent_approvals SET state = 'expired', command = '', options = NULL, decided_at = ? WHERE state IN ('pending', 'approved') AND expires_at <= ?")
    .run(at, at);
}

export function pendingCount(grantId: string) {
  expireOld();
  const row = db().prepare("SELECT COUNT(*) AS n FROM agent_approvals WHERE grant_id = ? AND state = 'pending'").get(grantId) as { n: number };
  return row.n;
}

export function createApproval(input: {
  grantId: string;
  userId: number;
  kind: ApprovalKind;
  host: string;
  command: string;
  rule: string | null;
  reason: unknown;
  risk?: number | null;
  riskReason?: string | null;
  shellId?: string | null;
  options?: Approval["options"];
}) {
  const id = randomUUID();
  const at = now();
  const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, REASON_MAX) : null;
  db()
    .prepare(
      `INSERT INTO agent_approvals (id, grant_id, user_id, kind, host, command, rule, reason, risk, risk_reason, shell_id, options, created_at, expires_at, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    )
    .run(
      id,
      input.grantId,
      input.userId,
      input.kind,
      input.host,
      input.command,
      input.rule,
      reason,
      input.risk ?? null,
      input.riskReason ?? null,
      input.shellId ?? null,
      input.options ? JSON.stringify(input.options) : null,
      at,
      at + APPROVAL_TTL_MS,
    );
  return id;
}

/** One request of one grant, or null. An agent can only see its own grant's requests. */
export function approvalFor(grantId: string, id: unknown): Approval | null {
  if (typeof id !== "string" || id.length > 100) return null;
  expireOld();
  const row = db().prepare("SELECT * FROM agent_approvals WHERE id = ? AND grant_id = ?").get(id, grantId) as Row | undefined;
  return row ? toApproval(row) : null;
}

/**
 * Takes an approved request for running: approved -> used, exactly once. The stored
 * command is replaced by its redacted form. Returns what to run, or null.
 */
export function claimApproved(grantId: string, id: string): Approval | null {
  expireOld();
  const database = db();
  const row = database.prepare("SELECT * FROM agent_approvals WHERE id = ? AND grant_id = ? AND state = 'approved'").get(id, grantId) as Row | undefined;
  if (!row) return null;
  const claimed = database
    .prepare("UPDATE agent_approvals SET state = 'used', command = ?, options = NULL WHERE id = ? AND state = 'approved'")
    .run(redactCommand(row.command), id);
  return claimed.changes === 1 ? toApproval(row) : null;
}

/** The owner's open requests, oldest first. */
export function listPending(userId: number): (Approval & { grantName: string })[] {
  expireOld();
  const rows = db()
    .prepare(
      `SELECT a.*, g.name AS grant_name FROM agent_approvals a JOIN agent_grants g ON g.id = a.grant_id
       WHERE a.user_id = ? AND a.state = 'pending' ORDER BY a.created_at ASC LIMIT 50`,
    )
    .all(userId) as (Row & { grant_name: string })[];
  return rows.map((row) => ({ ...toApproval(row), grantName: row.grant_name }));
}

/** The owner answers. Only a pending request of their own can be decided, and only once. */
export function decideApproval(userId: number, id: unknown, decision: unknown): "ok" | "not_found" | "bad_decision" {
  if (decision !== "approve" && decision !== "deny") return "bad_decision";
  if (typeof id !== "string") return "not_found";
  expireOld();
  const next = decision === "approve" ? "approved" : "denied";
  const result = db()
    .prepare(
      `UPDATE agent_approvals SET state = ?, decided_at = ?${next === "denied" ? ", command = '', options = NULL" : ""}
       WHERE id = ? AND user_id = ? AND state = 'pending'`,
    )
    .run(next, now(), id, userId);
  return result.changes === 1 ? "ok" : "not_found";
}
