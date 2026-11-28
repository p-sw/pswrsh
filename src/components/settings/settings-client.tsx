"use client";

import { Bot, ChevronLeft, ChevronRight } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { MobileNav } from "@/components/app/mobile-nav";
import { EmailForm, PasswordForm } from "@/components/settings/account-section";
import { EmailOtpForm, SecondFactorSection, TotpForm } from "@/components/settings/second-factor-section";
import { PasskeySection } from "@/components/settings/passkey-section";
import { TerminalStyleSection } from "@/components/settings/terminal-style-section";
import { KeepAliveSection, SignupSection } from "@/components/settings/session-section";
import { DangerSection } from "@/components/settings/danger-section";
import { Section } from "@/components/settings/shared";
import type { AccountSettings } from "@/server/settings.ts";

export function SettingsClient() {
  const [settings, setSettings] = useState<AccountSettings | null>(null);
  const [failed, setFailed] = useState(false);

  async function reload() {
    try {
      const response = await fetch("/api/settings");
      if (response.status === 401) return void (window.location.href = "/login");
      const body = await response.json();
      setSettings(body.settings);
    } catch {
      setFailed(true);
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  return (
    <div className="flex h-dvh flex-col">
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-xl flex-col px-5 pt-[max(1rem,env(safe-area-inset-top))] pb-8 md:pb-[max(2rem,env(safe-area-inset-bottom))]">
          <header className="flex items-center gap-2 py-2">
            <Link
              href="/"
              className="-ml-2 hidden size-11 items-center justify-center rounded-md hover:bg-accent md:flex"
              aria-label="터미널로 돌아가기"
            >
              <ChevronLeft className="size-5" />
            </Link>
            <h1 className="text-xl font-semibold tracking-tight">설정</h1>
          </header>
          {failed && <p className="py-6 text-sm text-destructive">설정을 불러오지 못했습니다.</p>}
          {settings && (
            <>
              <EmailForm email={settings.email} onChanged={(email) => setSettings({ ...settings, email })} />
              <PasswordForm />
              <SecondFactorSection>
                <EmailOtpForm enabled={settings.emailOtp} onChanged={(emailOtp) => setSettings({ ...settings, emailOtp })} />
                <TotpForm enabled={settings.totp} onChanged={(totp) => setSettings({ ...settings, totp })} />
              </SecondFactorSection>
              <PasskeySection passkeys={settings.passkeys} onChanged={reload} />
              <TerminalStyleSection
                initial={settings.terminalStyle}
                onSaved={(terminalStyle) => setSettings({ ...settings, terminalStyle })}
              />
              <Section title="에이전트" description="AI 에이전트가 MCP로 SSH 명령을 실행하도록 권한을 주고, 기록을 보고, 해제합니다.">
                <Link href="/agents" className="flex h-11 items-center justify-between rounded-lg border px-3 text-sm hover:bg-accent">
                  <span className="flex items-center gap-2">
                    <Bot className="size-4" aria-hidden />
                    에이전트 관리
                  </span>
                  <ChevronRight className="size-4" aria-hidden />
                </Link>
              </Section>
              <KeepAliveSection
                minutes={settings.keepAliveMinutes}
                onChanged={(keepAliveMinutes) => setSettings({ ...settings, keepAliveMinutes })}
              />
              {settings.isAdmin && (
                <SignupSection
                  enabled={Boolean(settings.signupEnabled)}
                  onChanged={(signupEnabled) => setSettings({ ...settings, signupEnabled })}
                />
              )}
              <DangerSection />
            </>
          )}
        </div>
      </main>
      <MobileNav />
    </div>
  );
}
