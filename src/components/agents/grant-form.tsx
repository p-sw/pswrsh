"use client";
// What an agent may do, chosen from the open vault. The grant gets its own new SSH key,
// made here; the vault's keys and passwords are never sent. Each host carries the host key
// the user already accepted, so the agent can never accept one itself.

import { type FormEvent, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { generateSshKey } from "@/lib/ssh-key";
import { defaultPolicy, type ApprovalMode, type GrantPolicy } from "@/server/agent-policy.ts";
import { knownHostKey, type VaultData } from "@/lib/vault";

export type GrantHostInput = {
  id: string;
  name: string;
  hostname: string;
  port: number;
  username: string;
  algorithm: string;
  fingerprint: string;
};

export type GrantRequest = {
  name: string;
  days: number;
  hosts: GrantHostInput[];
  policy: GrantPolicy;
  publicKey: string;
  privateKey: string;
  password: string;
  totp?: string;
};

export const GRANT_ERRORS: Record<string, string> = {
  bad_password: "계정 비밀번호가 맞지 않습니다.",
  too_many_attempts: "시도가 너무 많습니다. 1분 뒤 다시 하세요.",
  totp_required: "인증 앱 코드를 입력하세요.",
  code_invalid: "인증 앱 코드가 맞지 않습니다.",
  bad_name: "이름은 1~80자로 적어 주세요.",
  bad_days: "기간은 1~90일입니다.",
  bad_hosts: "호스트를 하나 이상 고르세요. 호스트 이름은 서로 달라야 합니다.",
  bad_key: "에이전트 키를 만들지 못했습니다.",
  bad_policy: "규칙이 올바르지 않습니다. 한 줄에 하나, 200자 이하, 100개까지입니다.",
  unknown_client: "알 수 없는 에이전트입니다. 에이전트에서 다시 연결하세요.",
  bad_redirect_uri: "에이전트가 등록하지 않은 주소로 돌아가려고 합니다.",
  invalid_request: "에이전트의 요청이 올바르지 않습니다.",
  invalid_target: "에이전트가 다른 서버용 권한을 요청했습니다.",
  invalid_scope: "에이전트가 지원하지 않는 권한을 요청했습니다.",
  unsupported_response_type: "에이전트의 요청이 올바르지 않습니다.",
  bad_origin: "이 페이지에서만 승인할 수 있습니다.",
  network: "서버에 연결하지 못했습니다.",
};

export function grantError(code: string | undefined) {
  return GRANT_ERRORS[code ?? ""] ?? "요청을 처리하지 못했습니다.";
}

const DAY_CHOICES = [1, 7, 30, 90];

type Props = {
  data: VaultData;
  defaultName: string;
  needsTotp: boolean;
  submitLabel: string;
  onSubmit: (request: GrantRequest) => Promise<string | null>;
  onCancel?: () => void;
  cancelLabel?: string;
};

export function GrantForm({ data, defaultName, needsTotp, submitLabel, onSubmit, onCancel, cancelLabel }: Props) {
  const [name, setName] = useState(defaultName);
  const [days, setDays] = useState(30);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [policy, setPolicy] = useState<GrantPolicy>(defaultPolicy);
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const hosts = useMemo(
    () =>
      data.hosts.map((host) => ({
        host,
        known: data.knownHosts[knownHostKey(host.hostname, host.port)] ?? null,
      })),
    [data],
  );

  function toggle(id: string) {
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const picked = hosts.filter(({ host, known }) => chosen.has(host.id) && known);
    if (picked.length === 0) return setError("호스트를 하나 이상 고르세요.");
    const names = new Set(picked.map(({ host }) => host.name));
    if (names.size !== picked.length) return setError("고른 호스트 중 이름이 같은 것이 있습니다. 호스트 이름을 바꾸세요.");
    if (!name.trim()) return setError("이름을 적어 주세요.");
    if (!password) return setError("계정 비밀번호를 입력하세요.");
    if (needsTotp && !totp.trim()) return setError("인증 앱 코드를 입력하세요.");
    setBusy(true);
    try {
      const key = await generateSshKey(`pswrsh-agent:${name.trim().replace(/\s+/g, "-").slice(0, 40)}`);
      const failure = await onSubmit({
        name: name.trim(),
        days,
        hosts: picked.map(({ host, known }) => ({
          id: host.id,
          name: host.name,
          hostname: host.hostname,
          port: host.port,
          username: host.username,
          algorithm: known!.algorithm,
          fingerprint: known!.fingerprint,
        })),
        policy,
        publicKey: key.publicKey,
        privateKey: key.privateKey,
        password,
        ...(needsTotp ? { totp: totp.trim() } : {}),
      });
      if (failure) {
        setError(failure);
        setPassword("");
        setTotp("");
      }
    } catch {
      setError("에이전트 키를 만들지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <Label htmlFor="grant-name">이름</Label>
        <Input id="grant-name" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} className="h-11" />
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">허용할 호스트</legend>
        {hosts.length === 0 && <p className="text-sm text-muted-foreground">볼트에 호스트가 없습니다. 먼저 호스트를 추가하세요.</p>}
        {hosts.map(({ host, known }) => (
          <label
            key={host.id}
            className={"flex items-start gap-3 rounded-lg border p-3 " + (known ? "cursor-pointer" : "opacity-60")}
          >
            <input
              type="checkbox"
              className="mt-1 size-4"
              checked={chosen.has(host.id)}
              disabled={!known}
              onChange={() => toggle(host.id)}
              aria-label={host.name}
            />
            <span className="min-w-0">
              <span className="block truncate font-medium">{host.name}</span>
              <span className="block truncate text-sm text-muted-foreground">
                {host.username}@{host.hostname}:{host.port}
              </span>
              <span className="block truncate font-mono text-xs text-muted-foreground">
                {known ? known.fingerprint : "호스트 키를 아직 수락하지 않았습니다. 먼저 한 번 접속하세요."}
              </span>
            </span>
          </label>
        ))}
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">기간</legend>
        <div role="radiogroup" className="grid grid-cols-4 gap-2">
          {DAY_CHOICES.map((choice) => (
            <Button
              key={choice}
              type="button"
              role="radio"
              aria-checked={days === choice}
              variant={days === choice ? "default" : "outline"}
              className="h-10"
              onClick={() => setDays(choice)}
            >
              {choice}일
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">14일 동안 쓰지 않아도 끝납니다.</p>
      </fieldset>

      <PolicyFields policy={policy} onChange={setPolicy} />

      <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm text-muted-foreground">
        <p>
          이 에이전트용 SSH 키를 이 브라우저에서 새로 만듭니다. 볼트의 키와 비밀번호는 보내지 않습니다. 승인한 뒤 보이는 한 줄을 각 호스트의{" "}
          <code className="font-mono">~/.ssh/authorized_keys</code>에 넣어야 접속됩니다.
        </p>
        <p>에이전트가 실행하는 명령은 연결 목록과 활동 기록에 남고, 언제든 끊거나 권한을 거둘 수 있습니다.</p>
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor="grant-password">계정 비밀번호</Label>
        <Input
          id="grant-password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          className="h-11"
        />
      </div>
      {needsTotp && (
        <div className="flex flex-col gap-2">
          <Label htmlFor="grant-totp">인증 앱 코드</Label>
          <Input
            id="grant-totp"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={totp}
            onChange={(event) => setTotp(event.target.value)}
            className="h-11"
          />
        </div>
      )}

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="h-11" disabled={busy}>
          {submitLabel}
        </Button>
        {onCancel && (
          <Button type="button" variant="outline" className="h-11" disabled={busy} onClick={onCancel}>
            {cancelLabel ?? "취소"}
          </Button>
        )}
      </div>
    </form>
  );
}

/** The authorized_keys line for a grant: no forwarding, no agent forwarding, and no PTY unless shells are allowed. */
export function authorizedKeysLine(publicKey: string, shell = false) {
  return `${shell ? "restrict,pty" : "restrict"} ${publicKey}`;
}

const APPROVAL_CHOICES: { value: ApprovalMode; label: string; detail: string }[] = [
  { value: "matched", label: "규칙에 걸리면 묻기", detail: "아래 '물어볼 명령'에 맞는 명령과 셸 열기는 승인을 받은 뒤 실행합니다." },
  { value: "always", label: "항상 묻기", detail: "모든 명령과 셸 입력을 하나씩 승인합니다. 가장 엄격합니다." },
  { value: "none", label: "묻지 않기", detail: "막을 명령만 거절하고 나머지는 바로 실행합니다." },
];

const toLines = (rules: string[]) => rules.join("\n");
const fromLines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

/** Approval mode, shell, and the deny / ask rules of a grant. */
export function PolicyFields({ policy, onChange }: { policy: GrantPolicy; onChange: (policy: GrantPolicy) => void }) {
  const [editing, setEditing] = useState(false);
  const [deny, setDeny] = useState(() => toLines(policy.deny));
  const [ask, setAsk] = useState(() => toLines(policy.ask));
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 text-sm font-medium">승인</legend>
      <div role="radiogroup" aria-label="승인 방식" className="flex flex-col gap-2">
        {APPROVAL_CHOICES.map((choice) => (
          <label key={choice.value} className="flex cursor-pointer items-start gap-3 rounded-lg border p-3">
            <input
              type="radio"
              name="approval"
              className="mt-1 size-4"
              checked={policy.approval === choice.value}
              onChange={() => onChange({ ...policy, approval: choice.value })}
            />
            <span>
              <span className="block text-sm font-medium">{choice.label}</span>
              <span className="block text-xs text-muted-foreground">{choice.detail}</span>
            </span>
          </label>
        ))}
      </div>
      <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3">
        <input type="checkbox" className="mt-1 size-4" checked={policy.shell} onChange={(event) => onChange({ ...policy, shell: event.target.checked })} />
        <span>
          <span className="block text-sm font-medium">대화형 셸 허용</span>
          <span className="block text-xs text-muted-foreground">
            터미널이 필요한 프로그램용입니다. 셸을 열 때마다 승인을 받습니다(묻지 않기 제외). authorized_keys 줄에 pty가 붙습니다.
          </span>
        </span>
      </label>
      <Button type="button" variant="ghost" size="sm" className="self-start" onClick={() => setEditing(!editing)}>
        {editing ? "규칙 숨기기" : `규칙 보기 (막을 명령 ${policy.deny.length}개, 물어볼 명령 ${policy.ask.length}개)`}
      </Button>
      {editing && (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">
            한 줄에 하나. <code className="font-mono">*</code>는 아무 글자나 뜻합니다. 명령줄을 ; && | 등으로 나눈 각 명령에 맞춰 봅니다. 셸 문법은 우회할 방법이 많으므로, 규칙은 실수를 줄이는 장치이고 진짜 경계는 대상 서버의 계정 권한입니다.
          </p>
          <div className="flex flex-col gap-2">
            <Label htmlFor="policy-deny">막을 명령</Label>
            <textarea
              id="policy-deny"
              className="min-h-28 rounded-md border bg-transparent p-2 font-mono text-xs"
              value={deny}
              onChange={(event) => {
                setDeny(event.target.value);
                onChange({ ...policy, deny: fromLines(event.target.value) });
              }}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="policy-ask">물어볼 명령</Label>
            <textarea
              id="policy-ask"
              className="min-h-28 rounded-md border bg-transparent p-2 font-mono text-xs"
              value={ask}
              onChange={(event) => {
                setAsk(event.target.value);
                onChange({ ...policy, ask: fromLines(event.target.value) });
              }}
            />
          </div>
        </div>
      )}
    </fieldset>
  );
}
