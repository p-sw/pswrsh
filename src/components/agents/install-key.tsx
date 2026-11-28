"use client";

import { Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { echoInstallCommand } from "@/lib/ssh-key";
import { authorizedKeysLine } from "@/components/agents/grant-form";

async function copy(value: string, label: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(`${label}를 복사했습니다.`);
  } catch {
    toast.error("복사하지 못했습니다.");
  }
}

/** The line each granted host needs in authorized_keys, with copy buttons. */
export function InstallKey({ publicKey, shell = false }: { publicKey: string; shell?: boolean }) {
  const line = authorizedKeysLine(publicKey, shell);
  const command = echoInstallCommand(line);
  return (
    <div className="flex flex-col gap-2">
      <pre data-testid="authorized-keys-line" className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all">
        {line}
      </pre>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => void copy(line, "authorized_keys 줄")}>
          <Copy />
          줄 복사
        </Button>
        {command && (
          <Button type="button" size="sm" variant="outline" onClick={() => void copy(command, "설치 명령")}>
            <Copy />
            설치 명령 복사
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        <code className="font-mono">restrict</code>는 포트 포워딩, 에이전트 포워딩, PTY를 막습니다{shell ? " (대화형 셸을 위해 pty만 다시 엽니다)" : ""}. 에이전트 전용 계정을 쓰고, 게이트웨이 주소를 안다면{" "}
        <code className="font-mono">from=&quot;주소&quot;</code>도 앞에 붙이세요.
      </p>
    </div>
  );
}
