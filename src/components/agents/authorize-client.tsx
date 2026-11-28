"use client";
// OAuth consent screen (/oauth/authorize). An MCP client sends the user here; approving
// creates a grant from the open vault and sends the browser back with a one-time code.

import { Bot, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { GrantForm, grantError, type GrantRequest } from "@/components/agents/grant-form";
import { InstallKey } from "@/components/agents/install-key";
import { UnlockScreen } from "@/components/app/unlock-screen";
import { useVault } from "@/components/app/vault-provider";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { isCryptoAvailable, vaultExists } from "@/lib/vault";

type Request = { client: { name: string; redirectHost: string }; totp: boolean; deny: string };
type Loaded = { request: Request } | { invalid: string; redirect?: string };

export function AuthorizeClient() {
  const { vaultRef, unlocked, unlock } = useVault();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [firstRun, setFirstRun] = useState<boolean | null>(null);
  const [approved, setApproved] = useState<{ redirect: string; publicKey: string; shell: boolean } | null>(null);
  const search = typeof window === "undefined" ? "" : window.location.search;

  useEffect(() => {
    (async () => {
      try {
        const response = await fetch(`/api/oauth/authorize${search}`, { cache: "no-store" });
        if (response.status === 401) {
          window.location.href = `/login?next=${encodeURIComponent("/oauth/authorize" + search)}`;
          return;
        }
        const body = (await response.json()) as Record<string, unknown>;
        if (!response.ok) return setLoaded({ invalid: String(body.error ?? "invalid_request") });
        if (body.invalid) return setLoaded({ invalid: String(body.invalid), redirect: String(body.redirect) });
        setLoaded({ request: body as unknown as Request });
      } catch {
        setLoaded({ invalid: "network" });
      }
    })();
  }, [search]);

  useEffect(() => {
    if (unlocked || !isCryptoAvailable()) return;
    vaultExists().then(
      (exists) => setFirstRun(!exists),
      () => setFirstRun(false),
    );
  }, [unlocked]);

  if (!loaded) return <div className="h-dvh bg-background" />;
  if ("invalid" in loaded) {
    return (
      <Shell>
        <div role="alert" className="flex flex-col gap-3">
          <TriangleAlert className="size-7 text-destructive" aria-hidden />
          <h1 className="text-xl font-semibold">승인할 수 없는 요청입니다</h1>
          <p className="text-sm text-muted-foreground">{grantError(loaded.invalid)}</p>
          {loaded.redirect && (
            <Button type="button" variant="outline" className="h-11 self-start" onClick={() => (window.location.href = loaded.redirect!)}>
              에이전트로 돌아가기
            </Button>
          )}
        </div>
      </Shell>
    );
  }
  const { request } = loaded;

  if (approved) {
    return (
      <Shell>
        <div className="flex flex-col gap-4">
          <h1 className="text-xl font-semibold">승인했습니다</h1>
          <p className="text-sm text-muted-foreground">
            고른 호스트마다 아래 줄을 <code className="font-mono">~/.ssh/authorized_keys</code>에 넣으세요. 나중에 에이전트 화면에서도 볼 수 있습니다.
          </p>
          <InstallKey publicKey={approved.publicKey} shell={approved.shell} />
          <Button type="button" className="h-11 self-start" onClick={() => (window.location.href = approved.redirect)}>
            {request.client.name}(으)로 돌아가기
          </Button>
        </div>
      </Shell>
    );
  }

  const vault = unlocked ? vaultRef.current : null;
  if (!vault) {
    if (!isCryptoAvailable()) {
      return (
        <Shell>
          <p role="alert" className="text-sm text-destructive">
            이 주소에서는 브라우저 암호화를 쓸 수 없습니다. localhost 또는 HTTPS로 여세요.
          </p>
        </Shell>
      );
    }
    if (firstRun === null) return <div className="h-dvh bg-background" />;
    return <UnlockScreen key={String(firstRun)} firstRun={firstRun} onUnlocked={unlock} />;
  }

  async function approve(grant: GrantRequest): Promise<string | null> {
    const params = Object.fromEntries(new URLSearchParams(search));
    try {
      const response = await fetch("/api/oauth/authorize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...params, ...grant }),
      });
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok) return grantError(typeof body.error === "string" ? body.error : undefined);
      setApproved({ redirect: String(body.redirect), publicKey: grant.publicKey, shell: grant.policy.shell });
      return null;
    } catch {
      return grantError("network");
    }
  }

  return (
    <Shell>
      <div className="flex flex-col gap-2">
        <Bot className="size-7 text-muted-foreground" aria-hidden />
        <h1 className="text-xl font-semibold tracking-tight">에이전트에 SSH 권한 주기</h1>
        <p className="text-sm">
          <span className="font-medium">{request.client.name}</span>
          <span className="text-muted-foreground">이(가) 승인 뒤 </span>
          <span className="font-mono">{request.client.redirectHost}</span>
          <span className="text-muted-foreground">(으)로 돌아갑니다.</span>
        </p>
        <p className="text-sm text-muted-foreground">
          이 이름은 에이전트가 스스로 밝힌 것입니다. 지금 직접 연결을 시작한 에이전트가 아니라면 거부하세요.
        </p>
      </div>
      <GrantForm
        data={vault.data}
        defaultName={request.client.name}
        needsTotp={request.totp}
        submitLabel="허용"
        onSubmit={approve}
        onCancel={() => (window.location.href = request.deny)}
        cancelLabel="거부"
      />
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="h-dvh overflow-y-auto">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-6 px-5 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))]">
        {children}
      </div>
      <Toaster />
    </main>
  );
}
