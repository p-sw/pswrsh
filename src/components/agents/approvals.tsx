"use client";
// Agent requests waiting for the owner. Every logged-in page shows them as a banner; the
// agents page lists them too. The command shown is exactly what will run.

import { Bot } from "lucide-react";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

export type PendingApproval = {
  id: string;
  grantName: string;
  kind: "command" | "shell" | "input";
  host: string;
  command: string;
  rule: string | null;
  reason: string | null;
  risk: number | null;
  riskReason: string | null;
  createdAt: string;
  expiresAt: string;
};

const POLL_MS = 3000;
/** Pages where nobody is logged in yet, or that have nothing to do with agents. */
const QUIET = ["/login", "/signup", "/forgot", "/setup"];

const KIND_LABEL: Record<PendingApproval["kind"], string> = {
  command: "명령 실행",
  shell: "대화형 셸 열기",
  input: "셸에 입력",
};

/** Polls the pending list while the tab is visible. Stops for good on 401. */
export function usePendingApprovals(enabled = true) {
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const stopped = useRef(false);

  const load = useCallback(async () => {
    if (stopped.current || document.visibilityState !== "visible") return;
    try {
      const response = await fetch("/api/agents/approvals", { cache: "no-store" });
      if (response.status === 401) {
        stopped.current = true;
        setApprovals([]);
        return;
      }
      if (!response.ok) return;
      const body = (await response.json()) as { approvals?: PendingApproval[] };
      setApprovals(Array.isArray(body.approvals) ? body.approvals : []);
    } catch {}
  }, []);

  useEffect(() => {
    if (!enabled) return;
    stopped.current = false;
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    const onVisible = () => void load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled, load]);

  const decide = useCallback(
    async (id: string, decision: "approve" | "deny") => {
      setApprovals((current) => current.filter((item) => item.id !== id));
      await fetch(`/api/agents/approvals/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision }),
      }).catch(() => undefined);
      await load();
    },
    [load],
  );

  return { approvals, decide, reload: load };
}

function minutesLeft(expiresAt: string) {
  const left = Math.max(0, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 60000));
  return `${left}분 안에 답하지 않으면 거절됩니다`;
}

export function ApprovalCard({ approval, onDecide }: { approval: PendingApproval; onDecide: (decision: "approve" | "deny") => void }) {
  return (
    <div role="alertdialog" aria-label={`에이전트 승인 요청: ${approval.grantName}`} className="flex flex-col gap-2 rounded-lg border border-primary/40 bg-background p-3 shadow-lg">
      <p className="flex items-center gap-1.5 text-sm font-medium">
        <Bot className="size-4 text-primary" aria-hidden />
        {approval.grantName} · {KIND_LABEL[approval.kind]} · {approval.host}
      </p>
      {approval.kind !== "shell" && (
        <pre data-testid="approval-command" className="max-h-40 overflow-auto rounded-md bg-muted p-2 font-mono text-xs break-all whitespace-pre-wrap">
          {approval.command}
        </pre>
      )}
      {approval.reason && <p className="text-sm">에이전트가 밝힌 이유: {approval.reason}</p>}
      {approval.risk !== null ? (
        <p className="text-sm" data-testid="approval-risk">
          위험도 판정: 피해 가능성 {approval.risk}%{approval.riskReason ? ` · ${approval.riskReason}` : ""}
        </p>
      ) : approval.riskReason === "unavailable" ? (
        <p className="text-sm" data-testid="approval-risk">
          위험도 판정을 하지 못해 직접 묻습니다.
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {approval.rule ? `규칙 "${approval.rule}"에 걸렸습니다. ` : ""}
        {minutesLeft(approval.expiresAt)}
      </p>
      <div className="flex gap-2">
        <Button type="button" size="sm" onClick={() => onDecide("approve")}>
          허용
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => onDecide("deny")}>
          거부
        </Button>
      </div>
    </div>
  );
}

/** Floating banner on every page except the logged-out ones and /agents (which lists them inline). */
export function ApprovalBanner() {
  const pathname = usePathname();
  const quiet = QUIET.some((path) => pathname === path || pathname.startsWith(path + "/")) || pathname === "/agents" || pathname.startsWith("/oauth/");
  const { approvals, decide } = usePendingApprovals(!quiet);
  if (quiet || approvals.length === 0) return null;
  const [first] = approvals;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-50 flex justify-center p-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
      <div className="pointer-events-auto flex w-full max-w-md flex-col gap-1">
        <ApprovalCard key={first.id} approval={first} onDecide={(decision) => void decide(first.id, decision)} />
        {approvals.length > 1 && (
          <a href="/agents" className="self-end rounded-md bg-background/90 px-2 py-1 text-xs underline">
            대기 중인 요청 {approvals.length - 1}개 더
          </a>
        )}
      </div>
    </div>
  );
}

/** The inline list on the agents page. */
export function PendingApprovals({ onChange }: { onChange?: () => void }) {
  const { approvals, decide } = usePendingApprovals(true);
  if (approvals.length === 0) return null;
  return (
    <section className="flex flex-col gap-3 border-b py-6" aria-label="승인 대기">
      <h2 className="text-base font-semibold">승인 대기</h2>
      {approvals.map((approval) => (
        <ApprovalCard
          key={approval.id}
          approval={approval}
          onDecide={(decision) => {
            void decide(approval.id, decision).then(() => onChange?.());
          }}
        />
      ))}
    </section>
  );
}
