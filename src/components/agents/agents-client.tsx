"use client";
// Agents (/agents): grants the account gave to AI agents, their activity, and the MCP
// address. Revoking a grant stops its tokens and ends its running commands.

import { Bot, ChevronLeft, Copy } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { GrantForm, grantError, PolicyFields, type GrantHostInput, type GrantRequest } from "@/components/agents/grant-form";
import { PendingApprovals } from "@/components/agents/approvals";
import type { GrantPolicy } from "@/server/agent-policy.ts";
import { InstallKey } from "@/components/agents/install-key";
import { MobileNav } from "@/components/app/mobile-nav";
import { UnlockScreen } from "@/components/app/unlock-screen";
import { useVault } from "@/components/app/vault-provider";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { isCryptoAvailable, vaultExists } from "@/lib/vault";

type GrantView = {
  id: string;
  name: string;
  clientName: string | null;
  kind: "oauth" | "token";
  hosts: GrantHostInput[];
  policy: GrantPolicy;
  publicKey: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

type AuditView = {
  id: number;
  at: string;
  grantName: string | null;
  event: string;
  host: string | null;
  command: string | null;
  outcome: string | null;
  exitCode: number | null;
  durationMs: number | null;
  ip: string | null;
};

const OUTCOMES: Record<string, string> = {
  ok: "완료",
  timeout: "시간 초과",
  killed: "중단됨",
  hostkey_mismatch: "호스트 키 불일치",
  auth_failed: "키 거부됨",
  network: "접속 실패",
  error: "오류",
  denied_host: "허용 안 된 호스트",
  denied_busy: "동시 실행 한도",
  denied_limit: "연결 한도",
  denied_policy: "막을 명령으로 거절",
  denied_unlisted: "목록에 없어 거절",
  denied_risk: "위험도 판정으로 거절",
  command: "명령",
  shell: "셸",
  input: "셸 입력",
  oauth: "OAuth",
  token: "토큰",
  user: "직접 해제",
  client: "에이전트가 해제",
  expired: "만료",
  refresh_reuse: "토큰 재사용 감지",
  vault_wiped: "볼트 지움",
  password_changed: "비밀번호 변경",
  password_reset: "비밀번호 재설정",
};

/** Risk review outcomes read "allow 12%", "ask 63%", "deny 91%" or "unavailable: timeout". */
function outcomeText(outcome: string) {
  if (OUTCOMES[outcome]) return OUTCOMES[outcome];
  const risk = /^(allow|ask|deny) (\d+)%$/.exec(outcome);
  if (risk) return `${{ allow: "실행", ask: "승인 묻기", deny: "거부" }[risk[1] as "allow" | "ask" | "deny"]} (피해 가능성 ${risk[2]}%)`;
  if (outcome.startsWith("unavailable")) return "판정 못 함, 승인 묻기";
  return outcome;
}

function when(iso: string | null) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" });
}

async function copy(value: string, label: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(`${label}를 복사했습니다.`);
  } catch {
    toast.error("복사하지 못했습니다.");
  }
}

function describe(entry: AuditView) {
  if (entry.event === "grant_created") return "권한 생성";
  if (entry.event === "grant_revoked") return "권한 해제";
  if (entry.event === "policy_changed") return "규칙 변경";
  if (entry.event === "open_shell") return "셸 열기";
  if (entry.event === "shell_closed") return "셸 닫힘";
  if (entry.event === "risk_review") return `위험도 판정: ${entry.command ?? ""}`;
  const prefix: Record<string, string> = {
    approval_requested: "승인 요청: ",
    approval_granted: "허용: ",
    approval_denied: "거부: ",
    approval_used: "승인된 실행: ",
    shell_input: "셸 입력: ",
  };
  if (prefix[entry.event]) return prefix[entry.event] + (entry.command ?? "");
  return entry.command ?? entry.event;
}

export function AgentsClient() {
  const [grants, setGrants] = useState<GrantView[] | null>(null);
  const [audit, setAudit] = useState<AuditView[]>([]);
  const [brokenAt, setBrokenAt] = useState<number | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [needsTotp, setNeedsTotp] = useState(false);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState<{ token: string; publicKey: string; shell: boolean } | null>(null);
  const [showRevoked, setShowRevoked] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [list, log] = await Promise.all([fetch("/api/agents", { cache: "no-store" }), fetch("/api/agents/audit", { cache: "no-store" })]);
      if (list.status === 401) return void (window.location.href = "/login?next=%2Fagents");
      const body = await list.json();
      const logBody = await log.json();
      setGrants(body.grants);
      setEndpoint(body.endpoint);
      setNeedsTotp(Boolean(body.totp));
      setAudit(logBody.entries ?? []);
      setBrokenAt(logBody.brokenAt ?? null);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function revoke(id: string) {
    const response = await fetch(`/api/agents/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
    if (!response?.ok) toast.error("권한을 해제하지 못했습니다.");
    else toast.success("권한을 해제했습니다. 실행 중인 명령도 끊깁니다.");
    await reload();
  }

  async function revokeAll() {
    const response = await fetch("/api/agents/revoke-all", { method: "POST" }).catch(() => null);
    if (!response?.ok) toast.error("권한을 해제하지 못했습니다.");
    else toast.success("모든 에이전트 권한을 해제했습니다.");
    await reload();
  }

  if (creating) {
    return (
      <CreateTokenGrant
        needsTotp={needsTotp}
        onCancel={() => setCreating(false)}
        onCreated={(token, publicKey, shell) => {
          setCreating(false);
          setIssued({ token, publicKey, shell });
          void reload();
        }}
      />
    );
  }

  const active = grants?.filter((grant) => !grant.revokedAt) ?? [];
  const ended = grants?.filter((grant) => grant.revokedAt) ?? [];

  return (
    <div className="flex h-dvh flex-col">
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-xl flex-col px-5 pt-[max(1rem,env(safe-area-inset-top))] pb-8 md:pb-[max(2rem,env(safe-area-inset-bottom))]">
          <header className="flex items-center gap-2 py-2">
            <Link href="/settings" className="-ml-2 flex size-11 items-center justify-center rounded-md hover:bg-accent" aria-label="설정으로 돌아가기">
              <ChevronLeft className="size-5" />
            </Link>
            <h1 className="text-xl font-semibold tracking-tight">에이전트</h1>
          </header>
          {failed && <p className="py-6 text-sm text-destructive">불러오지 못했습니다.</p>}
          <PendingApprovals onChange={() => void reload()} />

          <section className="flex flex-col gap-3 border-b py-6">
            <h2 className="text-base font-semibold">MCP 주소</h2>
            <p className="text-sm text-muted-foreground">
              MCP 클라이언트에 이 주소를 원격(HTTP) 서버로 추가하세요. OAuth를 지원하는 클라이언트는 이 화면의 승인 페이지로 안내합니다.
            </p>
            <div className="flex items-center gap-2">
              <code data-testid="mcp-endpoint" className="min-w-0 flex-1 truncate rounded-md bg-muted px-3 py-2 font-mono text-sm">
                {endpoint}
              </code>
              <Button type="button" size="sm" variant="outline" onClick={() => void copy(endpoint, "주소")} aria-label="주소 복사">
                <Copy />
              </Button>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" onClick={() => setCreating(true)}>
                OAuth 없이 토큰 만들기
              </Button>
            </div>
          </section>

          {issued && (
            <section className="flex flex-col gap-3 border-b py-6" aria-label="새 토큰">
              <h2 className="text-base font-semibold">새 토큰</h2>
              <p className="text-sm text-destructive">이 토큰은 지금만 보입니다. 비밀번호처럼 다루세요.</p>
              <pre data-testid="issued-token" className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs break-all whitespace-pre-wrap">
                {issued.token}
              </pre>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => void copy(issued.token, "토큰")}>
                  <Copy />
                  토큰 복사
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void copy(`claude mcp add --transport http pswrsh ${endpoint} --header "Authorization: Bearer ${issued.token}"`, "Claude Code 명령")}
                >
                  <Copy />
                  Claude Code 명령 복사
                </Button>
              </div>
              <InstallKey publicKey={issued.publicKey} shell={issued.shell} />
              <Button type="button" variant="ghost" className="self-start" onClick={() => setIssued(null)}>
                닫기
              </Button>
            </section>
          )}

          <section className="flex flex-col gap-3 border-b py-6">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold">권한</h2>
              {active.length > 0 && (
                <Button type="button" size="sm" variant="destructive" onClick={() => void revokeAll()}>
                  모두 해제
                </Button>
              )}
            </div>
            {grants && active.length === 0 && <p className="text-sm text-muted-foreground">에이전트에 준 권한이 없습니다.</p>}
            <ul className="flex flex-col gap-3">
              {active.map((grant) => (
                <GrantItem key={grant.id} grant={grant} needsTotp={needsTotp} onRevoke={() => void revoke(grant.id)} onChanged={() => void reload()} />
              ))}
            </ul>
            {ended.length > 0 && (
              <Button type="button" variant="ghost" size="sm" className="self-start" onClick={() => setShowRevoked(!showRevoked)}>
                {showRevoked ? "끝난 권한 숨기기" : `끝난 권한 ${ended.length}개 보기`}
              </Button>
            )}
            {showRevoked && (
              <ul className="flex flex-col gap-2">
                {ended.map((grant) => (
                  <li key={grant.id} className="rounded-lg border p-3 text-sm text-muted-foreground">
                    <span className="font-medium text-foreground">{grant.name}</span> · {when(grant.revokedAt)}에 끝남
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="flex flex-col gap-3 py-6">
            <h2 className="text-base font-semibold">활동 기록</h2>
            {brokenAt !== null && (
              <p role="alert" className="text-sm text-destructive">
                기록 #{brokenAt}부터 해시 체인이 맞지 않습니다. 기록이 바뀌었을 수 있습니다.
              </p>
            )}
            {audit.length === 0 && <p className="text-sm text-muted-foreground">기록이 없습니다.</p>}
            <ol className="flex flex-col divide-y" data-testid="audit-log">
              {audit.map((entry) => (
                <li key={entry.id} className="flex flex-col gap-0.5 py-2 text-sm">
                  <span className="truncate font-mono">{describe(entry)}</span>
                  <span className="text-xs text-muted-foreground">
                    {when(entry.at)} · {entry.grantName ?? ""}
                    {entry.host ? ` · ${entry.host}` : ""}
                    {entry.outcome ? ` · ${outcomeText(entry.outcome)}` : ""}
                    {entry.exitCode !== null ? ` · 종료 코드 ${entry.exitCode}` : ""}
                  </span>
                </li>
              ))}
            </ol>
          </section>
        </div>
      </main>
      <MobileNav />
      <Toaster />
    </div>
  );
}

function GrantItem({ grant, needsTotp, onRevoke, onChanged }: { grant: GrantView; needsTotp: boolean; onRevoke: () => void; onChanged: () => void }) {
  const [showKey, setShowKey] = useState(false);
  const [editing, setEditing] = useState(false);
  return (
    <li className="flex flex-col gap-2 rounded-lg border p-3" data-testid="grant-item">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 truncate font-medium">
            <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            {grant.name}
          </p>
          <p className="text-xs text-muted-foreground">
            {grant.kind === "oauth" ? `OAuth · ${grant.clientName ?? ""}` : "토큰"} · {when(grant.expiresAt)}까지
            {grant.lastUsedAt ? ` · 마지막 사용 ${when(grant.lastUsedAt)}` : " · 아직 안 씀"}
          </p>
          <p className="text-sm text-muted-foreground">{grant.hosts.map((host) => host.name).join(", ")}</p>
          <p className="text-xs text-muted-foreground" data-testid="grant-policy">
            허용 {grant.policy.allow.length} · 물어볼 {grant.policy.ask.length} · 막을 {grant.policy.deny.length}
            {grant.policy.shell ? " · 대화형 셸 허용" : ""}
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={onRevoke}>
          해제
        </Button>
      </div>
      <div className="flex flex-wrap gap-1">
        <Button type="button" size="sm" variant="ghost" onClick={() => setShowKey(!showKey)}>
          {showKey ? "공개키 숨기기" : "authorized_keys 줄 보기"}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(!editing)}>
          {editing ? "규칙 편집 닫기" : "규칙 바꾸기"}
        </Button>
      </div>
      {editing && (
        <EditPolicy
          grant={grant}
          needsTotp={needsTotp}
          onDone={() => {
            setEditing(false);
            onChanged();
          }}
        />
      )}
      {showKey && <InstallKey publicKey={grant.publicKey} shell={grant.policy.shell} />}
    </li>
  );
}

function CreateTokenGrant({
  needsTotp,
  onCancel,
  onCreated,
}: {
  needsTotp: boolean;
  onCancel: () => void;
  onCreated: (token: string, publicKey: string, shell: boolean) => void;
}) {
  const { vaultRef, unlocked, unlock } = useVault();
  const [firstRun, setFirstRun] = useState<boolean | null>(null);

  useEffect(() => {
    if (unlocked || !isCryptoAvailable()) return;
    vaultExists().then(
      (exists) => setFirstRun(!exists),
      () => setFirstRun(false),
    );
  }, [unlocked]);

  const vault = unlocked ? vaultRef.current : null;
  if (!vault) {
    if (firstRun === null) return <div className="h-dvh bg-background" />;
    return <UnlockScreen key={String(firstRun)} firstRun={firstRun} onUnlocked={unlock} />;
  }

  async function submit(grant: GrantRequest): Promise<string | null> {
    try {
      const response = await fetch("/api/agents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(grant),
      });
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok) return grantError(typeof body.error === "string" ? body.error : undefined);
      onCreated(String(body.token), grant.publicKey, grant.policy.shell);
      return null;
    } catch {
      return grantError("network");
    }
  }

  return (
    <main className="h-dvh overflow-y-auto">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-6 px-5 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))]">
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-semibold tracking-tight">토큰으로 에이전트 추가</h1>
          <p className="text-sm text-muted-foreground">
            OAuth를 지원하지 않는 MCP 클라이언트용입니다. 토큰은 권한이 끝날 때까지 유효하니, 가능하면 OAuth로 연결하세요.
          </p>
        </div>
        <GrantForm data={vault.data} defaultName="에이전트" needsTotp={needsTotp} submitLabel="토큰 만들기" onSubmit={submit} onCancel={onCancel} />
      </div>
    </main>
  );
}

function EditPolicy({ grant, needsTotp, onDone }: { grant: GrantView; needsTotp: boolean; onDone: () => void }) {
  const [policy, setPolicy] = useState<GrantPolicy>(grant.policy);
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const response = await fetch(`/api/agents/${encodeURIComponent(grant.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ policy, password, ...(needsTotp ? { totp } : {}) }),
      });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        setError(grantError(body.error));
        setPassword("");
        return;
      }
      toast.success("규칙을 바꿨습니다. 다음 명령부터 적용됩니다.");
      onDone();
    } catch {
      setError(grantError("network"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="flex flex-col gap-3 rounded-lg border p-3" aria-label="규칙 바꾸기">
      <PolicyFields policy={policy} onChange={setPolicy} />
      {policy.shell && !grant.policy.shell && (
        <p className="text-xs text-muted-foreground">셸을 쓰려면 호스트의 authorized_keys 줄 앞을 restrict,pty로 바꿔야 합니다.</p>
      )}
      <label className="flex flex-col gap-1 text-sm">
        계정 비밀번호
        <input type="password" autoComplete="current-password" className="h-10 rounded-md border bg-transparent px-3" value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      {needsTotp && (
        <label className="flex flex-col gap-1 text-sm">
          인증 앱 코드
          <input inputMode="numeric" autoComplete="one-time-code" className="h-10 rounded-md border bg-transparent px-3" value={totp} onChange={(e) => setTotp(e.target.value)} />
        </label>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" size="sm" className="self-start" disabled={busy || !password}>
        저장
      </Button>
    </form>
  );
}
